import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  captureOwnedProcessGroup,
  captureOwnedPtyGroup,
  destroyOwnedProcessPipes,
  recoverOwnedProcessGroup,
  registerOwnedProcessGroup,
  stopUnverifiedProcess,
} from "../../src/server/runtime/owned-process-group.js";
import * as processes from "../../src/server/runtime/process-table.js";

const cleanup = { gracefulCloseMilliseconds: 30, terminateMilliseconds: 50, killMilliseconds: 1_000 };
const children = new Set<ChildProcess>();
function launch(script: string, detached = true) {
  const child = spawn(process.execPath, ["-e", script], { detached, stdio: ["pipe", "pipe", "pipe"] });
  children.add(child);
  return child;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const child of children) {
    destroyOwnedProcessPipes(child);
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, "exit");
      child.kill("SIGKILL");
      await exit;
    }
  }
  children.clear();
});

const stubborn = "process.on('SIGTERM',()=>{}); setTimeout(()=>{}, 15000); process.stdout.write('ready')";
describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")("owned Unix process groups", () => {
  it("keeps independent same-user launches separate and reaps a TERM-resistant leader", async () => {
    const one = launch(stubborn);
    const first = captureOwnedProcessGroup(one);
    const two = launch(stubborn);
    const second = captureOwnedProcessGroup(two);
    await Promise.all([once(one.stdout, "data"), once(two.stdout, "data")]);
    const signal = vi.spyOn(process, "kill");
    const firstClose = first.stop(cleanup);
    expect(first.stop(cleanup)).toBe(firstClose);
    await firstClose;
    expect(first.gone()).toBe(true);
    expect(one.signalCode).toBe("SIGKILL");
    expect(signal.mock.calls.filter(([, value]) => value !== 0)).toEqual([
      [-one.pid!, "SIGTERM"], [-one.pid!, "SIGKILL"],
    ]);
    expect(second.gone()).toBe(false);
    expect(two.signalCode).toBeNull();
    await second.stop(cleanup);
  });

  it("only inspects its own leader when a newer login denies identity reads", async () => {
    const child = launch(stubborn);
    const group = captureOwnedProcessGroup(child);
    const login = launch(stubborn);
    const loginGroup = captureOwnedProcessGroup(login);
    const read = processes.readProcessEntrySync;
    const inspect = vi.spyOn(processes, "readProcessEntrySync").mockImplementation(pid => {
      if (pid === login.pid) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return read(pid);
    });
    await group.stop(cleanup);
    expect(inspect.mock.calls.every(([pid]) => pid === child.pid)).toBe(true);
    inspect.mockRestore();
    expect(loginGroup.gone()).toBe(false);
    await loginGroup.stop(cleanup);
  });

  it("allows an orderly provider exit without escalating", async () => {
    const child = launch("process.stdin.resume(); process.stdout.write('ready')");
    const group = captureOwnedProcessGroup(child);
    await once(child.stdout, "data");
    child.stdin.end();
    const signal = vi.spyOn(process, "kill");
    await group.stop({ ...cleanup, gracefulCloseMilliseconds: 1_000 });
    expect(child.exitCode).toBe(0);
    expect(signal.mock.calls.filter(([, value]) => value !== 0)).toEqual([]);
  });

  it("continues cleanup when the session leader exits and an in-group member ignores TERM", async () => {
    const leader = launch(`
      const child = require("node:child_process").spawn(process.execPath,
        ["-e", "process.on('SIGTERM',()=>{}); setTimeout(()=>{}, 15000); process.stdout.write('ready')"]);
      child.stdout.once("data", () => process.exit(0));
    `);
    const group = captureOwnedProcessGroup(leader);
    await once(leader, "exit");
    expect(group.gone()).toBe(false);
    const signal = vi.spyOn(process, "kill");
    await group.stop(cleanup);
    expect(signal).toHaveBeenCalledWith(-leader.pid!, "SIGKILL");
    expect(group.gone()).toBe(true);
  });

  it("denies an inherited group and falls back only to the unreaped child handle", async () => {
    const child = launch(stubborn, false);
    const signal = vi.spyOn(process, "kill");
    expect(() => captureOwnedProcessGroup(child)).toThrow("environment_owned_process_ownership_unavailable");
    await stopUnverifiedProcess(child, 1_000);
    expect(child.signalCode).toBe("SIGKILL");
    expect(signal.mock.calls.filter(([, value]) => value !== 0)).toEqual([]);
  });

  it("waits for PTY session setup and retires permanently on later PID reuse", async () => {
    const pid = 42_000;
    const leader = { pid, parentPid: process.pid, processGroupId: pid, sessionId: pid, startTime: "20", exited: false };
    const read = vi.spyOn(processes, "readProcessEntrySync")
      .mockReturnValueOnce({ ...leader, processGroupId: process.pid, sessionId: process.pid })
      .mockReturnValue(leader);
    const signal = vi.spyOn(process, "kill").mockReturnValue(true);
    const group = await captureOwnedPtyGroup(pid);
    expect(group?.identity).toEqual({ pid, startTime: leader.startTime });
    read.mockReturnValueOnce({ ...leader, startTime: "21" });
    expect(group?.signal("SIGHUP")).toBe(false);
    await group!.stop(cleanup);
    expect(signal.mock.calls.filter(([, value]) => value !== 0)).toEqual([]);
  });

  it("refuses a replacement during PTY setup and an already reaped leader with unverified survivors", async () => {
    const pid = 42_000;
    const leader = { pid, parentPid: process.pid, processGroupId: pid, sessionId: pid, startTime: "20", exited: false };
    const read = vi.spyOn(processes, "readProcessEntrySync")
      .mockReturnValueOnce({ ...leader, parentPid: process.pid + 1 })
      .mockReturnValueOnce({ ...leader, processGroupId: process.pid })
      .mockReturnValueOnce({ ...leader, startTime: "21" })
      .mockReturnValue(undefined);
    let present = true;
    const signal = vi.spyOn(process, "kill").mockImplementation(target => {
      if (target === -pid && present) return true;
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    });
    await expect(captureOwnedPtyGroup(pid)).rejects.toThrow("environment_owned_process_ownership_unavailable");
    await expect(captureOwnedPtyGroup(pid)).rejects.toThrow("environment_owned_process_ownership_unavailable");
    expect(read).toHaveBeenCalledTimes(3);
    await expect(captureOwnedPtyGroup(pid)).rejects.toThrow("environment_owned_process_ownership_unavailable");
    present = false;
    await expect(captureOwnedPtyGroup(pid)).resolves.toBeUndefined();
    expect(signal.mock.calls.filter(([, value]) => value !== 0)).toEqual([]);
  });

  it("requires a matching parent and creation time for worker registration", async () => {
    const child = launch(stubborn);
    const direct = captureOwnedProcessGroup(child);
    expect(() => registerOwnedProcessGroup(direct.identity, process.pid + 1)).toThrow();
    expect(() => registerOwnedProcessGroup({ ...direct.identity, startTime: "1" }, process.pid)).toThrow();
    const registered = registerOwnedProcessGroup(direct.identity, process.pid);
    await direct.stop(cleanup);
    expect(registered.gone()).toBe(true);
    expect(registerOwnedProcessGroup(direct.identity, process.pid).gone()).toBe(true);
  });

  it.skipIf(process.platform !== "linux")("revalidates operator authority again at KILL and refuses a changed owner", async () => {
    const child = launch(stubborn);
    const direct = captureOwnedProcessGroup(child);
    await once(child.stdout, "data");
    const recovery = recoverOwnedProcessGroup(direct.identity);
    const beforeSignal = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("wrong_owner"));
    const signal = vi.spyOn(process, "kill");
    await expect(recovery.stop({ ...cleanup, beforeSignal })).rejects.toThrow("wrong_owner");
    expect(beforeSignal).toHaveBeenCalledTimes(2);
    expect(signal).toHaveBeenCalledWith(-child.pid!, "SIGTERM");
    expect(signal).not.toHaveBeenCalledWith(-child.pid!, "SIGKILL");
    expect(direct.gone()).toBe(false);
    await direct.stop(cleanup);
  });

  it.skipIf(process.platform !== "linux").each([0, 1, -1, 3.5, 0x8000_0000, Number.MAX_SAFE_INTEGER, Number.NaN])(
    "rejects unsafe group number %s before any signal or existence probe", pid => {
      const signal = vi.spyOn(process, "kill");
      expect(() => recoverOwnedProcessGroup({ pid, startTime: "1" })).toThrow();
      expect(signal).not.toHaveBeenCalled();
    },
  );

  it.skipIf(process.platform !== "linux")("retires permanently on positive PID reuse and never signals its replacement", async () => {
    const child = launch(stubborn);
    const group = captureOwnedProcessGroup(child);
    const recovery = recoverOwnedProcessGroup({ pid: child.pid!, startTime: "1" });
    const signal = vi.spyOn(process, "kill");
    expect(recovery.gone()).toBe(true);
    await recovery.stop(cleanup);
    expect(recovery.signal("SIGTERM")).toBe(false);
    expect(signal.mock.calls.filter(([, value]) => value !== 0)).toEqual([]);
    expect(group.gone()).toBe(false);
    await group.stop(cleanup);
  });

  it.skipIf(process.platform !== "linux")("rejects a leaderless group from an old record or after an observation gap", async () => {
    const identity = { pid: 42_000, startTime: "1234" };
    const signal = vi.spyOn(process, "kill").mockImplementation((pid) => {
      if (pid === -identity.pid) return true;
      throw Object.assign(new Error("missing"), { code: "ESRCH" });
    });
    const inspect = vi.spyOn(processes, "readProcessEntrySync").mockReturnValue(undefined);
    const recovered = recoverOwnedProcessGroup(identity);
    expect(recovered.gone()).toBe(false);
    expect(() => recovered.signal("SIGTERM")).toThrow("environment_owned_process_ownership_unavailable");
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    inspect.mockReturnValueOnce({ ...identity, parentPid: 12, processGroupId: identity.pid, sessionId: identity.pid, exited: false });
    // Once its leader disappears, even an identical coarse start marker on
    // a newly observed PID cannot reauthorize the previous handle.
    expect(recovered.gone()).toBe(true);
    const delayed = recoverOwnedProcessGroup(identity);
    inspect.mockReturnValueOnce({ ...identity, parentPid: 12, processGroupId: identity.pid, sessionId: identity.pid, exited: false });
    expect(delayed.gone()).toBe(false);
    clock.mockReturnValue(60_000);
    expect(() => delayed.signal("SIGKILL")).toThrow("environment_owned_process_ownership_unavailable");
    expect(signal.mock.calls.filter(([, value]) => value !== 0)).toEqual([]);
  });

  it.skipIf(process.platform !== "linux")("treats kernel permission failures as uncertainty", async () => {
    const recovered = recoverOwnedProcessGroup({ pid: 42_000, startTime: "12" });
    const signal = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("denied"), { code: "EPERM" });
    });
    await expect(recovered.stop(cleanup)).rejects.toThrow("environment_owned_process_ownership_unavailable");
    expect(signal.mock.calls.filter(([, value]) => value !== 0)).toEqual([]);
  });
});
