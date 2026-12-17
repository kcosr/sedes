import { afterEach, expect, it, vi } from "vitest";
import { SidecarOperationError } from "../../src/internal/sidecar-protocol/operation-registry.js";
import { CodexRemoteRuntimeSupervisor } from "../../src/server/backends/codex/runtime/codex-remote-runtime-supervisor.js";
import { CodexServerRequestRouter } from "../../src/server/backends/codex/codex-server-request-router.js";
import type { CodexRuntimeConfiguration } from "../../src/server/backends/codex/runtime/codex-runtime-host-registry.js";
import { CodexRegisteredArchiveRelease, type CodexRuntimeReceiptSink } from "../../src/server/backends/codex/runtime/codex-runtime-receipt-store.js";

const scope = { tenantId: "tenant", principalId: "principal", executionEnvironmentId: "remote", backendInstanceId: "backend" };
const emptyReceipts: CodexRuntimeReceiptSink = {
  reserve: () => { throw new Error("unexpected receipt reservation"); },
  recordOutcome: () => "untracked",
  pending: () => [],
  reconcileRecordedApplicationState: () => 0,
  reconcileReleasedThread: () => true,
  compactRetiredRuntime: () => 0,
  releaseRejected: () => false,
};

const configuration = { connection: { ownership: "owned" } } as CodexRuntimeConfiguration;
const archiveProfile = { id: "cp", enabled: true, templateId: "target", kind: "codex_app_server", label: "Codex", configurationRevision: 1,
  tenantId: "tenant", ownerPrincipalId: "principal", backendInstanceId: "backend", executionEnvironmentId: "remote" } as const;

it("publishes reconciling and returns startup while the remote host is unreachable", async () => {
  const acquire = vi.fn((signal?: AbortSignal) => new Promise<never>((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
  }));
  const supervisor = new CodexRemoteRuntimeSupervisor({
    scope,
    provider: { acquireExisting: async () => { throw new Error("unused_existing_carrier_admission"); }, acquire }, configuration: configuration,
    serverRequests: new CodexServerRequestRouter(),
    receipts: emptyReceipts,
  });
  await supervisor.start();
  expect(acquire).toHaveBeenCalledOnce();
  expect(supervisor.client.lifecycleSnapshot()).toEqual({ state: "reconciling", generation: 0 });
  await supervisor.close();
  expect(supervisor.client.lifecycleSnapshot()).toEqual({ state: "closed", generation: 0 });
});

import { CodexSidecarRuntimeConnection } from "../../src/server/backends/codex/runtime/codex-sidecar-runtime.js";
import { CodexRuntimeClient } from "../../src/server/backends/codex/runtime/codex-runtime-client.js";
import { CODEX_RUNTIME_PROTOCOL_VERSION } from "../../src/server/backends/codex/runtime/codex-runtime-protocol.js";
import type { SidecarRuntimeChannel } from "../../src/server/sidecar/runtime-channel.js";

it.each(["offline", "missing", "ready", "released", "binding changed", "policy denied", "target grant denied", "target grant changed", "carrier lost after lookup", "carrier lost after release"] as const)(
  "checks a cold target using existing-only host evidence: %s", async condition => {
    const acquire = vi.fn();
    const release = vi.fn();
    const reconcile = vi.fn(() => condition !== "binding changed");
    const acquireExisting = vi.fn(async () => {
      if (condition === "offline") throw new Error("outbound_connector_offline");
      if (condition === "policy denied") throw new Error("backend_policy_denied");
      return { channel: { assertReady: () => {
        if (condition === "carrier lost after release") throw new Error("outbound_disconnected");
      } } as unknown as SidecarRuntimeChannel, controllerEpoch: 1, serviceIncarnation: "service",
        closed: new Promise(() => {}), release };
    });
    const lookup = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "lookup").mockResolvedValue(condition === "missing" ? undefined : "retained");
    const inspect = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "prepareThreadArchive").mockImplementation(async () => {
      if (condition === "carrier lost after lookup") throw new Error("outbound_disconnected");
      if (condition === "target grant denied") throw new SidecarOperationError("backend_policy_denied");
      if (condition === "target grant changed") throw new SidecarOperationError("backend_inspection_authority_changed");
      return ["released", "binding changed", "carrier lost after release"].includes(condition) ? "released" : "busy";
    });
    const ensure = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "ensure"), wake = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "wake");
    const supervisor = new CodexRemoteRuntimeSupervisor({
      scope,
      provider: { acquire, acquireExisting }, configuration: { ...configuration, connections: [archiveProfile] },
      serverRequests: new CodexServerRequestRouter(), receipts: { ...emptyReceipts, reconcileReleasedThread: reconcile },
    });
    const markObserved = vi.fn(), signal = AbortSignal.timeout(1000);
    try {
      const result = supervisor.client.inspectExistingArchive!({ applicationThreadId: "app", connectionProfileId: "cp",
        threadId: "native", workspace: "/workspace", signal, markObserved });
      if (["carrier lost after lookup", "policy denied", "target grant denied", "target grant changed"].includes(condition)) await expect(result).rejects.toThrow();
      else if (condition === "released") await expect(result).resolves.toMatchObject({ outcome: "released",
        releaseEvidence: { runtimeId: "retained", scope, target: { applicationThreadId: "app", nativeThreadId: "native", connectionProfileId: "cp" } } });
      else await expect(result).resolves.toEqual({ outcome: condition === "ready" ? "busy" : ["binding changed", "carrier lost after release"].includes(condition) ? "inconclusive" : "offline" });
      expect(markObserved).toHaveBeenCalledTimes(["ready", "carrier lost after lookup", "target grant changed"].includes(condition) ? 1 : 0);
      expect(lookup).toHaveBeenCalledTimes(condition === "offline" || condition === "policy denied" ? 0 : 1);
      if (condition === "ready") expect(inspect).toHaveBeenCalledWith(expect.objectContaining({ runtimeId: "retained" }),
        { applicationThreadId: "app", threadId: "native", targetId: "target", workspace: "/workspace" }, signal);
      if (condition === "released" || condition === "binding changed") {
        expect(reconcile).toHaveBeenCalledWith(scope, { applicationThreadId: "app", nativeThreadId: "native", connectionProfileId: "cp" }, "retained");
      } else expect(reconcile).not.toHaveBeenCalled();
      expect(acquire).not.toHaveBeenCalled();
      expect(ensure).not.toHaveBeenCalled();
      expect(wake).not.toHaveBeenCalled();
    } finally { await supervisor.close(); }
  },
);

it.each(["carrier offline", "reconfigured before probe", "reconfigured during probe", "busy", "released", "offline", "inconclusive"] as const)(
  "checks the operator-owned native endpoint when no external host is registered: %s", async condition => {
    const reconcile = vi.fn(() => true);
    const acquire = vi.fn(), ensure = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "ensure");
    const acquireExisting = vi.fn(async () => {
      if (condition === "carrier offline") throw new Error("outbound_connector_offline");
      return { channel: { assertReady: vi.fn() } as unknown as SidecarRuntimeChannel, controllerEpoch: 1, serviceIncarnation: "service",
        closed: new Promise<void>(() => {}), release: vi.fn() };
    });
    vi.spyOn(CodexSidecarRuntimeConnection.prototype, "lookup").mockResolvedValue(undefined);
    let replaced = condition === "reconfigured before probe";
    const inspect = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "inspectUnregisteredExternalArchive")
      .mockImplementation(async () => {
        if (condition === "reconfigured during probe") { replaced = true; return "released"; }
        if (condition === "carrier offline" || condition === "reconfigured before probe") throw new Error("unexpected_native_probe");
        return condition;
      });
    const external = { ...configuration, connection: { ownership: "external", channel: { type: "unix_websocket", socketPath: "/configured/codex.sock" } },
      connections: [{ id: "cp", enabled: true, templateId: "target", kind: "codex_app_server", label: "Codex", configurationRevision: 1,
        tenantId: "tenant", ownerPrincipalId: "principal", backendInstanceId: "backend", executionEnvironmentId: "remote" }] } satisfies CodexRuntimeConfiguration;
    const supervisor = new CodexRemoteRuntimeSupervisor({
      scope,
      provider: { acquire, acquireExisting }, configuration: external,
      readCurrentLaunchConfiguration: () => replaced ? { ...external, connection: { ownership: "external",
        channel: { type: "unix_websocket", socketPath: "/replaced/codex.sock" } } } : external,
      serverRequests: new CodexServerRequestRouter(), receipts: { ...emptyReceipts, reconcileReleasedThread: reconcile },
    });
    const signal = AbortSignal.timeout(1000), markObserved = vi.fn();
    try {
      await expect(supervisor.client.inspectExistingArchive!({ applicationThreadId: "app", connectionProfileId: "cp",
        threadId: "native", workspace: "/workspace", signal, markObserved }))
        .resolves.toEqual({ outcome: ["carrier offline", "reconfigured before probe", "reconfigured during probe"].includes(condition) ? "inconclusive" : condition });
      if (condition !== "carrier offline" && condition !== "reconfigured before probe") expect(inspect).toHaveBeenCalledWith(external, "cp", "native", "/workspace", signal);
      else expect(inspect).not.toHaveBeenCalled();
      if (condition === "released") {
        expect(reconcile).toHaveBeenCalledWith(scope, { applicationThreadId: "app", nativeThreadId: "native", connectionProfileId: "cp" }, undefined);
      } else expect(reconcile).not.toHaveBeenCalled();
      expect(markObserved).toHaveBeenCalledTimes(condition === "busy" || condition === "inconclusive" ? 1 : 0);
      expect(acquire).not.toHaveBeenCalled();
      expect(ensure).not.toHaveBeenCalled();
    } finally { await supervisor.close(); }
  },
);

it.each(["registered", "unregistered"] as const)("propagates cancellation when the %s inspection returns released", async registration => {
  const controller = new AbortController();
  const reason = new Error("archive cancelled");
  const release = vi.fn(), markObserved = vi.fn(), reconcileReleasedThread = vi.fn(() => true);
  const connection = CodexSidecarRuntimeConnection.prototype;
  vi.spyOn(connection, "lookup").mockResolvedValue(registration === "registered" ? "runtime" : undefined);
  vi.spyOn(connection, registration === "registered" ? "prepareThreadArchive" : "inspectUnregisteredExternalArchive")
    .mockImplementation(async () => { controller.abort(reason); return "released" as const; });
  const close = vi.spyOn(connection, "close");
  const supervisor = new CodexRemoteRuntimeSupervisor({
    scope, provider: { acquire: vi.fn(), acquireExisting: async () => ({
      channel: { assertReady: vi.fn() } as unknown as SidecarRuntimeChannel, serviceIncarnation: "service", controllerEpoch: 1,
      closed: new Promise<void>(() => {}), release,
    }) },
    configuration: { ...configuration, connection: { ownership: "external", channel: { type: "unix_websocket", socketPath: "/configured/codex.sock" } },
      connections: [archiveProfile] },
    serverRequests: new CodexServerRequestRouter(), receipts: { ...emptyReceipts, reconcileReleasedThread },
  });
  try {
    await expect(supervisor.client.inspectExistingArchive!({ applicationThreadId: "app", connectionProfileId: "cp",
      threadId: "native", workspace: "/workspace", signal: controller.signal, markObserved })).rejects.toBe(reason);
    expect(reconcileReleasedThread).not.toHaveBeenCalled();
    expect(markObserved).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  } finally { await supervisor.close(); }
});

it.each(["registered", "unregistered"] as const)("rejects a stale %s release after the supervisor attaches to a different runtime", async registration => {
  const channel = { supportsOperation: () => false, assertReady: vi.fn() } as unknown as SidecarRuntimeChannel;
  const acquire = async () => ({ channel, serviceIncarnation: "service", controllerEpoch: 1,
    closed: new Promise<void>(() => {}), release: vi.fn() });
  vi.spyOn(CodexSidecarRuntimeConnection.prototype, "lookup")
    .mockResolvedValueOnce(registration === "registered" ? "old" : undefined).mockResolvedValue("new");
  vi.spyOn(CodexSidecarRuntimeConnection.prototype, "attach").mockResolvedValue({ protocolVersion: CODEX_RUNTIME_PROTOCOL_VERSION,
    runtimeId: "new", lifecycle: { state: "ready", generation: 1 }, runtimeAssessment: null, outcomes: [], pendingRequests: [] });
  vi.spyOn(CodexSidecarRuntimeConnection.prototype, "detach").mockResolvedValue();
  const reconcileReleasedThread = vi.fn(() => true);
  const supervisor = new CodexRemoteRuntimeSupervisor({
    scope, provider: { acquire, acquireExisting: acquire },
    configuration: { ...configuration, connection: { ownership: "external", channel: { type: "unix_websocket", socketPath: "/configured/codex.sock" } },
      connections: [archiveProfile] },
    serverRequests: new CodexServerRequestRouter(), receipts: { ...emptyReceipts, reconcileReleasedThread },
  });
  const releaseAfterReplacement = async () => {
    expect((await supervisor.attachment()).runtimeId).toBe("new");
    return "released" as const;
  };
  vi.spyOn(CodexSidecarRuntimeConnection.prototype, "prepareThreadArchive").mockImplementation(releaseAfterReplacement);
  vi.spyOn(CodexSidecarRuntimeConnection.prototype, "inspectUnregisteredExternalArchive").mockImplementation(releaseAfterReplacement);
  try {
    await expect(supervisor.client.inspectExistingArchive!({ applicationThreadId: "app", connectionProfileId: "cp",
      threadId: "native", workspace: "/workspace", signal: AbortSignal.timeout(1000), markObserved: vi.fn() }))
      .resolves.toEqual({ outcome: "inconclusive" });
    expect(reconcileReleasedThread).not.toHaveBeenCalled();
  } finally { await supervisor.close(); }
});

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it("uses newly installed scoped profiles for the original registered archive owner", async () => {
  let profiles: CodexRuntimeConfiguration["connections"] = [archiveProfile];
  const current = { ...configuration, get connections() { return profiles; } };
  const lookup = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "lookup").mockResolvedValue("runtime").mockResolvedValueOnce(undefined);
  const ensure = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "ensure").mockResolvedValue("runtime");
  vi.spyOn(CodexSidecarRuntimeConnection.prototype, "attach").mockResolvedValue({ protocolVersion: CODEX_RUNTIME_PROTOCOL_VERSION,
    runtimeId: "runtime", lifecycle: { state: "ready", generation: 1 }, runtimeAssessment: null, outcomes: [], pendingRequests: [] });
  vi.spyOn(CodexSidecarRuntimeConnection.prototype, "detach").mockResolvedValue();
  const inspect = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "prepareThreadArchive").mockResolvedValue("released");
  const acquire = vi.fn(async () => ({ channel: { supportsOperation: () => false, assertReady: vi.fn() } as unknown as SidecarRuntimeChannel,
    serviceIncarnation: "service", controllerEpoch: 1, closed: new Promise<void>(() => {}), release: vi.fn() }));
  const supervisor = new CodexRemoteRuntimeSupervisor({
    scope,
    provider: { acquire, acquireExisting: acquire }, configuration: current,
    readCurrentLaunchConfiguration: () => ({ ...current, connections: [...profiles] }), serverRequests: new CodexServerRequestRouter(),
    receipts: emptyReceipts,
  });
  try {
    await supervisor.attachment();
    const newProfile = { ...archiveProfile, id: "added", templateId: "new-template" };
    profiles = [archiveProfile, newProfile];
    const signal = AbortSignal.timeout(5_000), markObserved = vi.fn();
    const check = () => supervisor.client.inspectExistingArchive!({ applicationThreadId: "app", connectionProfileId: "added",
      threadId: "native", workspace: "/workspace", signal, markObserved });
    const result = await check();
    if (result.outcome !== "released") throw new Error("expected_registered_release");
    const evidence = result.releaseEvidence;
    if (!(evidence instanceof CodexRegisteredArchiveRelease)) throw new Error("missing_release_evidence");
    expect(evidence.isCurrent()).toBe(true);
    expect(lookup.mock.calls.at(-1)?.[0].connections).toEqual([archiveProfile]);
    expect(inspect).toHaveBeenCalledWith(expect.objectContaining({ runtimeId: "runtime" }),
      { applicationThreadId: "app", targetId: "new-template", threadId: "native", workspace: "/workspace" }, signal);
    profiles = [archiveProfile, { ...newProfile, executionEnvironmentId: "other" }];
    expect(evidence.isCurrent()).toBe(false);
    await expect(check()).resolves.toEqual({ outcome: "inconclusive" });
    expect(inspect).toHaveBeenCalledOnce();
    profiles = [newProfile];
    inspect.mockImplementationOnce(async () => { profiles = []; return "released"; });
    await expect(check()).resolves.toEqual({ outcome: "inconclusive" });
    expect(markObserved).toHaveBeenCalledOnce();
    expect(ensure).toHaveBeenCalledOnce();
  } finally { await supervisor.close(); }
});

it("settles a scheduled archive wait after one failed reconnect and clears the next one on close", async () => {
  vi.useFakeTimers();
  const acquire = vi.fn(async () => { throw new Error("offline"); });
  const supervisor = new CodexRemoteRuntimeSupervisor({
    scope,
    provider: { acquire, acquireExisting: acquire }, configuration, serverRequests: new CodexServerRequestRouter(),
    receipts: emptyReceipts,
  });
  try {
    await supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    const pending = () => supervisor.client.pendingInitialization?.({ includeScheduledReconnect: true });
    const first = pending();
    expect(first).toBeInstanceOf(Promise);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(first).resolves.toBeUndefined();
    expect(acquire).toHaveBeenCalledTimes(2);
    const next = pending();
    expect(next).toBeInstanceOf(Promise);
    expect(next).not.toBe(first);
    await supervisor.close();
    await expect(next).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    expect(acquire).toHaveBeenCalledTimes(2);
  } finally { await supervisor.close(); vi.useRealTimers(); }
});

it("lets an archive join the scheduled reconnect without advancing it and publishes normal readiness on completion", async () => {
  vi.useFakeTimers();
  let finishAttach!: () => void;
  const delayedAttach = new Promise<void>(resolve => { finishAttach = resolve; });
  vi.spyOn(CodexSidecarRuntimeConnection.prototype, "lookup").mockResolvedValue("runtime");
  const attach = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "attach").mockImplementation(async () => {
    await delayedAttach;
    return { protocolVersion: CODEX_RUNTIME_PROTOCOL_VERSION, runtimeId: "runtime",
      lifecycle: { state: "ready", generation: 1 }, runtimeAssessment: null, outcomes: [], pendingRequests: [] };
  });
  vi.spyOn(CodexSidecarRuntimeConnection.prototype, "detach").mockResolvedValue();
  const acquire = vi.fn(async () => ({ channel: { supportsOperation: () => false } as unknown as SidecarRuntimeChannel,
    serviceIncarnation: "service", controllerEpoch: 1, closed: new Promise<void>(() => {}), release: vi.fn() }))
    .mockRejectedValueOnce(new Error("sidecar_unavailable"));
  const supervisor = new CodexRemoteRuntimeSupervisor({
    scope,
    provider: { acquire, acquireExisting: vi.fn() }, configuration: configuration,
    serverRequests: new CodexServerRequestRouter(),
    receipts: emptyReceipts,
  });
  const { client } = supervisor;
  const observedAtReady = vi.fn();
  const unsubscribe = client.subscribeLifecycle(snapshot => {
    if (snapshot.state === "ready") observedAtReady(client.pendingInitialization?.());
  });
  try {
    await supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(client.lifecycleSnapshot()).toEqual({ state: "reconciling", generation: 0 });
    expect(client.pendingInitialization?.()).toBeUndefined();
    const scheduled = client.pendingInitialization?.({ includeScheduledReconnect: true });
    expect(scheduled).toBeInstanceOf(Promise);
    const completed = vi.fn();
    const observedRetry = scheduled?.then(completed);
    await vi.advanceTimersByTimeAsync(999);
    expect(client.pendingInitialization?.()).toBeUndefined();
    expect(acquire).toHaveBeenCalledOnce();
    expect(attach).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(attach).toHaveBeenCalledOnce();
    expect(client.lifecycleSnapshot()).toEqual({ state: "unavailable", generation: 0 });
    const initialization = client.pendingInitialization?.();
    expect(initialization).toBeInstanceOf(Promise);
    expect(client.pendingInitialization?.()).toBe(initialization);
    const settled = vi.fn(() => client.lifecycleSnapshot());
    const settledSnapshot = initialization?.then(settled);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).not.toHaveBeenCalled();
    expect(completed).not.toHaveBeenCalled();
    finishAttach();
    await expect(settledSnapshot).resolves.toEqual({ state: "ready", generation: 1 });
    await observedRetry;
    expect(completed).toHaveBeenCalledOnce();
    expect(observedAtReady).toHaveBeenCalledExactlyOnceWith(initialization);
    expect(client.lifecycleSnapshot()).toEqual({ state: "ready", generation: 1 });
    expect(client.pendingInitialization?.()).toBeUndefined();
    expect(acquire).toHaveBeenCalledTimes(2);
  } finally { finishAttach(); unsubscribe(); await supervisor.close(); vi.useRealTimers(); }
});

it("replaces the detached main presentation after a rejected Stop and reattaches without replaying work", async () => {
  vi.spyOn(CodexSidecarRuntimeConnection.prototype, "lookup").mockResolvedValueOnce(undefined).mockResolvedValue("runtime");
  const ensure = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "ensure").mockResolvedValue("runtime");
  vi.spyOn(CodexSidecarRuntimeConnection.prototype, "attach").mockResolvedValue({
    protocolVersion: CODEX_RUNTIME_PROTOCOL_VERSION, runtimeId: "runtime",
    lifecycle: { state: "ready", generation: 1 }, runtimeAssessment: null, outcomes: [], pendingRequests: [{
      generation: 1, sequence: 1, id: "approval", method: "item/commandExecution/requestApproval",
      params: { kind: "command", threadId: "thread-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1, environmentId: null, availableDecisions: ["decline"] },
    }],
  });
  const stop = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "stop").mockRejectedValue(new Error("confirmation_stale"));
  const detach = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "detach").mockResolvedValue();
  const submit = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "submit");
  const retire = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "retire");
  const respond = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "respond");
  const release = vi.fn();
  const acquire = vi.fn(async () => ({ channel: { supportsOperation: () => false } as unknown as SidecarRuntimeChannel,
    serviceIncarnation: "service", controllerEpoch: 1, closed: new Promise<void>(() => undefined), release }));
  const serverRequests = new CodexServerRequestRouter();
  const supervisor = new CodexRemoteRuntimeSupervisor({
    scope,
    provider: { acquireExisting: async () => { throw new Error("unused_existing_carrier_admission"); }, acquire }, configuration: configuration, serverRequests,
    receipts: emptyReceipts,
  });
  await supervisor.attachment();
  let finishApproval!: (value: unknown) => void;
  const handle = vi.fn(() => new Promise(resolve => { finishApproval = resolve; }));
  const owner = serverRequests.claimThread({ generation: 1, nativeThreadId: "thread-1", owner: { owns: () => true, handle } });
  await vi.waitFor(() => expect(handle).toHaveBeenCalledOnce());
  await expect(supervisor.administration.stop({ expectedRevision: "old", force: true })).rejects.toThrow("confirmation_stale");
  await supervisor.close();
  finishApproval({ decision: "decline" });
  owner.release("actor_cleanup_after_failed_stop");
  await new Promise(resolve => setImmediate(resolve));
  expect(stop).toHaveBeenCalledOnce();
  expect(detach).toHaveBeenCalledOnce();
  expect(submit).not.toHaveBeenCalled();
  expect(retire).not.toHaveBeenCalled();
  expect(respond).not.toHaveBeenCalled();
  expect(acquire).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
  expect(supervisor.client.lifecycleSnapshot()).toEqual({ state: "closed", generation: 1 });

  // Explicit Connect constructs a fresh module after the failed Stop retires
  // its closed local owner. The retained native runtime remains authoritative.
  const replacement = new CodexRemoteRuntimeSupervisor({ ...supervisor.input, serverRequests: new CodexServerRequestRouter() });
  try {
    expect((await replacement.attachment()).runtimeId).toBe("runtime");
    expect(ensure).toHaveBeenCalledOnce();
    expect(replacement.client.lifecycleSnapshot()).toEqual({ state: "ready", generation: 1 });
    expect(submit).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalled();
    expect(retire).not.toHaveBeenCalled();
    stop.mockResolvedValueOnce();
    await replacement.administration.stop({ expectedRevision: "current", force: true });
    expect(stop).toHaveBeenCalledTimes(2);
    expect(replacement.client.lifecycleSnapshot()).toEqual({ state: "closed", generation: 1 });
    expect(submit).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalled();
  } finally { await replacement.close(); }
});

it("logs the first rejected lease cause before discard and preserves the retry schedule", async () => {
  vi.stubEnv("SEDES_DEBUG_DELIVERY", "1");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(CodexSidecarRuntimeConnection.prototype, "lookup").mockResolvedValueOnce(undefined).mockResolvedValue("runtime");
  vi.spyOn(CodexSidecarRuntimeConnection.prototype, "ensure").mockResolvedValue("runtime");
  vi.spyOn(CodexSidecarRuntimeConnection.prototype, "attach").mockResolvedValue({
    protocolVersion: CODEX_RUNTIME_PROTOCOL_VERSION, runtimeId: "runtime",
    lifecycle: { state: "ready", generation: 1 }, runtimeAssessment: null, outcomes: [], pendingRequests: [],
  });
  vi.spyOn(CodexSidecarRuntimeConnection.prototype, "detach").mockResolvedValue();
  let rejectLease!: (error: Error) => void;
  const closed = new Promise<never>((_, reject) => { rejectLease = reject; });
  const release = vi.fn();
  const acquire = vi.fn(async () => ({ channel: { supportsOperation: () => true } as unknown as SidecarRuntimeChannel,
    controllerEpoch: 9, serviceIncarnation: "private-service-incarnation", closed, release }));
  const supervisor = new CodexRemoteRuntimeSupervisor({
    scope: { tenantId: "private-tenant", principalId: "private-principal", executionEnvironmentId: "remote", backendInstanceId: "backend" },
    provider: { acquireExisting: async () => { throw new Error("unused_existing_carrier_admission"); }, acquire }, configuration: configuration, serverRequests: new CodexServerRequestRouter(),
    receipts: emptyReceipts,
  });
  try {
    await supervisor.attachment();
    const cause = new Error("sidecar_protocol_invalid", { cause: new Error("private-frame-content") });
    rejectLease(cause);
    await new Promise(resolve => setImmediate(resolve));
    const records = log.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith("[delivery-attachment] "))
      .map(line => JSON.parse(line.slice("[delivery-attachment] ".length)));
    const lost = records.findIndex(record => record.event === "attachment_lost");
    expect(records[lost]).toMatchObject({ reason: "lease_rejected", backendInstanceId: "backend", executionEnvironmentId: "remote",
      generation: 1, attachmentAttempt: 1, controllerEpoch: 9, errors: [{ name: "Error", code: "sidecar_protocol_invalid" }, { name: "Error" }] });
    expect(records[lost + 1]).toMatchObject({ event: "attachment_discard", reason: "lease_rejected" });
    expect(records[lost]).not.toHaveProperty("carrierGeneration");
    expect(JSON.stringify(records)).not.toContain("private");
    expect(release).toHaveBeenCalledOnce();
    expect(acquire).toHaveBeenCalledOnce();
    expect(supervisor.client.lifecycleSnapshot().state).toBe("reconciling");
  } finally { await supervisor.close(); }
});

it.each(["stop", "restart"] as const)("reconciles a confirmed %s before retiring its receipts", async action => {
  let incarnation = 0;
  const lookup = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "lookup").mockResolvedValue(undefined);
  vi.spyOn(CodexSidecarRuntimeConnection.prototype, "ensure").mockImplementation(async () => `runtime-${++incarnation}`);
  vi.spyOn(CodexSidecarRuntimeConnection.prototype, "attach").mockImplementation(async authority => ({
    protocolVersion: CODEX_RUNTIME_PROTOCOL_VERSION, runtimeId: authority.runtimeId,
    lifecycle: { state: "ready", generation: 1 }, runtimeAssessment: null, outcomes: [], pendingRequests: [],
  }));
  const stop = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "stop").mockResolvedValue();
  vi.spyOn(CodexSidecarRuntimeConnection.prototype, "detach").mockRejectedValue(new Error("runtime_retired"));
  const close = vi.spyOn(CodexRuntimeClient.prototype, "close");
  const release = vi.fn();
  let tuiSupported = false;
  const channel = { supportsOperation: () => tuiSupported, assertReady: vi.fn() } as unknown as SidecarRuntimeChannel;
  const acquire = vi.fn(async () => ({ channel, serviceIncarnation: "service", controllerEpoch: 1, closed: new Promise(() => {}), release }));
  let releaseProbe!: (result: "released") => void;
  const probe = new Promise<"released">(resolve => { releaseProbe = resolve; });
  const inspect = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "prepareThreadArchive").mockReturnValue(probe);
  const compactRetiredRuntime = vi.fn(() => { releaseProbe("released"); return 0; });
  const reconcileReleasedThread = vi.fn(() => true);
  const reconcileRecordedApplicationState = vi.fn(() => 0);
  const pending = vi.fn(() => []);
  const supervisor = new CodexRemoteRuntimeSupervisor({
    scope,
    provider: { acquireExisting: async () => ({ channel, controllerEpoch: 1, serviceIncarnation: "service", closed: new Promise<void>(() => {}), release: vi.fn() }), acquire },
    configuration: { ...configuration, connections: [archiveProfile] },
    serverRequests: new CodexServerRequestRouter(),
    receipts: { ...emptyReceipts, reconcileRecordedApplicationState, reconcileReleasedThread, pending, compactRetiredRuntime },
  });
  try {
    expect((await supervisor.attachment()).runtimeId).toBe("runtime-1");
    expect(supervisor.managedTuiAvailable()).toBe(false);
    tuiSupported = true;
    expect(supervisor.managedTuiAvailable()).toBe(true);
    const control = supervisor.administration[action]!;
    reconcileRecordedApplicationState.mockClear();
    pending.mockClear();
    stop.mockRejectedValueOnce(new Error("revision_conflict"));
    await expect(control({ expectedRevision: "stale", force: false })).rejects.toThrow("revision_conflict");
    expect(reconcileRecordedApplicationState).not.toHaveBeenCalled();
    expect(compactRetiredRuntime).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    lookup.mockResolvedValueOnce("runtime-1");
    const archive = supervisor.client.inspectExistingArchive!({ applicationThreadId: "app", connectionProfileId: "cp",
      threadId: "native", workspace: "/workspace", signal: AbortSignal.timeout(5000), markObserved: vi.fn() });
    await vi.waitFor(() => expect(inspect).toHaveBeenCalledOnce());
    // Retirement releases the outstanding probe before the supervisor tears down its attachment.
    await control({ expectedRevision: "confirmed", force: false });
    await expect(archive).resolves.toEqual({ outcome: "inconclusive" });
    expect(reconcileReleasedThread).not.toHaveBeenCalled();
    expect(reconcileRecordedApplicationState.mock.calls[0]).toEqual([expect.objectContaining({ scope, runtimeId: "runtime-1" })]);
    expect(reconcileRecordedApplicationState.mock.invocationCallOrder[0]).toBeGreaterThan(stop.mock.invocationCallOrder.at(-1)!);
    expect(pending.mock.invocationCallOrder[0]).toBeGreaterThan(reconcileRecordedApplicationState.mock.invocationCallOrder[0]!);
    expect(compactRetiredRuntime.mock.invocationCallOrder[0]).toBeGreaterThan(pending.mock.invocationCallOrder[0]!);
    expect(close).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    if (action === "restart") {
      expect(acquire).toHaveBeenCalledTimes(2);
      expect((await supervisor.attachment()).runtimeId).toBe("runtime-2");
      expect(supervisor.client.lifecycleSnapshot()).toEqual({ state: "ready", generation: 2 });
    } else {
      expect(acquire).toHaveBeenCalledOnce();
      expect(supervisor.client.lifecycleSnapshot()).toEqual({ state: "closed", generation: 1 });
    }
    expect(compactRetiredRuntime).toHaveBeenCalledWith(expect.objectContaining({ runtimeId: "runtime-1" }), expect.objectContaining({
      disposition: "confirmed_retired", runtimeId: "runtime-1", retirementOperationId: expect.any(String), retiredAt: expect.any(Number),
    }));
  } finally { await supervisor.close(); }
});

it.each(["retained", "missing", "replaced_service"] as const)("recovers only the exact retained Codex runtime under a pending revision: %s", async disposition => {
  vi.useFakeTimers();
  const ensure = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "ensure").mockResolvedValue("runtime");
  const lookup = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "lookup").mockResolvedValueOnce(undefined).mockResolvedValue(disposition === "missing" ? undefined : "runtime");
  vi.spyOn(CodexSidecarRuntimeConnection.prototype, "attach").mockImplementation(async authority => ({
    protocolVersion: CODEX_RUNTIME_PROTOCOL_VERSION, runtimeId: authority.runtimeId,
    lifecycle: { state: "ready", generation: 1 }, runtimeAssessment: null, outcomes: [], pendingRequests: [],
  }));
  vi.spyOn(CodexSidecarRuntimeConnection.prototype, "detach").mockResolvedValue();
  let lose!: () => void;
  const lost = new Promise<void>(resolve => { lose = resolve; });
  let stale = false;
  const release = vi.fn();
  const acquire = vi.fn(async (_signal?: AbortSignal, options?: { existingOnly?: boolean }) => {
    if (stale && !options?.existingOnly) throw new Error("sidecar_unavailable", { cause: new Error("sidecar_revision_changed") });
    return { channel: { supportsOperation: () => true } as unknown as SidecarRuntimeChannel,
      controllerEpoch: stale ? 2 : 1, serviceIncarnation: stale && disposition === "replaced_service" ? "replacement" : "service",
      closed: stale ? new Promise(() => {}) : lost, release };
  });
  const supervisor = new CodexRemoteRuntimeSupervisor({
    scope,
    provider: { acquireExisting: async () => { throw new Error("unused_existing_carrier_admission"); }, acquire }, configuration: configuration, serverRequests: new CodexServerRequestRouter(),
    receipts: emptyReceipts,
  });
  try {
    await supervisor.attachment();
    stale = true; lose();
    await vi.advanceTimersByTimeAsync(1001);
    expect(acquire).toHaveBeenCalledWith(expect.any(AbortSignal), { existingOnly: true });
    expect(ensure).toHaveBeenCalledOnce();
    expect(lookup).toHaveBeenCalledTimes(2);
    if (disposition === "retained") {
      expect((await supervisor.attachment()).runtimeId).toBe("runtime");
      expect(supervisor.client.currentReadyGeneration()).toMatchObject({ recoveryOnly: true });
    } else {
      expect(supervisor.client.lifecycleSnapshot()).toMatchObject({ state: "unavailable", unavailableReason: "runtime_configuration_unavailable" });
      const calls = acquire.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(acquire).toHaveBeenCalledTimes(calls);
    }
  } finally { await supervisor.close(); vi.useRealTimers(); }
});

it.each(["replaced", "carrier"] as const)("after a %s reconnect, stops retrying a runtime retired with its service but reattaches to a surviving one", async disposition => {
  vi.useFakeTimers();
  // The successor service's registry starts empty; the same service still holds the runtime.
  const lookup = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "lookup").mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(disposition === "replaced" ? undefined : "runtime");
  const ensure = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "ensure").mockResolvedValue("runtime");
  const attach = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "attach").mockResolvedValue({
    protocolVersion: CODEX_RUNTIME_PROTOCOL_VERSION, runtimeId: "runtime",
    lifecycle: { state: "ready", generation: 1 }, runtimeAssessment: null, outcomes: [], pendingRequests: [] });
  vi.spyOn(CodexSidecarRuntimeConnection.prototype, "detach").mockResolvedValue();
  let closeCarrier!: () => void;
  const lease = (serviceIncarnation: string, closed = new Promise<void>(() => {})) => ({
    channel: { supportsOperation: () => false } as unknown as SidecarRuntimeChannel,
    serviceIncarnation, controllerEpoch: 1, closed, release: vi.fn() });
  const acquire = vi.fn()
    .mockResolvedValueOnce(lease("first-service", new Promise<void>(resolve => { closeCarrier = resolve; })))
    .mockResolvedValue(lease(disposition === "replaced" ? "successor-service" : "first-service"));
  const pending = [{ operationId: "send", method: "turn/start" as const, requestFingerprint: "f", state: "reserved" as const, outcome: null,
    correlation: { kind: "start" as const, applicationOperationId: "send", applicationThreadId: "uncertain-thread" } }];
  const receipts = { reserve: () => { throw new Error("unused"); }, recordOutcome: () => "untracked" as const,
    pending: vi.fn(() => pending), reconcileRecordedApplicationState: vi.fn(() => 0), reconcileReleasedThread: () => true, compactRetiredRuntime: vi.fn(() => 0), releaseRejected: () => false };
  const supervisor = new CodexRemoteRuntimeSupervisor({
    scope,
    provider: { acquire, acquireExisting: vi.fn() }, configuration: configuration,
    serverRequests: new CodexServerRequestRouter(), receipts });
  try {
    await supervisor.attachment();
    expect(supervisor.client.lifecycleSnapshot()).toEqual({ state: "ready", generation: 1 });
    expect(ensure).toHaveBeenCalledOnce();
    closeCarrier();
    await vi.advanceTimersByTimeAsync(1_000);
    if (disposition === "replaced") {
      expect(supervisor.client.lifecycleSnapshot()).toEqual({ state: "unavailable", generation: 1, unavailableReason: "provider_service_replaced" });
      expect(receipts.reconcileRecordedApplicationState).toHaveBeenCalledWith(expect.objectContaining({ runtimeId: "runtime" }));
      expect(supervisor.client.replacedServiceReceiptsPending("uncertain-thread")).toBe(true);
      expect(supervisor.client.replacedServiceReceiptsPending("settled-thread")).toBe(false);
      // The retained identity never ensures a runtime on the successor, and stops retrying.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(acquire).toHaveBeenCalledTimes(2);
      expect(ensure).toHaveBeenCalledOnce();
      expect(receipts.compactRetiredRuntime).not.toHaveBeenCalled();
      await expect(supervisor.attachment()).rejects.toThrow("codex_runtime_service_replaced");
    } else {
      expect(supervisor.client.lifecycleSnapshot()).toMatchObject({ state: "ready" });
      expect(attach).toHaveBeenCalledTimes(2);
      expect(ensure).toHaveBeenCalledOnce();
      expect(supervisor.client.replacedServiceReceiptsPending("uncertain-thread")).toBe(false);
    }
    expect(lookup).toHaveBeenCalledTimes(2);
  } finally { await supervisor.close(); vi.useRealTimers(); }
});
