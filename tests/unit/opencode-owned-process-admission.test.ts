import { ChildProcess, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOpenCodeRuntimeOwnershipLifecycle } from "../../src/server/backends/opencode/opencode-runtime-ownership.js";
import { startOpenCodeOwnedProcess } from "../../src/server/backends/opencode/opencode-owned-process.js";
import { launchOpenCodeProcess, OpenCodeOwnedCleanupUnprovedError } from "../../src/server/backends/opencode/opencode-process-cleanup.js";
import { OpenCodeRuntimeError } from "../../src/server/backends/opencode/opencode-release.js";
import { createSidecarLaunchLedger, type SidecarLaunchRecorder } from "../../src/server/sidecar/sidecar-launch-ledger.js";
import { sidecarProcessOwnership } from "../../src/server/sidecar/sidecar-process-ownership.js";

const denied = vi.hoisted(() => ({ pid: 0, reads: [] as string[] }));
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  const check = (name: string) => {
    if (denied.pid && (name === "/proc" || [`/proc/${denied.pid}/stat`, `/proc/${denied.pid}/environ`].includes(name))) {
      denied.reads.push(name); throw Object.assign(new Error("unrelated SSH login"), { code: "EACCES" });
    }
  };
  return { ...fs,
    open: async (...args: Parameters<typeof fs.open>) => { check(String(args[0])); return fs.open(...args); },
    readdir: async (...args: Parameters<typeof fs.readdir>) => { check(String(args[0])); return fs.readdir(...args); },
    readFile: async (...args: Parameters<typeof fs.readFile>) => { check(String(args[0])); return fs.readFile(...args); },
  };
});
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { denied.pid = 0; denied.reads = []; vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
async function fixture(version = "2.3.0", stall?: "--version" | "serve",
  armOwnedProcess?: SidecarLaunchRecorder["armOwnedProcess"] | "ledger", installationId = "installation", sharedRoot?: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), "oc-launch-admission-")); cleanups.push(() => rm(root, { recursive: true, force: true }));
  const nativeStorePath = path.join(root, "opencode.db");
  const authority = { tenantId: "tenant", principalId: "principal", backendInstanceId: "shared-backend", executionEnvironmentId: "host" };
  const hostIncarnation = `launcher-${installationId}`;
  const service = {
    serviceIncarnation: hostIncarnation, scope: { tenantId: "tenant", principalId: "principal", executionEnvironmentId: "host", installationId },
    process: (await sidecarProcessOwnership.readProcess(process.pid))!, lifetime: await sidecarProcessOwnership.readTargetLifetime(),
  };
  const ledger = armOwnedProcess === "ledger" ? await createSidecarLaunchLedger(root, service) : undefined;
  const launchRecorder = typeof armOwnedProcess === "function" ? { armOwnedProcess, owner: service } : ledger;
  const lifecycle = createOpenCodeRuntimeOwnershipLifecycle({ authority, ownershipDirectory: sharedRoot ?? root,
    label: "test", ownership: "owned", installationId, hostIncarnation, launchRecorder });
  const lease = await lifecycle.acquire();
  cleanups.push(() => lease.release());
  const owner = path.join(lifecycle.ownershipDirectory, `${lease.authorityKey}.lock`, "owner.json");
  const log = path.join(root, "launched.jsonl"), executablePath = path.join(root, "opencode2"), pending = path.join(root, "pending.pid");
  await writeFile(executablePath, `#!${process.execPath}\nconst fs=require('node:fs');
const persisted=JSON.parse(fs.readFileSync(${JSON.stringify(owner)},'utf8'));
if(!persisted.launch || process.env.SEDES_OPENCODE_RUNTIME_OWNER!==undefined) process.exit(93);
const fields=fs.readFileSync("/proc/self/stat","utf8").split(") ").pop().split(" ");
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({mode:process.argv[2],kind:persisted.launch.kind,pid:process.pid,group:Number(fields[2]),session:Number(fields[3]),cwd:process.cwd(),database:process.env.OPENCODE_DB,config:process.env.OPENCODE_CONFIG_DIR})+'\\n');
if(process.argv[2]===${JSON.stringify(stall ?? "never")}) { fs.writeFileSync(${JSON.stringify(pending)},String(process.pid)); setInterval(()=>{},1000); if(process.argv[2]==='serve') { process.stdin.resume(); process.stdin.on('end',()=>process.exit(0)); } }
else if(process.argv[2]==='--version') { process.stdout.write('opencode v${version}\\n'); }
else { process.stdout.write(JSON.stringify({url:'http://127.0.0.1:47999'})+'\\n'); process.stdin.resume(); process.stdin.on('end',()=>process.exit(0)); }
`); await chmod(executablePath, 0o700);
  return { lease, ledger, owner, root, log, pending, input: { executablePath, workingDirectory: root, nativeStorePath, configDirectory: root,
    environment: { HOME: root }, ownershipLease: lease } };
}

describe.skipIf(process.platform !== "linux")("OpenCode owned launch admission", () => {
  it.each(["probe", "serve"] as const)("settles the %s launch when resource exhaustion returns neither PID nor stdio", async kind => {
    const f = await fixture("2.3.0", undefined, "ledger");
    const readStartup = vi.fn();
    await expect(launchOpenCodeProcess(f.input, kind, () => {
      const failed = new ChildProcess();
      process.nextTick(() => failed.emit("error", Object.assign(new Error("spawn failed"), { code: "EMFILE" })));
      return failed as ChildProcessWithoutNullStreams;
    }, readStartup)).rejects.toThrow(kind === "probe" ? "opencode_version_probe_failed" : "opencode_owned_start_failed");
    expect(readStartup).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(f.owner, "utf8")).launch).toBeNull();
    await f.ledger!.finish();
    await f.lease.release();
  });

  it.each(["2.3.0", "2.3.0+vendor.1", "2.3.1+vendor.1", "3.0.0"])("admits stable executable %s before resident launch", async version => {
    const f = await fixture(version);
    const owner = await startOpenCodeOwnedProcess(f.input); cleanups.push(() => owner.stop());
    expect(owner.runtimeVersion).toBe(version);
    expect((await readFile(f.log, "utf8")).includes('"serve"')).toBe(true);
  });
  it.each(["1.18.30", "2.0.32", "2.1.0", "2.1.0+build.1", "2.1.1", "2.1.1+build.1", "2.2.5", "2.2.5+build.1", "2.2.6", "2.2.6+build.1", "2.2.99", "2.3.0-rc.1", "02.3.0"])("rejects incompatible executable %s before resident launch", async version => {
    const f = await fixture(version);
    await expect(startOpenCodeOwnedProcess(f.input)).rejects.toThrow("opencode_release_incompatible");
    expect((await readFile(f.log, "utf8")).includes('"serve"')).toBe(false);
  });
  it.each(["--version", "serve"] as const)("cancels the pending %s launch and proves process cleanup before rejecting", async phase => {
    const f = await fixture("2.3.0", phase), controller = new AbortController();
    const started = startOpenCodeOwnedProcess({ ...f.input, signal: controller.signal });
    const rejected = expect(started).rejects.toThrow("opencode_request_aborted");
    let pid = 0;
    await vi.waitFor(async () => { pid = Number(await readFile(f.pending, "utf8")); expect(pid).toBeGreaterThan(0); });
    controller.abort();
    await rejected;
    expect(await sidecarProcessOwnership.readProcess(pid)).toBeUndefined();
    const records = await readFile(f.log, "utf8");
    expect(records.includes('"serve"')).toBe(phase === "serve");
  }, 10_000);
  it("arms and settles both the host and sidecar for each independent launch", async () => {
    const activity: string[] = [];
    const f = await fixture("2.3.0", undefined, async () => {
      activity.push("arm");
      return { async recordSpawn(pid) { activity.push(`spawn:${pid}`); }, async complete() { activity.push("complete"); } };
    }), guard = vi.fn();
    const owner = await startOpenCodeOwnedProcess({ ...f.input, assertLaunchAdmission: guard }); cleanups.push(() => owner.stop());
    const records = (await readFile(f.log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(records).toMatchObject([{ mode: "--version", kind: "probe" }, { mode: "serve", kind: "serve" }]);
    for (const record of records) expect(record).toMatchObject({ group: record.pid, session: record.pid });
    expect(guard).toHaveBeenCalledTimes(2);
    expect(activity).toEqual(["arm", `spawn:${records[0].pid}`, "complete", "arm", `spawn:${owner.pid}`]);
    expect(JSON.parse(await readFile(f.owner, "utf8")).launch).toMatchObject({ kind: "serve", state: "identified", group: { pid: owner.pid } });
    await expect(f.lease.release()).rejects.toThrow("release_unproved");
    await owner.stop();
    expect(activity.at(-1)).toBe("complete");
    expect(JSON.parse(await readFile(f.owner, "utf8")).launch).toBeNull();
  });
  it("resolves opencode2 on the host PATH and inherits cwd without adding native path overrides", async () => {
    const f = await fixture(), root = path.dirname(f.input.executablePath);
    const owner = await startOpenCodeOwnedProcess({ environment: { HOME: root, PATH: `/missing:${root}` }, ownershipLease: f.lease });
    cleanups.push(() => owner.stop());
    expect(owner.executablePath).toBe(f.input.executablePath);
    const records = (await readFile(f.log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(records).toMatchObject([
      { mode: "--version", kind: "probe", cwd: process.cwd() },
      { mode: "serve", kind: "serve", cwd: process.cwd() },
    ]);
    for (const record of records) { expect(record.database).toBeUndefined(); expect(record.config).toBeUndefined(); }
    await owner.stop();
  });
  it.each([1, 2])("checks synchronous service admission immediately before spawn %s", async denial => {
    const f = await fixture(); let called = 0;
    const guard = () => { if (++called === denial) throw new OpenCodeRuntimeError("opencode_controller_stale"); };
    await expect(startOpenCodeOwnedProcess({ ...f.input, assertLaunchAdmission: guard })).rejects.toThrow("opencode_controller_stale");
    const records = await readFile(f.log, "utf8").catch(() => "");
    expect(records.includes('"serve"')).toBe(false);
    expect(records.includes('"--version"')).toBe(denial === 2);
  });
  it("retains the exact cleanup closure when failed startup cleanup needs another attempt", async () => {
    const cleanup = vi.fn(async () => {}).mockRejectedValueOnce(new Error("temporary ledger failure"));
    const f = await fixture("0.0.0", undefined, async () => ({ recordSpawn: async () => {}, complete: cleanup }));
    const failure = await startOpenCodeOwnedProcess(f.input).catch(error => error);
    expect(failure).toBeInstanceOf(OpenCodeOwnedCleanupUnprovedError);
    expect(cleanup).toHaveBeenCalledOnce(); await failure.retryCleanup(); expect(cleanup).toHaveBeenCalledTimes(2);
    expect((await readFile(f.log, "utf8")).includes('"serve"')).toBe(false);
  });
  it("rechecks admission after service arming and settles a known no-spawn", async () => {
    let allowed = true;
    const complete = vi.fn(async () => {}), recordSpawn = vi.fn(async () => {});
    const f = await fixture("2.3.0", undefined, async () => { allowed = false; return { complete, recordSpawn }; });
    await expect(startOpenCodeOwnedProcess({ ...f.input, assertLaunchAdmission() {
      if (!allowed) throw new OpenCodeRuntimeError("opencode_controller_stale");
    } })).rejects.toThrow("opencode_controller_stale");
    expect(complete).toHaveBeenCalledOnce();
    expect(recordSpawn).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(f.owner, "utf8")).launch).toBeNull();
    await expect(readFile(f.log)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("bounds probe and server pipe draining when detached tools inherit stdout and stderr", async () => {
    const f = await fixture("2.3.0", undefined, "ledger");
    await writeFile(f.input.executablePath, `#!${process.execPath}
const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)"],
  { detached: true, stdio: ["ignore", "inherit", "inherit"] });
require("node:fs").appendFileSync(${JSON.stringify(f.log)}, child.pid + "\\n");
child.unref();
if (process.argv[2] === "--version") console.log("opencode v2.3.0");
else { console.log(JSON.stringify({url:"http://127.0.0.1:47999"})); process.stdin.resume(); process.stdin.on("end",()=>process.exit(0)); }
`);
    try {
      const owner = await startOpenCodeOwnedProcess({ ...f.input, signal: AbortSignal.timeout(4_000) });
      await owner.stop();
      await f.ledger!.finish();
      const escaped = (await readFile(f.log, "utf8")).trim().split("\n").map(Number);
      expect(escaped).toHaveLength(2);
      for (const pid of escaped) expect(await sidecarProcessOwnership.readProcess(pid)).toBeDefined();
    } finally {
      for (const id of (await readFile(f.log, "utf8").catch(() => "")).trim().split("\n")) {
        const pid = Number(id);
        if (pid > 1 && await sidecarProcessOwnership.readProcess(pid)) process.kill(pid, "SIGKILL");
      }
    }
  }, 10_000);
  it("refuses to execute when durable service admission fails", async () => {
    const f = await fixture("2.3.0", undefined, async () => { throw new Error("service coverage missing"); });
    await expect(startOpenCodeOwnedProcess(f.input)).rejects.toThrow("service coverage missing");
    await expect(readFile(f.log)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it.each([1, 2])("drains launch %i when the service cannot record its identity", async failure => {
    const pids: number[] = [], complete = vi.fn(async () => {});
    const f = await fixture("2.3.0", undefined, async () => ({
      async recordSpawn(pid: number) { pids.push(pid); if (pids.length === failure) throw new Error("publication failed"); },
      complete,
    }));
    await expect(startOpenCodeOwnedProcess(f.input)).rejects.toThrow("opencode_runtime_owner_write_failed");
    expect(complete).toHaveBeenCalledTimes(failure);
    for (const pid of pids) expect(await sidecarProcessOwnership.readProcess(pid)).toBeUndefined();
    expect(JSON.parse(await readFile(f.owner, "utf8")).launch).toBeNull();
  });
  it("leaves a second installation and a newer same-account login alone when stat and environ are denied", async () => {
    const a = await fixture("2.3.0", undefined, "ledger", "pc");
    const b = await fixture("2.3.0", undefined, "ledger", "srv", a.root);
    const pc = await startOpenCodeOwnedProcess(a.input); cleanups.push(() => pc.stop());
    const srv = await startOpenCodeOwnedProcess(b.input); cleanups.push(() => srv.stop());
    const login = spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)"], { detached: true, stdio: "ignore" });
    cleanups.push(async () => {
      if (login.exitCode === null && login.signalCode === null) { const exited = once(login, "exit"); login.kill(); await exited; }
    });
    denied.pid = login.pid!;
    await expect(b.ledger!.finish()).rejects.toThrow("sidecar_service_cleanup_unproven");
    await srv.stop(); await b.lease.release(); await b.ledger!.finish();
    expect(denied.reads).toEqual([]);
    expect((await readdir(a.root)).filter(name => name.endsWith(".lock"))).toEqual([a.lease.authorityKey + ".lock"]);
    expect(await sidecarProcessOwnership.readProcess(srv.pid)).toBeUndefined();
    expect(await sidecarProcessOwnership.readProcess(pc.pid)).toBeDefined();
    expect(login.exitCode).toBeNull(); expect(login.signalCode).toBeNull();
    await pc.stop(); await a.lease.release(); await a.ledger!.finish();
    expect(denied.reads).toEqual([]);
  });
});
