import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeOuterProcessSupervisor } from "../../src/server/backends/claude/worker/claude-outer-process-supervisor.js";
import { parseClaudeWorkerSupervisionMessage } from "../../src/server/backends/claude/worker/claude-worker-supervision-ipc.js";
import { readProcessEntrySync, type ProcessTableEntry } from "../../src/server/runtime/process-table.js";

vi.mock("../../src/server/runtime/process-table.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/server/runtime/process-table.js")>(),
  readProcessEntrySync: vi.fn(),
}));

const workerPid = 9123;
const token = "t".repeat(43);
function entry(pid: number, parentPid = workerPid, processGroupId = pid, startTime = "800"): ProcessTableEntry {
  return { pid, parentPid, processGroupId, sessionId: processGroupId, exited: false, startTime };
}

function identity(pid = 100, startTime = "800") {
  return { pid, startTime };
}

describe.runIf(process.platform === "linux" || process.platform === "darwin")("Claude outer process supervisor cleanup proof", () => {
  let current: ProcessTableEntry[];
  let supervisor: ClaudeOuterProcessSupervisor;

  beforeEach(() => {
    current = [entry(100)];
    vi.mocked(readProcessEntrySync).mockImplementation(pid => current.find(p => p.pid === pid));
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      expect(signal).toBe(0);
      if (current.some(p => pid < 0 ? p.processGroupId === -pid : p.pid === pid)) return true;
      throw Object.assign(new Error("absent"), { code: "ESRCH" });
    });
    supervisor = new ClaudeOuterProcessSupervisor({ workerPid, gracefulMilliseconds: 5, terminateMilliseconds: 5, killMilliseconds: 5 });
    supervisor.register(identity());
  });

  afterEach(async () => {
    current = [];
    vi.mocked(process.kill).mockImplementation(() => { throw Object.assign(new Error("absent"), { code: "ESRCH" }); });
    await supervisor.close().catch(() => undefined);
    vi.restoreAllMocks();
  });

  it("requires the exact worker parent and startup identity before admitting a second group", () => {
    current = [entry(100), entry(200, workerPid + 1), entry(300)];
    expect(() => supervisor.register(identity(200))).toThrow("registration_invalid");
    expect(() => supervisor.register(identity(300, "799"))).toThrow("registration_invalid");
    expect(supervisor.registeredProcessGroupCount).toBe(1);
  });

  it("rejects unknown, duplicate, stale and still-live releases independently", () => {
    current = [entry(100), entry(200)];
    supervisor.register(identity(200));
    expect(() => supervisor.unregister(identity(300))).toThrow("unregistration_invalid");
    expect(() => supervisor.register(identity(100))).toThrow("registration_invalid");
    current = [entry(200)];
    expect(() => supervisor.unregister(identity(100, "old"))).toThrow("unregistration_invalid");
    supervisor.unregister(identity());
    expect(() => supervisor.unregister(identity())).toThrow("unregistration_invalid");
    expect(() => supervisor.unregister(identity(200))).toThrow("unregistration_invalid");
    expect(supervisor.registeredProcessGroupCount).toBe(1);
  });

  it("requires absence for a leaderless group but ignores escaped tools", () => {
    current = [entry(101, 1, 100), entry(102, 1)];
    expect(() => supervisor.unregister(identity())).toThrow("unregistration_invalid");
    current = [entry(102, 1)];
    supervisor.unregister(identity());
    expect(supervisor.registeredProcessGroupCount).toBe(0);
  });

  it("does not attribute a recycled leader PID to the finished session", async () => {
    current = [entry(100, 1, 100, "801")];
    await supervisor.close();
    expect(supervisor.registeredProcessGroupCount).toBe(0);
    expect(vi.mocked(process.kill).mock.calls.every(([, signal]) => signal === 0)).toBe(true);
  });

  it("retains a group on denied inspection, even when other registrations clear", async () => {
    current = [entry(100), entry(200)];
    supervisor.register(identity(200));
    vi.mocked(process.kill).mockImplementation(pid => {
      throw Object.assign(new Error("unknown"), { code: pid === -100 ? "EPERM" : "ESRCH" });
    });
    expect(() => supervisor.unregister(identity())).toThrow();
    await expect(supervisor.close()).rejects.toThrow("claude_runtime_outer_child_cleanup_unproven");
    expect(supervisor.registeredProcessGroupCount).toBe(1);
  });

  it("refuses a malformed registration or acknowledgement from the wrong worker", () => {
    const registration = { type: "process_group_registered", token, group: identity() };
    expect(parseClaudeWorkerSupervisionMessage(registration, token)).toEqual(registration);
    for (const malformed of [
      { ...registration, group: { pid: 100 } },
      { ...registration, group: { pid: 1, startTime: "100" } },
      { ...registration, group: { pid: 2 ** 31, startTime: "100" } },
      { ...registration, group: { ...registration.group, extra: true } },
      { ...registration, type: "process_group_registered_ack", token: "x".repeat(43) },
    ]) {
      expect(() => parseClaudeWorkerSupervisionMessage(malformed, token)).toThrow("parent_ipc_message_invalid");
    }
  });
});
