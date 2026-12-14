import { openCodeFixtureOwnerBytes } from "../helpers/opencode-launch-lease.js";
import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, writeFile, rm, link, symlink, unlink, rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOpenCodeRuntimeOwnershipLifecycle, inspectOpenCodeRuntimeOwner, recoverOpenCodeRuntimeOwner } from "../../src/server/backends/opencode/opencode-runtime-ownership.js";
import * as processTable from "../../src/server/runtime/process-table.js";
import { assertSidecarLaunchesRetired, recordSidecarLaunchRetirement, assertSidecarLaunchRetirementRecorded,
  createSidecarLaunchLedger, type SidecarLaunchOwner } from "../../src/server/sidecar/sidecar-launch-ledger.js";
import { sidecarProcessOwnership, type SidecarProcessIdentity } from "../../src/server/sidecar/sidecar-process-ownership.js";

const claim = vi.hoisted(() => ({} as Partial<Record<"pause" | "move" | "unlink" | "rmdir", () => Promise<void>>>));
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, rename: async (...args: Parameters<typeof fs.rename>) => {
    if (String(args[1]).includes("released-")) await claim.pause?.();
    if (String(args[1]).includes(".lock.retired-")) await claim.move?.();
    return fs.rename(...args);
  }, unlink: async (file: string) => {
    if (String(file).includes("/released-")) await claim.unlink?.();
    return fs.unlink(file);
  }, rmdir: async (dir: string) => {
    if (String(dir).includes(".lock.retired-")) await claim.rmdir?.();
    return fs.rmdir(dir);
  } };
});
const roots: string[] = [], children: ChildProcess[] = [], descendants: SidecarProcessIdentity[] = [];
afterEach(async () => {
  claim.pause = claim.move = claim.unlink = claim.rmdir = undefined;
  vi.restoreAllMocks();
  for (const child of children.splice(0)) { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }
  for (const identity of descendants.splice(0)) {
    if (await sidecarProcessOwnership.processMatches(identity)) process.kill(identity.pid, "SIGKILL");
  }
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
async function fixture(ownership: "owned" | "external" = "owned") {
  const root = await mkdtemp(path.join(os.tmpdir(), "oc-owner-recovery-")); roots.push(root);
  const authority = { tenantId: "tenant", principalId: "principal", backendInstanceId: "backend", executionEnvironmentId: "local" };
  const lifecycle = createOpenCodeRuntimeOwnershipLifecycle({ installationId: "srv", ownershipDirectory: root, authority, label: "test", ownership, hostIncarnation: "test-incarnation" });
  return { root, authority, target: { authorityKey: lifecycle.authorityKey, ownershipDirectory: root }, lifecycle };
}
async function ownerFile(root: string) {
  return path.join(root, (await readdir(root)).find(name => name.endsWith(".lock"))!, "owner.json");
}
async function makeStale(f: Awaited<ReturnType<typeof fixture>>) {
  await f.lifecycle.acquire();
  const filename = await ownerFile(f.root), record = JSON.parse(await readFile(filename, "utf8"));
  record.process.pid = 2_000_000_000;
  await writeFile(filename, openCodeFixtureOwnerBytes(record));
  return inspectOpenCodeRuntimeOwner(f.target);
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function killedOwner(f: Awaited<ReturnType<typeof fixture>>, ownership: "owned" | "external",
  mode: "unused" | "live" | "armed" | "leaderless" | "sidecar" | "releasing") {
  const source = fileURLToPath(new URL("../../src/server/backends/opencode/opencode-runtime-ownership.ts", import.meta.url));
  const modulePath = (name: string) => JSON.stringify(fileURLToPath(new URL("../../src/server/" + name + ".ts", import.meta.url)));
  const script = `import { createOpenCodeRuntimeOwnershipLifecycle } from ${JSON.stringify(source)};
    import { spawn } from 'node:child_process';
    import { once } from 'node:events';
    import { captureOwnedProcessGroup } from ${modulePath("runtime/owned-process-group")};
    import { createSidecarLaunchLedger } from ${modulePath("sidecar/sidecar-launch-ledger")};
    import { sidecarProcessOwnership } from ${modulePath("sidecar/sidecar-process-ownership")};
    const mode = ${JSON.stringify(mode)}, root = ${JSON.stringify(f.root)};
    const owner = { scope: { installationId: "srv", tenantId: "tenant", principalId: "principal", executionEnvironmentId: "local" },
      serviceIncarnation: "killed-service", process: await sidecarProcessOwnership.readProcess(process.pid),
      lifetime: await sidecarProcessOwnership.readTargetLifetime() };
    const launchRecorder = mode === "sidecar" || mode === "armed" ? await createSidecarLaunchLedger(root, owner) : undefined;
    const lease = await createOpenCodeRuntimeOwnershipLifecycle({ installationId: "srv",ownershipDirectory:root, authority:${JSON.stringify(f.authority)},
      label:'killed fixture', ownership:${JSON.stringify(ownership)}, hostIncarnation:owner.serviceIncarnation, launchRecorder}).acquire();
    let pid = null, member = null;
    if (mode === "releasing") {
      const fs = (await import('node:fs/promises')).default;
      const rename = fs.rename;
      fs.rename = async (source, destination) => {
        if (!destination.includes(".lock.retired-")) return rename(source, destination);
        process.stdout.write(JSON.stringify({pid, member, owner})+'\\n');
        await new Promise(() => setInterval(() => {}, 1000));
      };
      (await import('node:module')).syncBuiltinESMExports();
      await lease.release();
      throw new Error("fixture missed directory retirement");
    }
    if (mode !== "unused") {
      const launch = await lease.armLaunch(mode === "armed" ? "probe" : "serve");
      if (mode !== "armed") {
        const child = mode === "leaderless"
          ? spawn('/bin/sh', ['-c', 'sleep 60 >/dev/null & echo $!; wait'], {detached:true,stdio:['ignore','pipe','ignore']})
          : spawn(process.execPath, ['-e','setTimeout(()=>{},60000)'], {detached:true,stdio:'ignore'});
        const output = child.stdout && once(child.stdout, 'data');
        await launch.recordSpawn(captureOwnedProcessGroup(child));
        pid=child.pid;
        if (output) { member = Number((await output)[0]); const exited = once(child, 'exit'); child.kill("SIGKILL"); await exited; }
      }
    }
    process.stdout.write(JSON.stringify({pid, member, owner})+'\\n'); setInterval(()=>{},1000);`;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  const result = await new Promise<{ pid: number | null; owner: SidecarLaunchOwner; member: number | null }>((resolve, reject) => {
    let output = "", diagnostic = "";
    child.stderr!.on("data", chunk => { diagnostic += String(chunk); });
    child.stdout!.on("data", chunk => { output += String(chunk); if (output.includes("\n")) resolve(JSON.parse(output.split("\n")[0]!)); });
    child.once("exit", () => reject(new Error(`owner fixture exited: ${diagnostic}`)));
  });
  const ownedPid = result.member ?? result.pid;
  if (ownedPid) descendants.push((await sidecarProcessOwnership.readProcess(ownedPid))!);
  const exited = once(child, "exit"); child.kill("SIGKILL"); await exited;
  return result;
}

describe.skipIf(process.platform !== "linux")("OpenCode persisted owner recovery", () => {
  it.each(["tenantId", "principalId", "backendInstanceId", "executionEnvironmentId"] as const)(
    "leases runtime authority independently when only %s differs", async field => {
      const f = await fixture("external");
      const first = await f.lifecycle.acquire();
      const other = createOpenCodeRuntimeOwnershipLifecycle({ installationId: "srv", ownershipDirectory: f.root,
        authority: { ...f.authority, [field]: "another" }, ownership: "external", label: "other", hostIncarnation: "other-host" });
      const second = await other.acquire();
      try {
        expect(second.authorityKey).not.toBe(first.authorityKey);
        await expect(f.lifecycle.acquire()).rejects.toThrow("opencode_runtime_owner_already_owned");
        await expect(other.acquire()).rejects.toThrow("opencode_runtime_owner_already_owned");
        expect((await inspectOpenCodeRuntimeOwner(f.target)).record.authority).toEqual(f.authority);
      } finally { await first.release(); await second.release(); }
      expect(await readdir(f.root)).toEqual([]);
    });

  it("allows identical backend authorities from different installations and preserves both fences", async () => {
    const f = await fixture(), srv = await f.lifecycle.acquire();
    const pc = createOpenCodeRuntimeOwnershipLifecycle({ installationId: "pc", authority: f.authority,
      ownershipDirectory: f.root, ownership: "owned", label: "other", hostIncarnation: "other-host" });
    const other = await pc.acquire(), target = { ...f.target, authorityKey: pc.authorityKey };
    expect(pc.authorityKey).not.toBe(f.target.authorityKey);
    const snapshot = await inspectOpenCodeRuntimeOwner(target);
    expect(snapshot.record.installationId).toBe("pc");
    expect((await inspectOpenCodeRuntimeOwner(f.target)).record.installationId).toBe("srv");
    await expect(pc.acquire()).rejects.toThrow("already_owned");
    await srv.release();
    expect(await inspectOpenCodeRuntimeOwner(target)).toEqual(snapshot);
    await other.release();
    expect(await readdir(f.root)).toEqual([]);
  });

  it("keeps even a partial unscoped v1 lock fenced across installations", async () => {
    const f = await fixture(), a = f.authority;
    const key = createHash("sha256").update(JSON.stringify(["sedes.opencode.runtime-owner.v1",
      a.tenantId, a.principalId, a.backendInstanceId, a.executionEnvironmentId])).digest("hex");
    const lock = path.join(f.root, key + ".lock");
    await mkdir(lock, { mode: 0o700 });
    await expect(f.lifecycle.acquire()).rejects.toThrow("recovery_required");
    await writeFile(path.join(lock, "owner.json"), "{");
    const pc = createOpenCodeRuntimeOwnershipLifecycle({ installationId: "pc", authority: a,
      ownershipDirectory: f.root, ownership: "owned", label: "other", hostIncarnation: "other-host" });
    await expect(pc.acquire()).rejects.toThrow("recovery_required");
    expect(await readdir(f.root)).toEqual([key + ".lock"]);
    expect(await readFile(path.join(lock, "owner.json"), "utf8")).toBe("{");
  });

  it("rejects another installation's recorder and durably rolls back a denied no-spawn", async () => {
    const f = await fixture();
    const owner = { serviceIncarnation: "sidecar", scope: { installationId: "srv", tenantId: "tenant", principalId: "principal",
      executionEnvironmentId: "local" }, process: (await sidecarProcessOwnership.readProcess(process.pid))!,
      lifetime: await sidecarProcessOwnership.readTargetLifetime() };
    const armOwnedProcess = vi.fn(async () => {
      expect((await inspectOpenCodeRuntimeOwner(f.target)).record.launch).toEqual({ state: "armed", kind: "probe" });
      throw new Error("sidecar admission denied");
    });
    const acquire = (installationId: string) => createOpenCodeRuntimeOwnershipLifecycle({ installationId, authority: f.authority,
      ownershipDirectory: f.root, ownership: "owned", label: "test", hostIncarnation: owner.serviceIncarnation,
      launchRecorder: { owner, armOwnedProcess } }).acquire();
    await expect(acquire("pc")).rejects.toThrow("lease_mismatch");
    expect(await readdir(f.root)).toEqual([]);
    const lease = await acquire("srv");
    await expect(lease.armLaunch("probe")).rejects.toThrow("sidecar admission denied");
    expect(armOwnedProcess).toHaveBeenCalledOnce();
    expect((await inspectOpenCodeRuntimeOwner(f.target)).record.launch).toBeNull();
    await lease.release();
  });

  it("persists the owner and host incarnation before any launch", async () => {
    const f = await fixture(), lease = await f.lifecycle.acquire();
    const inspected = await inspectOpenCodeRuntimeOwner(f.target);
    expect(inspected.record).toMatchObject({ version: 2, ownership: "owned", hostIncarnation: "test-incarnation", launch: null,
      process: { pid: process.pid }, authorityKey: f.target.authorityKey, authority: f.authority });
    await expect(recoverOpenCodeRuntimeOwner({ authorityKey: f.target.authorityKey, ownershipDirectory: f.root,
      expectedInspectionFingerprint: inspected.fingerprint, terminateOwnedGroup: true })).rejects.toThrow("already_owned");
    await lease.release(); expect(await readdir(f.root)).toEqual([]);
  });

  it("releases a positively dead external attachment without native controls or signals", async () => {
    const f = await fixture("external"); await killedOwner(f, "external", "unused");
    const { record } = await inspectOpenCodeRuntimeOwner(f.target);
    const signal = vi.spyOn(process, "kill");
    const lease = await f.lifecycle.acquire();
    await expect(lease.armLaunch("probe")).rejects.toThrow("lease_mismatch");
    await lease.release();
    // Linux corroborates a missing procfs entry with a signal-zero probe.
    expect(signal).toHaveBeenCalledWith(record.process.pid, 0);
    for (const call of signal.mock.calls) expect(call).toEqual([record.process.pid, 0]);
  });

  it("refuses a surviving group after SIGKILL and recovers only the inspected owner", async () => {
    const f = await fixture();
    const otherLease = await createOpenCodeRuntimeOwnershipLifecycle({ installationId: "srv", authority: { ...f.authority, backendInstanceId: "other-backend" },
      ownershipDirectory: f.root, ownership: "owned", label: "unrelated runtime", hostIncarnation: "unrelated-host" }).acquire();
    const canary = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
      stdio: "ignore", detached: true,
    }); children.push(canary);
    const pid = (await killedOwner(f, "owned", "live")).pid!;
    const inspected = await inspectOpenCodeRuntimeOwner(f.target);
    await expect(f.lifecycle.acquire()).rejects.toThrow("opencode_runtime_owner_recovery_required");
    expect(alive(pid)).toBe(true); expect(alive(canary.pid!)).toBe(true);
    await recoverOpenCodeRuntimeOwner({ authorityKey: f.target.authorityKey, ownershipDirectory: f.root,
      expectedInspectionFingerprint: inspected.fingerprint, terminateOwnedGroup: true });
    expect(await sidecarProcessOwnership.readProcess(pid)).toBeUndefined();
    expect(alive(canary.pid!)).toBe(true);
    const next = await f.lifecycle.acquire();
    expect((await inspectOpenCodeRuntimeOwner(f.target)).record.token).not.toBe(inspected.record.token);
    await next.release();
    const exited = once(canary, "exit"); canary.kill("SIGKILL"); await exited; await otherLease.release();
  }, 20_000);

  it("automatically retires the dead owner's empty recorded group without signalling anyone", async () => {
    const f = await fixture(), { pid } = await killedOwner(f, "owned", "live");
    const previous = await inspectOpenCodeRuntimeOwner(f.target);
    expect(previous.record.launch).toMatchObject({ state: "identified", group: { pid } });
    expect(await sidecarProcessOwnership.processMatches(descendants.at(-1)!)).toBe(true);
    process.kill(pid!, "SIGKILL");
    await vi.waitFor(() => expect(alive(pid!)).toBe(false));
    const signal = vi.spyOn(process, "kill");
    const next = await f.lifecycle.acquire();
    expect(signal.mock.calls.every(([, sig]) => sig === 0)).toBe(true);
    expect((await inspectOpenCodeRuntimeOwner(f.target)).record.token).not.toBe(previous.record.token);
    await next.release();
  });

  it("settles the sidecar only after the dead owner's exact recorded group is clear", async () => {
    const f = await fixture(), { owner, pid } = await killedOwner(f, "owned", "sidecar");
    const inspected = await inspectOpenCodeRuntimeOwner(f.target);
    expect(inspected.record).toMatchObject({ installationId: "srv", hostIncarnation: owner.serviceIncarnation,
      launch: { state: "identified", kind: "serve", group: { pid } } });
    await expect(assertSidecarLaunchesRetired(f.root, owner)).rejects.toThrow("sidecar_service_live_child");
    await expect(f.lifecycle.acquire()).rejects.toThrow("recovery_required");
    await recoverOpenCodeRuntimeOwner({ ...f.target, expectedInspectionFingerprint: inspected.fingerprint, terminateOwnedGroup: true });
    await recordSidecarLaunchRetirement(f.root, owner);
    await assertSidecarLaunchRetirementRecorded(f.root, owner);
    const recorder = await createSidecarLaunchLedger(f.root, { ...owner, serviceIncarnation: "replacement",
      process: (await sidecarProcessOwnership.readProcess(process.pid))! });
    const next = await createOpenCodeRuntimeOwnershipLifecycle({ installationId: "srv", ownershipDirectory: f.root, authority: f.authority, ownership: "owned",
      label: "replacement", hostIncarnation: recorder.owner.serviceIncarnation, launchRecorder: recorder }).acquire();
    await next.release(); await recorder.finish();
  });
  it("preserves both fences after a crash before a spawned identity is recorded", async () => {
    const f = await fixture(), { owner } = await killedOwner(f, "owned", "armed");
    const inspected = await inspectOpenCodeRuntimeOwner(f.target);
    expect(inspected.record.launch).toEqual({ state: "armed", kind: "probe" });
    await expect(assertSidecarLaunchesRetired(f.root, owner)).rejects.toThrow("sidecar_service_launch_identity_unrecorded");
    const signal = vi.spyOn(process, "kill");
    await expect(recoverOpenCodeRuntimeOwner({ ...f.target, expectedInspectionFingerprint: inspected.fingerprint,
      terminateOwnedGroup: true })).rejects.toThrow("recovery_required");
    expect(signal.mock.calls.every(([, sig]) => sig === 0)).toBe(true);
    expect(await inspectOpenCodeRuntimeOwner(f.target)).toEqual(inspected);
  });
  it("does not signal a leaderless group from a stale record, even on explicit termination", async () => {
    const f = await fixture(), { member } = await killedOwner(f, "owned", "leaderless");
    const inspected = await inspectOpenCodeRuntimeOwner(f.target), signal = vi.spyOn(process, "kill");
    await expect(recoverOpenCodeRuntimeOwner({ ...f.target, expectedInspectionFingerprint: inspected.fingerprint,
      terminateOwnedGroup: true })).rejects.toThrow("recovery_required");
    expect(signal.mock.calls.every(([, sig]) => sig === 0)).toBe(true);
    expect(alive(member!)).toBe(true);
    expect(await inspectOpenCodeRuntimeOwner(f.target)).toEqual(inspected);
  });
  it("retires a reused group without signalling its newer occupant", async () => {
    const f = await fixture(), { pid } = await killedOwner(f, "owned", "live");
    const observed = processTable.readProcessEntrySync(pid!)!;
    vi.spyOn(processTable, "readProcessEntrySync").mockReturnValue({ ...observed, startTime: String(BigInt(observed.startTime) + 1n) });
    const inspected = await inspectOpenCodeRuntimeOwner(f.target), signal = vi.spyOn(process, "kill");
    await recoverOpenCodeRuntimeOwner({ ...f.target, expectedInspectionFingerprint: inspected.fingerprint, terminateOwnedGroup: true });
    expect(signal.mock.calls.every(([, sig]) => sig === 0)).toBe(true);
    expect(alive(pid!)).toBe(true);
    expect(await readdir(f.root)).toEqual([]);
  });
  it("rejects an identified launch copied to a different lease", async () => {
    const f = await fixture(), { pid } = await killedOwner(f, "owned", "live");
    const other = await fixture();
    await makeStale(other);
    const record = JSON.parse(await readFile(await ownerFile(other.root), "utf8"));
    const launch = (await inspectOpenCodeRuntimeOwner(f.target)).record.launch;
    await writeFile(await ownerFile(other.root), JSON.stringify({ ...record, launch }));
    await expect(other.lifecycle.acquire()).rejects.toThrow("recovery_required");
    expect(alive(pid!)).toBe(true);
  });
  it.each(["live", "armed"] as const)("cannot recover a record whose %s launch was replaced with null", async mode => {
    const f = await fixture();
    await killedOwner(f, "owned", mode);
    const owner = await ownerFile(f.root);
    const record = JSON.parse(await readFile(owner, "utf8"));
    await writeFile(owner, JSON.stringify({ ...record, launch: null }));
    await expect(inspectOpenCodeRuntimeOwner(f.target)).rejects.toThrow("opencode_runtime_owner_recovery_required");
    await expect(f.lifecycle.acquire()).rejects.toThrow("opencode_runtime_owner_recovery_required");
  });
  it("resumes retirement after the claimant is killed before the directory move", async () => {
    const f = await fixture();
    await killedOwner(f, "owned", "releasing");
    const inspected = await inspectOpenCodeRuntimeOwner(f.target);
    const lock = path.dirname(await ownerFile(f.root));
    expect((await readdir(lock))[0]).toContain("released-" + inspected.record.token + ".");
    const signal = vi.spyOn(process, "kill");
    const replacement = await f.lifecycle.acquire();
    expect(signal.mock.calls.every(([, sig]) => sig === 0)).toBe(true);
    expect((await inspectOpenCodeRuntimeOwner(f.target)).record.token).not.toBe(inspected.record.token);
    await replacement.release();
    expect(await readdir(f.root)).toEqual([]);
  });

  it("allows a same-process retry after failing to move the release claim", async () => {
    const f = await fixture(), lease = await f.lifecycle.acquire(), inspected = await inspectOpenCodeRuntimeOwner(f.target);
    claim.move = async () => { claim.move = undefined; throw new Error("transient move failure"); };
    await expect(lease.release()).rejects.toThrow("release_unproved");
    expect(await inspectOpenCodeRuntimeOwner(f.target)).toEqual(inspected);
    expect(await readdir(path.dirname(await ownerFile(f.root)))).toEqual(["released-" + inspected.record.token]);
    await lease.release();
    expect(await readdir(f.root)).toEqual([]);
  });

  it.each(["unlink", "rmdir"] as const)("never retries %s on the replacement lease after directory retirement", async step => {
    const f = await fixture(), lease = await f.lifecycle.acquire();
    claim[step] = async () => { claim[step] = undefined; throw new Error("interrupted disposal"); };
    await expect(lease.release()).rejects.toThrow("release_unproved");
    const next = await f.lifecycle.acquire(), replacement = await inspectOpenCodeRuntimeOwner(f.target);
    await lease.release();
    expect(await inspectOpenCodeRuntimeOwner(f.target)).toEqual(replacement);
    await next.release();
    expect(await readdir(f.root)).toEqual([]);
  });

  it("never authorizes signalling from a release marker or accepts an unrelated token", async () => {
    const f = await fixture(), { pid } = await killedOwner(f, "owned", "live");
    const inspected = await inspectOpenCodeRuntimeOwner(f.target), filename = await ownerFile(f.root);
    const marker = path.join(path.dirname(filename), "released-" + inspected.record.token);
    await rename(filename, marker);
    const signal = vi.spyOn(process, "kill");
    await expect(recoverOpenCodeRuntimeOwner({ ...f.target, expectedInspectionFingerprint: inspected.fingerprint,
      terminateOwnedGroup: true })).rejects.toThrow("recovery_required");
    expect(signal.mock.calls.every(([, sig]) => sig === 0)).toBe(true);
    expect(alive(pid!)).toBe(true);
    await rename(marker, marker + "x");
    await expect(inspectOpenCodeRuntimeOwner(f.target)).rejects.toThrow("recovery_required");
  });

  it("never steals a live release claim between its last check and the directory move", async () => {
    const f = await fixture("external"), inspected = await makeStale(f);
    let pause!: () => void, proceed!: () => void;
    const paused = new Promise<void>(resolve => { pause = resolve; });
    const resume = new Promise<void>(resolve => { proceed = resolve; });
    claim.move = () => { claim.move = undefined; pause(); return resume; };
    const reclaim = recoverOpenCodeRuntimeOwner({ ...f.target, expectedInspectionFingerprint: inspected.fingerprint,
      terminateOwnedGroup: false });
    await paused;
    try {
      await expect(f.lifecycle.acquire()).rejects.toThrow("release_unproved");
      expect(await inspectOpenCodeRuntimeOwner(f.target)).toEqual(inspected);
    } finally { proceed(); await reclaim; }
    const next = await f.lifecycle.acquire(); await next.release();
    expect(await readdir(f.root)).toEqual([]);
  });

  it("never moves a replacement lease when another reclaimer wins after the last verification", async () => {
    const f = await fixture("external"), inspected = await makeStale(f);
    let pause!: () => void, proceed!: () => void;
    const paused = new Promise<void>(resolve => { pause = resolve; });
    const resume = new Promise<void>(resolve => { proceed = resolve; });
    claim.pause = () => { claim.pause = undefined; pause(); return resume; };
    const reclaim = recoverOpenCodeRuntimeOwner({ ...f.target, expectedInspectionFingerprint: inspected.fingerprint,
      terminateOwnedGroup: false });
    await paused;
    const replacement = await f.lifecycle.acquire(), snapshot = await inspectOpenCodeRuntimeOwner(f.target);
    proceed();
    await expect(reclaim).rejects.toThrow("release_unproved");
    expect(await inspectOpenCodeRuntimeOwner(f.target)).toEqual(snapshot);
    await replacement.release();
    expect(await readdir(f.root)).toEqual([]);
  });

  it("reclaims a killed owned host with no armed launch", async () => {
    const f = await fixture(); await killedOwner(f, "owned", "unused");
    const lease = await f.lifecycle.acquire(); await lease.release();
    expect(await readdir(f.root)).toEqual([]);
  });

  it("does not signal a live PID reused after the recorded external owner", async () => {
    const f = await fixture("external"); await makeStale(f);
    const filename = await ownerFile(f.root), record = JSON.parse(await readFile(filename, "utf8"));
    record.process.pid = process.pid; record.process.startTime = String(BigInt(record.process.startTime) - 1n);
    await writeFile(filename, openCodeFixtureOwnerBytes(record));
    const signal = vi.spyOn(process, "kill"); const lease = await f.lifecycle.acquire();
    expect(signal).not.toHaveBeenCalled(); expect(alive(process.pid)).toBe(true); await lease.release();
  });

  it.each(["boot", "namespace", "clock", "token", "inode"] as const)("preserves the inspected fence after %s changes", async kind => {
    const f = await fixture("external"), inspected = await makeStale(f), filename = await ownerFile(f.root);
    const record = JSON.parse(await readFile(filename, "utf8"));
    if (kind === "boot") { record.process.bootId = "different-boot"; record.lifetime.bootId = "different-boot"; }
    if (kind === "namespace") { record.process.pidNamespace = "pid:[123]"; record.lifetime.pidNamespace = "pid:[123]"; }
    if (kind === "clock") record.lifetime.boottimeOffset.seconds = "1";
    if (kind === "token") record.token = "11111111-1111-4111-8111-111111111111";
    if (kind === "inode") { await rename(filename, `${filename}.old`); await writeFile(filename, openCodeFixtureOwnerBytes(record), { mode: 0o600 }); await unlink(`${filename}.old`); }
    else await writeFile(filename, openCodeFixtureOwnerBytes(record));
    const latest = await inspectOpenCodeRuntimeOwner(f.target);
    await expect(recoverOpenCodeRuntimeOwner({ authorityKey: f.target.authorityKey, ownershipDirectory: f.root,
      expectedInspectionFingerprint: ["inode", "token"].includes(kind) ? inspected.fingerprint : latest.fingerprint,
      terminateOwnedGroup: true })).rejects.toThrow();
    expect(await readFile(filename, "utf8")).toBe(openCodeFixtureOwnerBytes(record));
  });

  it.each(["legacy", "partial", "oversized", "hardlink", "symlink", "remnant"] as const)("preserves %s owner evidence without recovery guesses", async kind => {
    const f = await fixture("external"); await makeStale(f); const filename = await ownerFile(f.root);
    if (kind === "legacy") await writeFile(filename, JSON.stringify({ version: 1, token: "old", pid: 2_000_000_000 }));
    if (kind === "partial") await writeFile(filename, '{"version":2');
    if (kind === "oversized") await writeFile(filename, "x".repeat(8_193));
    if (kind === "hardlink") await link(filename, path.join(f.root, "linked-owner"));
    if (kind === "symlink") { await rename(filename, path.join(f.root, "real-owner")); await symlink(path.join(f.root, "real-owner"), filename); }
    if (kind === "remnant") await writeFile(path.join(path.dirname(filename), "canary"), "keep");
    await expect(f.lifecycle.acquire()).rejects.toThrow("opencode_runtime_owner_recovery_required");
    expect((await readdir(f.root)).some(name => name.endsWith(".lock"))).toBe(true);
  });

  it("preserves a stale fence when process identity inspection is ambiguous", async () => {
    const f = await fixture("external"), inspected = await makeStale(f);
    vi.spyOn(sidecarProcessOwnership, "processMatches").mockRejectedValue(new Error("procfs unavailable"));
    await expect(recoverOpenCodeRuntimeOwner({ authorityKey: f.target.authorityKey, ownershipDirectory: f.root,
      expectedInspectionFingerprint: inspected.fingerprint, terminateOwnedGroup: true })).rejects.toThrow();
    expect((await inspectOpenCodeRuntimeOwner(f.target)).fingerprint).toBe(inspected.fingerprint);
  });
});
