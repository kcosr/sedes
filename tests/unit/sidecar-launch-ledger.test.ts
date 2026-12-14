import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertSidecarLaunchesRetired, cleanupStoppedSidecarLaunchLedger, createSidecarLaunchLedger, createSidecarLaunchProof, sidecarLaunchLedgerDirectory } from "../../src/server/sidecar/sidecar-launch-ledger.js";
import { sidecarProcessOwnership } from "../../src/server/sidecar/sidecar-process-ownership.js";

const scope = { tenantId: "tenant", principalId: "principal", executionEnvironmentId: "environment", installationId: "installation" };
const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });

async function fixture() {
  const service = await fs.mkdtemp(path.join(tmpdir(), "sedes-launches-"));
  roots.push(service);
  const identity = await sidecarProcessOwnership.readProcess(process.pid);
  if (!identity) throw new Error("fixture PID unavailable");
  const owner = { scope, serviceIncarnation: randomUUID(), process: identity, lifetime: await sidecarProcessOwnership.readTargetLifetime() };
  const ledger = await createSidecarLaunchLedger(service, owner);
  const directory = sidecarLaunchLedgerDirectory(service, owner.serviceIncarnation);
  const records = path.join(directory, "launches.json");
  // Model only the daemon's loss. Observe real children through the deployed platform adapter.
  const inspect = createSidecarLaunchProof(fs, path, createHash, {
    ...sidecarProcessOwnership,
    processMatches: p => p.pid === process.pid ? Promise.resolve(false) : sidecarProcessOwnership.processMatches(p),
  });
  const contents = async () => inspect.readInventory(directory, owner, null);
  return { ledger, service, owner, directory, records, contents, inspect: (selected = owner) => inspect.assertRetired(service, selected) };
}

describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")("persistent sidecar launch proof", () => {
  it("durably arms before spawn and blocks both clean and crash retirement on missing proof", async () => {
    const { ledger, records, inspect } = await fixture();
    await Promise.all([ledger.armOwnedProcess(), ledger.armOwnedProcess()]);
    await expect(inspect()).rejects.toThrow("sidecar_service_launch_identity_unrecorded");
    await expect(ledger.finish()).rejects.toThrow("sidecar_service_cleanup_unproven");
    // Even one missing row must not make a partial inventory look complete.
    const envelope = JSON.parse(await fs.readFile(records, "utf8"));
    const payload = JSON.parse(envelope.payload);
    payload.launches.pop();
    await fs.writeFile(records, JSON.stringify({ ...envelope, payload: JSON.stringify(payload) }));
    await expect(inspect()).rejects.toThrow("sidecar_service_launch_evidence_invalid");
  });

  it("rejects missing, obsolete, malformed, cross-scope and cross-incarnation evidence and read failures", async () => {
    const { service, owner, records, directory, inspect } = await fixture();
    await expect(createSidecarLaunchLedger(service, owner)).rejects.toMatchObject({ code: "EEXIST" });
    for (const key of Object.keys(scope)) {
      await expect(inspect({ ...owner, scope: { ...owner.scope, [key]: "other" } })).rejects.toThrow("sidecar_service_launch_evidence_invalid");
    }
    const other = await fixture();
    await fs.copyFile(other.records, records);
    await expect(inspect()).rejects.toThrow("sidecar_service_launch_evidence_invalid");
    await fs.writeFile(records, "{");
    await expect(inspect()).rejects.toThrow("sidecar_service_launch_evidence_invalid");
    await fs.unlink(records);
    await fs.writeFile(path.join(directory, "used.json"), JSON.stringify({ version: 1, scope }));
    await expect(inspect()).rejects.toThrow("sidecar_service_launch_evidence_invalid");
    const failed = createSidecarLaunchProof(fs, path, createHash, { ...sidecarProcessOwnership,
      processMatches: async () => { throw new Error("permission denied"); } });
    await expect(failed.assertRetired(service, owner)).rejects.toThrow("sidecar_service_inspection_failed");
  });

  it("does not advertise a replaceable service with a conflicting retirement receipt", async () => {
    const { directory, inspect } = await fixture();
    await fs.writeFile(path.join(directory, "retired.json"), JSON.stringify({ version: 1 }), { mode: 0o600 });
    await expect(inspect()).rejects.toThrow("sidecar_service_launch_evidence_invalid");
  });

  it("refuses a changed clock context even for an empty inventory", async () => {
    const { owner, inspect } = await fixture();
    const offset = owner.lifetime.boottimeOffset;
    await expect(inspect({ ...owner, lifetime: { ...owner.lifetime,
      boottimeOffset: { ...offset, nanoseconds: (offset.nanoseconds + 1) % 1_000_000_000 } } })).rejects.toThrow("sidecar_service_inspection_failed");
  });

  it("refuses admission when a durable inventory disappears", async () => {
    const { ledger, records } = await fixture();
    await fs.unlink(records);
    await expect(ledger.armOwnedProcess()).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([false, true])("drains racing admission without authorizing a post-stop launch (worker=%s)", async managedWorker => {
    const { ledger, contents } = await fixture();
    const launch = ledger.armOwnedProcess({ managedWorker });
    const stopped = ledger.finish();
    await expect(launch).rejects.toThrow("sidecar_service_not_accepting_work");
    await stopped;
    expect((await contents()).launches).toHaveLength(0);
  });

  it("keeps a permanent crash fence per unsupported operation without impeding an orderly stop", async () => {
    const { ledger, contents, inspect } = await fixture();
    await Promise.all(Array.from({ length: 24 }, () => ledger.markUnsupported("interactive_terminal")));
    expect((await contents()).unsupported).toEqual(["interactive_terminal"]);
    await expect(inspect()).rejects.toThrow("sidecar_service_unsupported_launch_kind");
    await ledger.finish();
    await expect(ledger.armOwnedProcess()).rejects.toThrow("sidecar_service_not_accepting_work");
  });

  it("cleans a stopped daemon's own records only when no native-store claim remains", async () => {
    const { ledger, owner, service, directory } = await fixture();
    await ledger.markUnsupported("interactive_terminal");
    const claim = path.join(directory, "codex-claim-preserved.json");
    await fs.writeFile(claim, "claim", { mode: 0o600 });
    await cleanupStoppedSidecarLaunchLedger(service, owner);
    expect(await fs.readFile(claim, "utf8")).toBe("claim");
    await fs.unlink(claim);
    await cleanupStoppedSidecarLaunchLedger(service, { ...owner, scope: { ...owner.scope, installationId: "foreign" } });
    expect((await fs.lstat(directory)).isDirectory()).toBe(true);
    await cleanupStoppedSidecarLaunchLedger(service, owner);
    await expect(fs.lstat(directory)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("compacts proven no-spawns and keeps simultaneous launches isolated without a cumulative limit", async () => {
    const { ledger, contents, inspect } = await fixture();
    const entries = await Promise.all(Array.from({ length: 135 }, () => ledger.armOwnedProcess()));
    await Promise.all(entries.slice(1).map(launch => launch.complete()));
    expect((await contents()).launches).toHaveLength(1);
    await expect(inspect()).rejects.toThrow("sidecar_service_launch_identity_unrecorded");
    await entries[0]!.complete();
    await ledger.finish();
    expect(await contents()).toEqual({ launches: [], unsupported: [] });
    if (process.platform === "linux") await expect(inspect()).resolves.toBeUndefined();
  });

  it.each([false, true])("distinguishes reuse from a leaderless group without sending a signal (EPERM=%s)", async denied => {
    const { ledger, inspect, owner, service } = await fixture();
    const admission = await ledger.armOwnedProcess();
    const child = spawn("/bin/true", [], { detached: true, stdio: "ignore" });
    const exited = once(child, "exit");
    await admission.recordSpawn(child.pid!);
    await exited;
    const probe = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid !== -child.pid! || signal !== 0) throw new Error("unexpected signal");
      if (denied) throw Object.assign(new Error("different account"), { code: "EPERM" });
      return true;
    });
    const reader = createSidecarLaunchProof(fs, path, createHash, { ...sidecarProcessOwnership,
      processMatches: async () => false,
      readGroupLeaderStart: async () => "999999999999999999",
    });
    await expect(inspect()).rejects.toThrow("sidecar_service_containment_unproven");
    if (process.platform === "linux") await expect(reader.assertRetired(service, owner)).resolves.toBeUndefined();
    expect(probe.mock.calls.every(([pid, signal]) => pid === -child.pid! && signal === 0)).toBe(true);
  });

  it.skipIf(process.platform !== "linux")("verifies a worker inventory left by a crash during completion", async () => {
    const { ledger, inspect, directory } = await fixture();
    const parent = await ledger.armOwnedProcess({ managedWorker: true });
    const worker = (await fs.readdir(directory)).find(name => name.startsWith("worker-"))!;
    const filename = path.join(directory, worker);
    const bytes = await fs.readFile(filename);
    await parent.complete();
    await fs.writeFile(filename, bytes, { mode: 0o600 });
    await expect(inspect()).resolves.toBeUndefined();
    await fs.writeFile(filename, "{}");
    await expect(inspect()).rejects.toThrow("sidecar_service_launch_evidence_invalid");
  });

  it("records a detached leader, refuses early completion, then admits its empty group", async () => {
    const { ledger, contents, inspect } = await fixture();
    const admission = await ledger.armOwnedProcess();
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
    const exited = once(child, "exit");
    try {
      await admission.recordSpawn(child.pid!);
      const [entry] = (await contents()).launches;
      expect(entry).toMatchObject({ state: "identified", process: await sidecarProcessOwnership.readProcess(child.pid!),
        groupId: child.pid, sessionId: child.pid });
      await expect(inspect()).rejects.toThrow("sidecar_service_live_child");
      await expect(admission.complete()).rejects.toThrow("sidecar_service_live_child");
    } finally { child.kill("SIGTERM"); await exited; }
    if (process.platform === "linux") await expect(inspect()).resolves.toBeUndefined();
    await admission.complete();
    await ledger.finish();
  });

  it("can persist a short probe's exact birth identity after exit and before its PID is reaped", async () => {
    const { ledger, contents } = await fixture();
    const admission = await ledger.armOwnedProcess();
    const child = spawn("/bin/true", [], { detached: true, stdio: "ignore" });
    const exited = once(child, "exit");
    // Hold libuv on this turn, allowing even a very short probe to become a zombie.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    await admission.recordSpawn(child.pid!);
    await exited;
    const [entry] = (await contents()).launches;
    expect(entry).toMatchObject({ process: { pid: child.pid, startTime: expect.stringMatching(/^\d+$/u) } });
  });

  it.skipIf(process.platform !== "linux")("requires the nested CLI group to clear after its managed worker exits", async () => {
    const { ledger, directory, inspect } = await fixture();
    const release = path.join(path.dirname(directory), "release-child");
    const parent = await ledger.armOwnedProcess({ managedWorker: true });
    // Model the real two-process worker. The outer supervisor creates an
    // inner worker in its own group. Only that worker can own nested launches.
    const program = `
      import { openSidecarWorkerLaunchLedger } from "./src/server/sidecar/sidecar-launch-ledger.ts";
      import { spawn } from "node:child_process";
      const ledger = await openSidecarWorkerLaunchLedger(process.argv[1]);
      const intent = ledger.armOwnedProcess();
      const child = spawn(process.execPath, ["-e",
        "const fs=require('node:fs'); setInterval(()=>{if(fs.existsSync(process.argv[1]))process.exit()},20); setTimeout(()=>process.exit(),10000)",
        process.argv[2]], { stdio: "ignore", detached: true });
      intent.recordSpawn(child.pid);
      child.unref(); // Crash without a completion, leaving a live independent group.
    `;
    const outer = spawn(process.execPath, ["-e", `
      const inner = require("node:child_process").spawn(process.execPath,
        ["--import","tsx","--input-type=module","-e",...process.argv.slice(1)], {stdio:"inherit"});
      inner.on("exit", code => process.exit(code ?? 1));
    `, program, parent.workerLedger!, release], { detached: true, stdio: ["ignore", "ignore", "pipe"] });
    const exited = once(outer, "exit");
    let error = "";
    outer.stderr.on("data", data => { error += data; });
    try {
      await parent.recordSpawn(outer.pid!);
      expect((await exited)[0], error).toBe(0);
      await expect(inspect()).rejects.toThrow("sidecar_service_live_child");
      await expect(parent.complete()).rejects.toThrow("sidecar_service_live_child");
    } finally { await fs.writeFile(release, "done"); }
    await vi.waitFor(async () => expect(inspect()).resolves.toBeUndefined(), { timeout: 3_000 });
    await parent.complete();
    await ledger.finish();
    expect((await fs.readdir(directory)).sort()).toEqual(["launches.json", "maintenance.json"]);
  });

  it.skipIf(process.platform !== "linux")("accepts a final-thread zombie with zero launches even while its process group remains", async () => {
    const service = await fs.mkdtemp(path.join(tmpdir(), "sedes-launches-"));
    roots.push(service);
    // Keep the actual parent blocked until this test permits a waitpid.
    const parent = spawn(process.execPath, ["-e", [
      "const child=require('node:child_process').spawn('/bin/sleep',['20'],{detached:true,stdio:'ignore'});",
      "require('fs').writeSync(1,String(child.pid)); require('fs').readSync(0,Buffer.alloc(1),0,1,null);",
      "child.kill('SIGTERM');",
    ].join("")], { stdio: ["pipe", "pipe", "inherit"] });
    const released = once(parent, "exit");
    try {
      const [bytes] = await once(parent.stdout, "data");
      const pid = Number(bytes.toString());
      const identity = await sidecarProcessOwnership.readProcess(pid);
      if (!identity) throw new Error("fixture PID unavailable");
      const owner = { scope, serviceIncarnation: randomUUID(), process: identity, lifetime: await sidecarProcessOwnership.readTargetLifetime() };
      await createSidecarLaunchLedger(service, owner);
      process.kill(pid, "SIGTERM");
      await vi.waitFor(async () => expect(await fs.readFile("/proc/" + pid + "/stat", "utf8")).toMatch(/\) Z /u));
      expect(process.kill(-pid, 0)).toBe(true);
      await expect(assertSidecarLaunchesRetired(service, owner)).resolves.toBeUndefined();
    } finally { parent.stdin.end("x"); await released; }
  });

  it.skipIf(process.platform !== "linux")("reports a surviving member of the original group after leader exit", async () => {
    const { ledger, inspect } = await fixture();
    const admission = await ledger.armOwnedProcess();
    const leader = spawn(process.execPath, ["-e", "require('child_process').spawn('/bin/sleep',['15'],{stdio:'ignore'}).unref()"],
      { detached: true, stdio: "ignore" });
    const exited = once(leader, "exit");
    try {
      await admission.recordSpawn(leader.pid!);
      await exited;
      await expect(inspect()).rejects.toThrow("sidecar_service_containment_unproven");
    } finally { try { process.kill(-leader.pid!, "SIGTERM"); } catch { /* Already exited. */ } }
    await vi.waitFor(async () => { await expect(inspect()).resolves.toBeUndefined(); });
  });
});
