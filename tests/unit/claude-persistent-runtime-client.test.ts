import { createSidecarFramedCarrier } from "../helpers/persistent-sidecar-framed-fixture.js";
import { afterEach, expect, it, vi } from "vitest";
import { ClaudeInteractionBridge } from "../../src/server/backends/claude/claude-interaction-bridge.js";
import { projectClaudeHistory } from "../../src/server/backends/claude/claude-history-projector.js";
import { ClaudePersistentRuntimeClient } from "../../src/server/backends/claude/runtime/claude-remote-runtime-client.js";
import type { ClaudePersistentCommand, ClaudePersistentEvent } from "../../src/server/backends/claude/runtime/claude-persistent-runtime-wire.js";
import type { SidecarRuntimeChannel } from "../../src/server/sidecar/runtime-channel.js";
import type { ClaudeRuntimeSessionOptions } from "../../src/server/backends/claude/claude-runtime-client.js";

const connectionState = vi.hoisted(() => ({ nextOpen: undefined as unknown, instances: [] as { ensureInputs: unknown[]; execute: ReturnType<typeof vi.fn>; listener?: (event: ClaudePersistentEvent) => void }[] }));
vi.mock("../../src/server/backends/claude/runtime/claude-sidecar-runtime.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/server/backends/claude/runtime/claude-sidecar-runtime.js")>(),
  ClaudeSidecarRuntimeConnection: class {
    readonly execute = vi.fn(async (command: ClaudePersistentCommand): Promise<unknown> => command.action === "open" ? connectionState.nextOpen ?? opened([], connectionState.instances.length > 1) : {});
    listener?: (event: ClaudePersistentEvent) => void;
    constructor() { connectionState.instances.push(this); }
    readonly ensureInputs: unknown[] = [];
    async ensure(configuration: unknown) { this.ensureInputs.push(configuration); return "runtime"; }
    async lookup(_configuration: unknown, _epoch: number): Promise<string | undefined> { return connectionState.instances.length === 1 ? undefined : "runtime"; }
    onEvent(_runtimeId: string, listener: (event: ClaudePersistentEvent) => void) { this.listener = listener; return () => { this.listener = undefined; }; }
    close() {}
  },
}));
const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const PROBE_ID = "22222222-2222-4222-8222-222222222222";
function opened(events: ClaudePersistentEvent[] = [], reattached = false) {
  return { throughSequence: Math.max(0, ...events.map(event => event.sequence)), failureCode: null, pendingBackgroundTaskIds: [], backgroundActivity: { state: "known", agents: 0, commands: 0, other: 0 }, reattached, queryId: SESSION_ID, startupProbeUuid: PROBE_ID, initialization: { cliRelease: "2.1.287", models: [], commands: [], skillNames: [], terminalCommandNames: [], account: {}, actualPermissionMode: "default" }, events };
}
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
function setup(input: { nativeDefault?: boolean; supportsRuntime?: boolean; runtimeMajor?: number } = {}) {
  const carriers: { lost: ReturnType<typeof deferred<void>>; release: ReturnType<typeof vi.fn> }[] = [];
  const acquire = vi.fn(async (_signal?: AbortSignal, _options?: { existingOnly?: boolean }) => {
    const lost = deferred<void>(); const release = vi.fn(); carriers.push({ lost, release });
    return { channel: { assertReady: vi.fn(), supportsOperation: (operation: { majorVersion: number }) => input.supportsRuntime !== false && operation.majorVersion === (input.runtimeMajor ?? 9) } as unknown as SidecarRuntimeChannel, controllerEpoch: carriers.length, serviceIncarnation: "service", closed: lost.promise, release };
  });
  const client = new ClaudePersistentRuntimeClient({ scope: { tenantId: "tenant", principalId: "principal", executionEnvironmentId: "remote", backendInstanceId: "claude" }, sidecarRuntime: { acquireExisting: async () => { throw new Error("unused_existing_carrier_admission"); }, acquire }, executablePath: "/bin/claude", ...(input.nativeDefault ? {} : { configDirectory: "/config" }), initializationTimeoutMs: 1000 });
  const options: ClaudeRuntimeSessionOptions = { executablePath: "/bin/claude", initializationTimeoutMs: 1000, sessionId: SESSION_ID, cwd: "/work", launch: "new", environment: {}, onMessage: vi.fn() };
  return { client, acquire, carriers, options };
}
afterEach(() => { connectionState.instances.length = 0; connectionState.nextOpen = undefined; vi.useRealTimers(); vi.unstubAllEnvs(); });

it.each([false, true])("gates content-free command diagnostics and preserves the original error (enabled=%s)", async enabled => {
  vi.stubEnv("SEDES_DEBUG_DELIVERY", enabled ? "1" : "");
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  const { client } = setup();
  const error = new Error("private provider content", { cause: new Error("sidecar_request_timeout") });
  try {
    await client.attachment();
    connectionState.instances[0]!.execute.mockRejectedValueOnce(error);
    await expect(client.getSessionInfo(SESSION_ID, { dir: "/private/workspace" }, {})).rejects.toBe(error);
    if (enabled) {
      expect(output).toHaveBeenCalledOnce();
      const record = String(output.mock.calls[0]![0]);
      expect(record).toContain('"event":"claude_runtime_command_failed"');
      expect(record).toContain('"method":"info"');
      expect(record).toContain('"stage":"execute"');
      expect(record).toContain("sidecar_request_timeout");
      for (const secret of [SESSION_ID, "/private/workspace", "private provider content"]) expect(record).not.toContain(secret);
    } else expect(output).not.toHaveBeenCalled();
  } finally { await client.close(); output.mockRestore(); }
});

it("acquires lazily, reattaches the same native session after carrier loss, and detaches on main close", async () => {
  vi.useFakeTimers();
  const { client, acquire, carriers, options } = setup();
  const session = client.createSession(options);
  expect(acquire).not.toHaveBeenCalled();
  await session.start();
  const first = connectionState.instances[0]!;
  expect(first.execute).toHaveBeenCalledWith(expect.objectContaining({ action: "open", request: expect.objectContaining({ queryId: SESSION_ID, sessionId: SESSION_ID }) }));
  carriers[0]!.lost.resolve();
  await vi.advanceTimersByTimeAsync(1001);
  expect(acquire).toHaveBeenCalledTimes(2);
  expect(session.closed).toBe(false);
  expect(connectionState.instances[1]!.execute).toHaveBeenCalledWith(expect.objectContaining({ action: "open", controllerEpoch: 2, request: expect.objectContaining({ sessionId: SESSION_ID }) }));
  await client.close();
  expect(connectionState.instances[1]!.execute).toHaveBeenCalledWith(expect.objectContaining({ action: "detach" }));
  expect(carriers.every(carrier => carrier.release.mock.calls.length === 1)).toBe(true);
});

it("acknowledges replay only after asynchronous message application and suppresses duplicate live delivery", async () => {
  const { client, options } = setup();
  const applied = deferred<void>();
  const onMessage = vi.fn(async () => applied.promise);
  await client.createSession({ ...options, onMessage }).start();
  const connection = connectionState.instances[0]!;
  const event: ClaudePersistentEvent = { sessionId: SESSION_ID, sequence: 1, payload: { kind: "message", message: { type: "assistant", uuid: PROBE_ID, session_id: SESSION_ID, message: { content: [] } } } };
  connection.listener!(event); connection.listener!(event);
  await Promise.resolve();
  expect(onMessage).toHaveBeenCalledOnce();
  expect(connection.execute.mock.calls.some(([command]) => command.action === "acknowledge")).toBe(false);
  applied.resolve();
  await vi.waitFor(() => expect(connection.execute).toHaveBeenCalledWith(expect.objectContaining({ action: "acknowledge", request: { sessionId: SESSION_ID, startupProbeUuid: PROBE_ID, sequence: 1 } })));
  connection.listener!(event);
  expect(onMessage).toHaveBeenCalledOnce();
  await client.close();
});

it("retains a message when its handle closes during asynchronous application", async () => {
  const { client, options } = setup();
  const applying = deferred<void>();
  const onMessage = vi.fn(() => applying.promise);
  const session = client.createSession({ ...options, onMessage });
  await session.start();
  const connection = connectionState.instances[0]!;
  connection.listener!({ sequence: 1, sessionId: SESSION_ID, payload: {kind:"message",message:{type:"system",subtype:"status"}} });
  await vi.waitFor(() => expect(onMessage).toHaveBeenCalledOnce());
  await session.close({ reason: "evicted" });
  applying.resolve();
  await session.flushMessages!();
  expect(connection.execute.mock.calls.some(([command]) => command.action === "acknowledge")).toBe(false);
  await client.close();
});

it("waits for the compaction event cut and ordered application when the terminal response arrives first", async () => {
  const { client, options } = setup();
  const applied = deferred<void>(); const onMessage = vi.fn(async () => applied.promise);
  const session = client.createSession({ ...options, onMessage }); await session.start();
  const connection = connectionState.instances[0]!;
  connection.execute.mockImplementation(async command => command.action === "compact"
    ? { response: { outcome: "compacted" }, throughSequence: 1 } : {});
  const input = { operationId: "33333333-3333-4333-8333-333333333333", instructions: "Keep the task." };
  let complete = false;
  const result = session.compact(input); expect(session.compact(input)).toBe(result);
  void result.then(() => { complete = true; });
  await vi.waitFor(() => expect(connection.execute).toHaveBeenCalledWith(expect.objectContaining({ action: "compact",
    request: { queryId: SESSION_ID, startupProbeUuid: PROBE_ID, ...input } })));
  expect(complete).toBe(false);
  connection.listener!({ sessionId: SESSION_ID, sequence: 1, payload: { kind: "message", message: {
    type: "system", subtype: "compact_boundary", uuid: PROBE_ID, session_id: SESSION_ID,
    compact_metadata: { trigger: "manual", pre_tokens: 20_000 },
  } } });
  await vi.waitFor(() => expect(onMessage).toHaveBeenCalledOnce());
  expect(complete).toBe(false);
  applied.resolve(); expect(await result).toEqual({ outcome: "compacted" });
  expect(complete).toBe(true);
  expect(connection.execute.mock.calls.filter(([command]) => command.action === "compact")).toHaveLength(1);
  await client.close();
});

it("re-reads a retained terminal result after exact reconciliation without blindly retrying a lost command", async () => {
  const { client, options } = setup(); const onFailure = vi.fn();
  const session = client.createSession({ ...options, onFailure }); await session.start();
  const connection = connectionState.instances[0]!;
  const input = { operationId: "33333333-3333-4333-8333-333333333333" };
  const lost = new Error("sidecar_request_timeout");
  connection.execute.mockRejectedValueOnce(lost);
  await expect(session.compact(input)).rejects.toBe(lost);
  await expect(session.compact(input)).rejects.toBe(lost);
  expect(connection.execute.mock.calls.filter(([command]) => command.action === "compact")).toHaveLength(1);
  connection.execute.mockImplementation(async command => command.action === "compact_disposition"
    ? { outcome: "accepted", pending: false, throughSequence: 0 }
    : command.action === "compact" ? { response: { outcome: "noop", message: "Not enough history." }, throughSequence: 0 } : {});
  expect(await session.reconcileCompact(input)).toEqual({ outcome: "accepted", pending: false });
  expect(await session.compact(input)).toEqual({ outcome: "noop", message: "Not enough history." });
  await expect(session.compact({ ...input, instructions: "Different request" })).rejects.toMatchObject({ backendCode: "claude_compact_operation_conflict", crossedSubmissionBoundary: false });
  expect(onFailure).not.toHaveBeenCalled(); expect(session.closed).toBe(false);
  await client.close();
});

it("replaces a stale crossed failure with a non-crossed tombstone after exact not-applied proof", async () => {
  const { client, options } = setup(); const session = client.createSession(options); await session.start();
  const connection = connectionState.instances[0]!;
  const input = { operationId: "33333333-3333-4333-8333-333333333333" };
  connection.execute.mockRejectedValueOnce(new Error("sidecar_request_timeout"));
  await expect(session.compact(input)).rejects.toThrow("sidecar_request_timeout");
  connection.execute.mockImplementation(async command => command.action === "compact_disposition"
    ? { outcome: "not_applied", pending: false, throughSequence: 0 } : {});
  expect(await session.reconcileCompact(input)).toEqual({ outcome: "not_applied", pending: false });
  await expect(session.compact(input)).rejects.toMatchObject({ crossedSubmissionBoundary: false, backendCode: "claude_compact_not_applied" });
  expect(connection.execute.mock.calls.filter(([command]) => command.action === "compact")).toHaveLength(1);
  expect(session.closed).toBe(false); await client.close();
});

it.each(["not_ready", "attachment", "attach", "schema"] as const)("retains known non-dispatch when compact preparation fails at %s", async stage => {
  vi.useFakeTimers();
  const { client, options, acquire, carriers } = setup(); const onFailure = vi.fn();
  const session = client.createSession({ ...options, onFailure });
  const input = { operationId: "33333333-3333-4333-8333-333333333333",
    ...(stage === "schema" ? { instructions: "\0" } : {}) };
  if (stage !== "not_ready") await session.start();
  if (stage === "attachment" || stage === "attach") {
    carriers[0]!.lost.resolve(); await Promise.resolve();
    if (stage === "attachment") acquire.mockRejectedValueOnce(new Error("test_carrier_unavailable"));
    else {
      await client.attachment();
      connectionState.instances.at(-1)!.execute.mockRejectedValueOnce(new Error("test_open_failed"));
    }
  }
  await expect(session.compact(input)).rejects.toMatchObject({ backendCode: "claude_compact_not_admitted", crossedSubmissionBoundary: false });
  expect(await session.reconcileCompact(input)).toEqual({ outcome: "not_applied", pending: false });
  await expect(session.compact(input)).rejects.toMatchObject({ crossedSubmissionBoundary: false });
  expect(connectionState.instances.flatMap(connection => connection.execute.mock.calls).filter(([command]) => command.action === "compact")).toHaveLength(0);
  expect(onFailure).not.toHaveBeenCalled();
  if (stage === "not_ready") expect(acquire).not.toHaveBeenCalled();
  await client.close();
});

it("keeps accepted proof after a retained-result read fails before execution", async () => {
  vi.useFakeTimers();
  const { client, options, acquire, carriers } = setup(); const session = client.createSession(options); await session.start();
  const input = { operationId: "33333333-3333-4333-8333-333333333333" };
  const first = connectionState.instances[0]!;
  first.execute.mockRejectedValueOnce(new Error("sidecar_request_timeout"));
  await expect(session.compact(input)).rejects.toThrow("sidecar_request_timeout");
  first.execute.mockImplementation(async command => command.action === "compact_disposition"
    ? { outcome: "accepted", pending: false, throughSequence: 0 } : {});
  expect(await session.reconcileCompact(input)).toEqual({ outcome: "accepted", pending: false });
  carriers[0]!.lost.resolve(); await Promise.resolve();
  acquire.mockRejectedValueOnce(new Error("test_carrier_unavailable"));
  await expect(session.compact(input)).rejects.toMatchObject({ crossedSubmissionBoundary: false });
  expect(await session.reconcileCompact(input)).toEqual({ outcome: "accepted", pending: false });
  await client.attachment();
  const second = connectionState.instances.at(-1)!;
  second.execute.mockImplementation(async command => command.action === "open" ? opened([], true)
    : command.action === "compact" ? { response: { outcome: "noop" }, throughSequence: 0 } : {});
  expect(await session.compact(input)).toEqual({ outcome: "noop" });
  expect(first.execute.mock.calls.filter(([command]) => command.action === "compact")).toHaveLength(1);
  expect(second.execute.mock.calls.filter(([command]) => command.action === "compact")).toHaveLength(1);
  await client.close();
});

it("covers already reclaimed sequences in a replacement attachment before replaying a no-op receipt", async () => {
  connectionState.nextOpen = { ...opened([], true), throughSequence: 9 };
  const { client, options } = setup(); const session = client.createSession(options); await session.start();
  const connection = connectionState.instances[0]!;
  connection.execute.mockImplementation(async command => command.action === "compact"
    ? { response: { outcome: "noop" }, throughSequence: 9 } : {});
  expect(await session.compact({ operationId: "33333333-3333-4333-8333-333333333333" })).toEqual({ outcome: "noop" });
  expect(options.onMessage).not.toHaveBeenCalled(); await client.close();
});

it.each(["session", "operation"])("rejects a terminal compaction receipt carrying another %s identity", async changed => {
  const { client, options } = setup(); const session = client.createSession(options); await session.start();
  const input = { operationId: "33333333-3333-4333-8333-333333333333" };
  const another = "44444444-4444-4444-8444-444444444444";
  const operationId = changed === "operation" ? another : input.operationId;
  connectionState.instances[0]!.execute.mockImplementation(async command => command.action === "compact" ? {
    response: { outcome: "noop", nativeResult: { type: "result", subtype: "success", is_error: false,
      uuid: PROBE_ID, session_id: changed === "session" ? another : SESSION_ID,
      user_message_uuid: operationId, user_message_uuids: [operationId], num_turns: 0,
      total_cost_usd: 0, modelUsage: {},
      usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    } }, throughSequence: 0,
  } : {});
  await expect(session.compact(input)).rejects.toMatchObject({ backendCode: "claude_compact_result_identity_mismatch", crossedSubmissionBoundary: true });
  expect(options.onMessage).not.toHaveBeenCalled(); await client.close();
});

it("marks reconnect catch-up as recovered while preserving later live delivery behind asynchronous replay", async () => {
  vi.useFakeTimers();
  const { client, options, carriers } = setup();
  const applied = deferred<void>();
  const onMessage = vi.fn<ClaudeRuntimeSessionOptions["onMessage"]>(async (_message, evidence) => {
    if (evidence?.completionProvenance === "recovered") await applied.promise;
  });
  const session = client.createSession({ ...options, onMessage });
  await session.start();
  const message = (sequence: number): ClaudePersistentEvent => ({ sessionId: SESSION_ID, sequence,
    payload: { kind: "message", message: { type: "result", uuid: PROBE_ID, session_id: SESSION_ID, result: `Result ${sequence}` } } });
  const retained = message(1);
  const early = message(2);
  const live = message(3);
  connectionState.nextOpen = opened([retained], true);
  const execute = client.execute.bind(client);
  vi.spyOn(client, "execute").mockImplementation(async (...args) => {
    const response = await execute(...args);
    if (args[0].action === "open") connectionState.instances.at(-1)!.listener!(early);
    return response;
  });
  carriers[0]!.lost.resolve();
  await vi.advanceTimersByTimeAsync(1001);
  connectionState.instances[1]!.listener!(live);
  expect(onMessage).toHaveBeenCalledExactlyOnceWith(retained.payload.kind === "message" && retained.payload.message,
    { completionProvenance: "recovered" });
  applied.resolve();
  await session.flushMessages!();
  expect(onMessage.mock.calls).toEqual([
    [retained.payload.kind === "message" && retained.payload.message, { completionProvenance: "recovered" }],
    [early.payload.kind === "message" && early.payload.message, { completionProvenance: "recovered" }],
    [live.payload.kind === "message" && live.payload.message],
  ]);
  await client.close();
});

it("marks an event queued on a lost carrier as recovered when it is first applied after reconnect", async () => {
  vi.useFakeTimers();
  const { client, options, carriers } = setup();
  const applied = deferred<void>();
  const onMessage = vi.fn<ClaudeRuntimeSessionOptions["onMessage"]>().mockImplementationOnce(() => applied.promise);
  const session = client.createSession({ ...options, onMessage });
  await session.start();
  const event = (sequence: number): ClaudePersistentEvent => ({ sessionId: SESSION_ID, sequence,
    payload: { kind: "message", message: { type: "result", uuid: PROBE_ID, session_id: SESSION_ID, result: `Result ${sequence}` } } });
  const first = event(1);
  const queued = event(2);
  connectionState.instances[0]!.listener!(first);
  connectionState.instances[0]!.listener!(queued);
  await Promise.resolve();
  expect(onMessage).toHaveBeenCalledOnce();
  connectionState.nextOpen = opened([queued], true);
  carriers[0]!.lost.resolve();
  await vi.advanceTimersByTimeAsync(1001);
  applied.resolve();
  await session.flushMessages!();
  expect(onMessage.mock.calls).toEqual([
    [first.payload.kind === "message" && first.payload.message],
    [queued.payload.kind === "message" && queued.payload.message, { completionProvenance: "recovered" }],
  ]);
  await client.close();
});

it.each(["sidecar_intentionally_disconnected", "sidecar_automatic_connection_disabled", "sidecar_runtime_closed"])("ends local sessions and permission waiters when the sidecar owner reports %s", async code => {
  vi.useFakeTimers();
  const { client, acquire, carriers, options } = setup();
  const bridge = new ClaudeInteractionBridge({ emit: vi.fn() });
  const onFailure = vi.fn();
  const session = client.createSession({ ...options, canUseTool: bridge.canUseTool, onFailure });
  await session.start();
  connectionState.instances[0]!.listener!({ sessionId: SESSION_ID, sequence: 1, payload: { kind: "permission", request: {
    queryId: SESSION_ID, toolName: "Read", input: {}, options: { requestId: "stopped", toolUseID: "tool-stopped" },
  } } });
  expect(bridge.pendingCount()).toBe(1);
  const error = new Error("sidecar_unavailable", { cause: new Error(code) });
  acquire.mockRejectedValue(error);
  carriers[0]!.lost.resolve();
  await vi.advanceTimersByTimeAsync(1001);
  expect(session.closed).toBe(true);
  expect(bridge.pendingCount()).toBe(0);
  expect(onFailure).toHaveBeenCalledExactlyOnceWith(error);
  expect(acquire).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(5000);
  expect(acquire).toHaveBeenCalledTimes(2);
  await client.close();
});

it("keeps a local session alive and retries a transient SSH acquisition failure", async () => {
  vi.useFakeTimers();
  const { client, acquire, carriers, options } = setup();
  const onFailure = vi.fn();
  const session = client.createSession({ ...options, onFailure });
  await session.start();
  acquire.mockRejectedValueOnce(new Error("sidecar_unavailable", { cause: new Error("connection_reset") }));
  carriers[0]!.lost.resolve();
  await vi.advanceTimersByTimeAsync(1001);
  expect(session.closed).toBe(false);
  expect(onFailure).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1001);
  expect(acquire).toHaveBeenCalledTimes(3);
  expect(connectionState.instances[1]!.execute).toHaveBeenCalledWith(expect.objectContaining({ action: "open" }));
  expect(session.closed).toBe(false);
  await client.close();
});

it("keeps the session and permission pending when recovery acquires an already closed framed channel", async () => {
  const closedCarrier = await createSidecarFramedCarrier();
  try { await closedCarrier.start(); } finally { await closedCarrier.close(); }
  vi.useFakeTimers();
  const { client, acquire, carriers, options } = setup();
  try {
    const bridge = new ClaudeInteractionBridge({ emit: vi.fn() });
    const onFailure = vi.fn();
    const session = client.createSession({ ...options, canUseTool: bridge.canUseTool, onFailure });
    await session.start();
    const permission: ClaudePersistentEvent = { sessionId: SESSION_ID, sequence: 1, payload: { kind: "permission", request: {
      queryId: SESSION_ID, toolName: "Read", input: {}, options: { requestId: "retained", toolUseID: "retained-tool" },
    } } };
    connectionState.instances[0]!.listener!(permission);
    expect(bridge.pendingCount()).toBe(1);
    const release = vi.fn();
    acquire.mockResolvedValueOnce({ channel: closedCarrier.mainChannel, controllerEpoch: 2,
      serviceIncarnation: "service", closed: Promise.resolve(), release });
    carriers[0]!.lost.resolve();
    await vi.advanceTimersByTimeAsync(1001);
    expect(release).toHaveBeenCalledOnce();
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(connectionState.instances).toHaveLength(1);
    expect(session.closed).toBe(false);
    expect(bridge.pendingCount()).toBe(1);
    expect(onFailure).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1001);
    expect(acquire).toHaveBeenCalledTimes(3);
    const recovered = connectionState.instances[1]!;
    expect(recovered.execute).toHaveBeenCalledWith(expect.objectContaining({ action: "open", runtimeId: "runtime",
      replay: "unacknowledged", request: expect.objectContaining({ sessionId: SESSION_ID }) }));
    recovered.listener!(permission);
    expect(session.closed).toBe(false);
    expect(bridge.pendingCount()).toBe(1);
    expect(onFailure).not.toHaveBeenCalled();
    expect(recovered.execute.mock.calls.some(([command]) => command.action === "respond_permission")).toBe(false);
  } finally { await client.close(); }
});

it("can receive late tool ownership while a remote permission is waiting, then deliver a single delegated answer", async () => {
  const { client, options } = setup();
  const bridge = new ClaudeInteractionBridge({ emit: vi.fn() });
  const user = { type: "user", session_id: SESSION_ID, uuid: PROBE_ID, parent_tool_use_id: null, parent_agent_id: null,
    message: { role: "user", content: "Review" } };
  const backendTurnId = projectClaudeHistory([user]).snapshot.orderedBackendTurnIds[0]!;
  const session = client.createSession({
    ...options, canUseTool: bridge.canUseTool,
    onPermissionResponseDelivered: identity => bridge.permissionResponseDelivered(identity),
    onPermissionResponseDeliveryFailed: identity => bridge.permissionResponseDeliveryFailed(identity),
    onMessage: message => { bridge.observeToolOwners(projectClaudeHistory([user, message]).toolOwnersByNativeId); },
  });
  try {
    await session.start();
    const connection = connectionState.instances[0]!;
    const input = { command: "npm test" };
    const identity = { requestId: "permission", toolUseID: "tool" };
    connection.listener!({ sessionId: SESSION_ID, sequence: 1, payload: { kind: "permission", request: {
      queryId: SESSION_ID, toolName: "Bash", input, options: identity,
    } } });
    expect(bridge.pendingInteractions()[0]?.delegation).toBeUndefined();
    connection.listener!({ sessionId: SESSION_ID, sequence: 2, payload: { kind: "message", message: {
      type: "assistant", uuid: "33333333-3333-4333-8333-333333333333", session_id: SESSION_ID,
      parent_tool_use_id: null, parent_agent_id: null, message: { role: "assistant", usage: {},
        content: [{ type: "tool_use", id: "tool", name: "Bash", input }] },
    } } });
    await session.flushMessages!();
    const opened = bridge.pendingInteractions()[0]!;
    expect(opened.delegation).toMatchObject({ kind: "command", command: input.command, backendTurnId });
    const delivery = bridge.respond({
      applicationOperationId: "decision", interactionId: opened.backendInteractionId,
      kind: "decision", delegated: true, selectedActionId: "allow_once",
    });
    await vi.waitFor(() => expect(connection.execute).toHaveBeenCalledWith(expect.objectContaining({
      action: "respond_permission", request: { sessionId: SESSION_ID, ...identity, response: { behavior: "allow", toolUseID: "tool" } },
    })));
    expect(bridge.pendingCount()).toBe(1);
    connection.listener!({ sessionId: SESSION_ID, sequence: 3, payload: { kind: "permission_delivered", ...identity } });
    await delivery;
    expect(bridge.pendingCount()).toBe(0);
  } finally { await client.close(); }
});

it("keeps permission waits across carrier loss and commits delivery only after the retained provider acknowledgement", async () => {
  vi.useFakeTimers();
  const { client, acquire, carriers, options } = setup();
  const decision = deferred<{ behavior: "allow"; updatedInput: Record<string, unknown>; toolUseID: string }>();
  const canUseTool = vi.fn(async () => decision.promise);
  const deliveredGate = deferred<void>(); const onPermissionResponseDelivered = vi.fn(async () => deliveredGate.promise);
  const onFailure = vi.fn();
  const session = client.createSession({ ...options, canUseTool, onPermissionResponseDelivered, onFailure });
  await session.start();
  const permission: ClaudePersistentEvent = { sessionId: SESSION_ID, sequence: 1, payload: { kind: "permission", request: { queryId: SESSION_ID, toolName: "Read", input: {}, options: { requestId: "permission-1", toolUseID: "tool-1" } } } };
  connectionState.instances[0]!.listener!(permission);
  expect(canUseTool).toHaveBeenCalledOnce();
  acquire.mockRejectedValueOnce(new Error("sidecar_unavailable", { cause: new Error("sidecar_transport_unavailable") }));
  carriers[0]!.lost.resolve(); await vi.advanceTimersByTimeAsync(1001);
  expect(session.closed).toBe(false);
  expect(onFailure).not.toHaveBeenCalled();
  expect(connectionState.instances).toHaveLength(1);
  expect(canUseTool).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1001);
  const second = connectionState.instances[1]!;
  expect(second.execute).toHaveBeenCalledWith(expect.objectContaining({ action: "open", runtimeId: "runtime", replay: "unacknowledged" }));
  second.listener!(permission);
  expect(canUseTool).toHaveBeenCalledOnce();
  decision.resolve({ behavior: "allow", updatedInput: {}, toolUseID: "tool-1" });
  await vi.advanceTimersByTimeAsync(0);
  expect(second.execute).toHaveBeenCalledWith(expect.objectContaining({ action: "respond_permission", controllerEpoch: 2 }));
  expect(onPermissionResponseDelivered).not.toHaveBeenCalled();
  second.listener!({ sessionId: SESSION_ID, sequence: 2, payload: { kind: "permission_delivered", requestId: "permission-1", toolUseID: "tool-1" } });
  await vi.advanceTimersByTimeAsync(0);
  expect(onPermissionResponseDelivered).toHaveBeenCalledOnce();
  expect(second.execute.mock.calls.some(([command]) => command.action === "acknowledge" && command.request.sequence === 2)).toBe(false);
  deliveredGate.resolve(); await vi.advanceTimersByTimeAsync(0);
  expect(second.execute).toHaveBeenCalledWith(expect.objectContaining({ action: "acknowledge", request: { sessionId: SESSION_ID, startupProbeUuid: PROBE_ID, sequence: 2 } }));
  await client.close();
});

it("rejects runtime identity and environment overrides before acquiring SSH", async () => {
  const { client, acquire, options } = setup();
  expect(() => client.createSession({ ...options, executablePath: "/another/claude" })).toThrow("identity_mismatch");
  expect(() => client.createSession({ ...options, environment: { ANTHROPIC_API_KEY: "unexpected" } })).toThrow();
  await expect(client.listSessions({}, { HOME: "/other" })).rejects.toThrow("environment_invalid");
  await expect(client.probe({ executablePath: "/bin/claude", timeoutMs: 1000, cwd: "/work", environment: { PATH: "/other" } })).rejects.toThrow("environment_invalid");
  expect(acquire).not.toHaveBeenCalled();
  await client.close();
});

it("retains a message whose application fails and stops delivering later frames", async () => {
  const { client, options } = setup();
  const onMessage = vi.fn(async () => { throw new Error("application_commit_failed"); });
  const onFailure = vi.fn();
  const session = client.createSession({ ...options, onMessage, onFailure });
  await session.start();
  const connection = connectionState.instances[0]!;
  const message = { type: "assistant", uuid: PROBE_ID, session_id: SESSION_ID, message: { content: [] } };
  connection.listener!({ sessionId: SESSION_ID, sequence: 1, payload: { kind: "message", message } });
  connection.listener!({ sessionId: SESSION_ID, sequence: 2, payload: { kind: "message", message } });
  await expect(session.flushMessages!()).rejects.toThrow("application_commit_failed");
  expect(onMessage).toHaveBeenCalledOnce();
  expect(onFailure).toHaveBeenCalledOnce();
  expect(connection.execute.mock.calls.some(([command]) => command.action === "acknowledge")).toBe(false);
  expect(session.closed).toBe(true);
  await client.close();
});

it("detaches a pending permission on shutdown without forwarding an abort denial to the provider", async () => {
  const { client, options } = setup();
  const canUseTool: NonNullable<ClaudeRuntimeSessionOptions["canUseTool"]> = async (_tool, _input, { signal }) => await new Promise(resolve => {
    signal.addEventListener("abort", () => resolve({ behavior: "deny", message: "Local bridge closed." }), { once: true });
  });
  const session = client.createSession({ ...options, canUseTool });
  await session.start();
  const connection = connectionState.instances[0]!;
  connection.listener!({ sessionId: SESSION_ID, sequence: 1, payload: { kind: "permission", request: { queryId: SESSION_ID, toolName: "Read", input: {}, options: { requestId: "permission-1", toolUseID: "tool-1" } } } });
  await session.close();
  await Promise.resolve();
  expect(connection.execute.mock.calls.some(([command]) => command.action === "respond_permission")).toBe(false);
  expect(connection.execute).toHaveBeenCalledWith(expect.objectContaining({ action: "detach" }));
  await client.close();
});

it("fences existing session identity when the sidecar runtime is replaced", async () => {
  vi.useFakeTimers();
  const { client, carriers, options } = setup();
  const onFailure = vi.fn();
  const session = client.createSession({ ...options, onFailure });
  await session.start();
  const { ClaudeSidecarRuntimeConnection } = await import("../../src/server/backends/claude/runtime/claude-sidecar-runtime.js");
  const ensure = vi.spyOn(ClaudeSidecarRuntimeConnection.prototype, "lookup").mockResolvedValue("replacement-runtime");
  try {
    carriers[0]!.lost.resolve(); await vi.advanceTimersByTimeAsync(1001);
    expect(connectionState.instances[1]!.execute.mock.calls.some(([command]) => command.action === "open")).toBe(false);
    expect(session.closed).toBe(true);
    expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ message: "claude_persistent_runtime_replaced" }));
  } finally { ensure.mockRestore(); await client.close(); }
});

it("uses the unsettled journal on reconnect after more than a full deduplication window", async () => {
  vi.useFakeTimers();
  const { client, carriers, options } = setup();
  const onMessage = vi.fn(); const session = client.createSession({ ...options, onMessage });
  await session.start();
  const first = connectionState.instances[0]!;
  expect(first.execute).toHaveBeenCalledWith(expect.objectContaining({ action: "open", replay: "full" }));
  for (let sequence = 1; sequence <= 8200; sequence++) {
    first.listener!({ sessionId: SESSION_ID, sequence, payload: { kind: "message", message: { type: "stream_event", uuid: PROBE_ID, session_id: SESSION_ID, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } } } } });
    await session.flushMessages!();
  }
  expect(onMessage).toHaveBeenCalledTimes(8200);
  carriers[0]!.lost.resolve(); await vi.advanceTimersByTimeAsync(1001);
  expect(connectionState.instances[1]!.execute).toHaveBeenCalledWith(expect.objectContaining({ action: "open", replay: "unacknowledged" }));
  expect(onMessage).toHaveBeenCalledTimes(8200);
  await client.close();
});

it("applies full compact replay once when live events precede the first open response", async () => {
  const { client, options } = setup();
  await client.attachment();
  const connection = connectionState.instances[0]!;
  const message = (text: string) => ({ type: "stream_event", uuid: PROBE_ID, session_id: SESSION_ID, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } });
  connection.execute.mockImplementation(async (command: ClaudePersistentCommand) => {
    if (command.action !== "open") return {};
    connection.listener!({ sessionId: SESSION_ID, sequence: 1, payload: { kind: "message", message: message("a") } });
    connection.listener!({ sessionId: SESSION_ID, sequence: 2, payload: { kind: "message", message: message("b") } });
    return opened([{ sessionId: SESSION_ID, sequence: 2, payload: { kind: "message", message: message("ab") } }]);
  });
  const onMessage = vi.fn(); const session = client.createSession({ ...options, onMessage });
  await session.start(); await session.flushMessages!();
  expect(onMessage).toHaveBeenCalledExactlyOnceWith(message("ab"), { completionProvenance: "recovered" });
  await client.close();
});

it("keeps an applied event pinned when its ACK fails beyond the recent deduplication window", async () => {
  const { client, options } = setup();
  const onMessage = vi.fn(); const session = client.createSession({ ...options, onMessage });
  await session.start(); const connection = connectionState.instances[0]!;
  connection.execute.mockImplementation(async (command: ClaudePersistentCommand) => {
    if (command.action === "acknowledge" && command.request.sequence === 1) throw new Error("ack_failed");
    return {};
  });
  const event = (sequence: number): ClaudePersistentEvent => ({ sessionId: SESSION_ID, sequence, payload: { kind: "message", message: { type: "assistant", uuid: PROBE_ID, session_id: SESSION_ID, message: { content: [] } } } });
  for (let sequence = 1; sequence <= 8200; sequence++) { connection.listener!(event(sequence)); await session.flushMessages!(); }
  connection.listener!(event(1)); await session.flushMessages!();
  expect(onMessage).toHaveBeenCalledTimes(8200);
  await client.close();
});

it("propagates reachable idle-detach cleanup failures while releasing the main carrier", async () => {
  const { client, carriers, options } = setup();
  await client.createSession(options).start();
  connectionState.instances[0]!.execute.mockImplementation(async (command: ClaudePersistentCommand) => {
    if (command.action === "detach") throw new Error("cleanup_unproven");
    return {};
  });
  await expect(client.close()).rejects.toThrow("cleanup_unproven");
  expect(carriers[0]!.release).toHaveBeenCalledOnce();
});


it.each(["permission_failed", "permission_delivered"] as const)("settles an unanswered local permission on provider %s without closing the query", async (kind) => {
  const { client, options } = setup();
  const bridge = new ClaudeInteractionBridge({ emit: vi.fn() });
  const onFailure = vi.fn();
  const session = client.createSession({
    ...options, canUseTool: bridge.canUseTool, onFailure,
    onPermissionResponseDelivered: identity => bridge.permissionResponseDelivered(identity),
    onPermissionResponseDeliveryFailed: identity => bridge.permissionResponseDeliveryFailed(identity),
  });
  await session.start();
  const connection = connectionState.instances[0]!;
  connection.execute.mockImplementation(async (command: ClaudePersistentCommand) => command.action === "send" ? { accepted: true } : {});
  const permission: ClaudePersistentEvent = { sessionId: SESSION_ID, sequence: 1, payload: { kind: "permission", request: {
    queryId: SESSION_ID, toolName: "Read", input: {}, options: { requestId: "provider-cancelled", toolUseID: "tool-cancelled" },
  } } };
  connection.listener!(permission);
  expect(bridge.pendingCount()).toBe(1);
  connection.listener!({ sessionId: SESSION_ID, sequence: 2, payload: { kind, requestId: "provider-cancelled", toolUseID: "tool-cancelled" } });
  await session.flushMessages!();
  expect(bridge.pendingCount()).toBe(0);
  expect(session.closed).toBe(false);
  expect(onFailure).not.toHaveBeenCalled();
  expect(connection.execute.mock.calls.some(([command]) => command.action === "respond_permission")).toBe(false);
  await vi.waitFor(() => expect(connection.execute).toHaveBeenCalledWith(expect.objectContaining({ action: "acknowledge", request: { sessionId: SESSION_ID, startupProbeUuid: PROBE_ID, sequence: 1 } })));
  // A request queued before its settlement acknowledgement cannot reopen UI.
  connection.listener!({ ...permission, sequence: 3 });
  await vi.waitFor(() => expect(connection.execute).toHaveBeenCalledWith(expect.objectContaining({ action: "acknowledge", request: { sessionId: SESSION_ID, startupProbeUuid: PROBE_ID, sequence: 3 } })));
  expect(bridge.pendingCount()).toBe(0);

  session.send({ operationId: PROBE_ID, content: "Continue after provider cancellation" });
  await vi.waitFor(() => expect(connection.execute).toHaveBeenCalledWith(expect.objectContaining({ action: "send" })));
  connection.listener!({ sessionId: SESSION_ID, sequence: 4, payload: { kind: "message", message: { type: "assistant", uuid: PROBE_ID, session_id: SESSION_ID, message: { content: [] } } } });
  await session.flushMessages!();
  expect(options.onMessage).toHaveBeenCalledOnce();
  expect(onFailure).not.toHaveBeenCalled();
  expect(session.closed).toBe(false);
  await client.close();
});

it("resumes an established identity when the detached idle worker has retired", async () => {
  const launch = "new";
  vi.useFakeTimers();
  const { client, carriers, options } = setup();
  const session = client.createSession({ ...options, launch, title: "Original title", model: "original-model", effort: "low", permissionMode: "default" });
  await session.start();
  const first = connectionState.instances[0]!;
  expect(first.execute).toHaveBeenCalledWith(expect.objectContaining({ action: "open", request: expect.objectContaining({ launch }) }));
  first.execute.mockImplementation(async (command: ClaudePersistentCommand) => command.action.startsWith("set_") ? { updated: true } : {});
  await session.setModel("confirmed-model");
  await session.setEffort("high");
  await session.setPermissionMode("acceptEdits");
  const message = (text: string): ClaudePersistentEvent => ({ sessionId: SESSION_ID, sequence: 1, payload: { kind: "message", message: {
    type: "assistant", uuid: PROBE_ID, session_id: SESSION_ID, message: { content: [{ type: "text", text }] },
  } } });
  first.listener!(message("Earlier worker output"));
  await session.flushMessages!();
  const execute = client.execute.bind(client);
  vi.spyOn(client, "execute").mockImplementation(async (...args) => {
    const response = await execute(...args);
    if (args[0].action === "open") {
      // A fresh worker can publish sequence 1 before its open response arrives.
      connectionState.instances.at(-1)!.listener!(message("Resumed worker output"));
      return { ...(response as object), reattached: false };
    }
    return response;
  });
  carriers[0]!.lost.resolve();
  await vi.advanceTimersByTimeAsync(1001);
  const reopened = connectionState.instances[1]!.execute.mock.calls.find(([command]) => command.action === "open")?.[0];
  expect(reopened).toMatchObject({ action: "open", request: { launch: "resume", sessionId: SESSION_ID, queryId: SESSION_ID, model: "confirmed-model", effort: "high", permissionMode: "acceptEdits" } });
  expect(reopened.request).not.toHaveProperty("sourceSessionId");
  expect(reopened.request).not.toHaveProperty("resumeSessionAt");
  expect(reopened.request).not.toHaveProperty("title");
  await session.flushMessages!();
  expect(options.onMessage).toHaveBeenCalledTimes(2);
  expect(options.onMessage).toHaveBeenLastCalledWith(expect.objectContaining({ message: { content: [{ type: "text", text: "Resumed worker output" }] } }), { completionProvenance: "recovered" });
  // Fresh-worker responses omit confirmedEffort. Preserve the last successful
  // selection across another retirement instead of restoring original low.
  carriers[1]!.lost.resolve();
  await vi.advanceTimersByTimeAsync(1001);
  const third = connectionState.instances[2]!;
  expect(third.execute).toHaveBeenCalledWith(expect.objectContaining({ action: "open", request: expect.objectContaining({ effort: "high" }) }));
  third.execute.mockImplementation(async (command: ClaudePersistentCommand) => command.action.startsWith("set_") ? { updated: true } : {});
  await session.setEffort(undefined);
  carriers[2]!.lost.resolve();
  await vi.advanceTimersByTimeAsync(1001);
  const reset = connectionState.instances[3]!.execute.mock.calls.find(([command]) => command.action === "open")?.[0];
  expect(reset.request).not.toHaveProperty("effort");
  expect(session.confirmedEffort).toBeNull();
  expect(session.closed).toBe(false);
  await client.close();
});

const forkOptions = {
  executablePath: "/bin/claude", initializationTimeoutMs: 1000, sessionId: SESSION_ID,
  sourceSessionId: "33333333-3333-4333-8333-333333333333", resumeSessionAt: PROBE_ID,
  cwd: "/work", title: "Source title", model: "claude-sonnet-5", effort: "low" as const, environment: {},
};

it("never opens a fork launch as a persistent session", async () => {
  const { client, options } = setup();
  expect(() => client.createSession({ ...options, launch: "fork", sourceSessionId: forkOptions.sourceSessionId, resumeSessionAt: PROBE_ID }))
    .toThrow("claude_persistent_fork_launch_requires_fork_session");
  await client.close();
});

it("runs a fork as one host command and verifies the reported CLI release", async () => {
  const { client } = setup();
  await client.attachment();
  const connection = connectionState.instances[0]!;
  connection.execute.mockImplementation(async (command: ClaudePersistentCommand) => command.action === "fork" ? { cliRelease: "2.1.287" } : {});
  const onVersionAssessment = vi.fn();
  await expect(client.forkSession({ ...forkOptions, onVersionAssessment })).resolves.toEqual({ cliRelease: "2.1.287" });
  expect(connection.execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: "fork", request: {
    sessionId: SESSION_ID, sourceSessionId: forkOptions.sourceSessionId, resumeSessionAt: PROBE_ID,
    cwd: "/work", title: "Source title", model: "claude-sonnet-5", effort: "low",
  } }));
  expect(onVersionAssessment).toHaveBeenCalledWith(expect.objectContaining({ version: "2.1.287" }));
  await expect(client.forkSession({ ...forkOptions, environment: { PATH: "/usr/bin" } })).rejects.toThrow("claude_persistent_runtime_environment_invalid");
  await client.close();
});

it("reports an unreachable persistent host as a fork launch that never started", async () => {
  const { client, acquire } = setup();
  acquire.mockRejectedValueOnce(new Error("sidecar_unavailable"));
  const onVersionAssessmentFailed = vi.fn();
  await expect(client.forkSession({ ...forkOptions, onVersionAssessmentFailed })).rejects.toMatchObject({ code: "claude_fork_launch_refused" });
  expect(onVersionAssessmentFailed).toHaveBeenCalledOnce();
  await client.close();
});

it("does not report requested effort as confirmed when an existing host has no effort evidence", async () => {
  vi.useFakeTimers();
  const { client, carriers, options } = setup();
  await client.attachment();
  connectionState.instances[0]!.execute.mockImplementation(async (command: ClaudePersistentCommand) => command.action === "open" ? opened([], true) : {});
  const session = client.createSession({ ...options, effort: "high" });
  await session.start();
  expect(session.reattached).toBe(true);
  expect(session.confirmedEffort).toBeUndefined();
  const execute = client.execute.bind(client);
  vi.spyOn(client, "execute").mockImplementation(async (...args) => {
    const response = await execute(...args);
    return args[0].action === "open" ? { ...(response as object), reattached: false } : response;
  });
  carriers[0]!.lost.resolve();
  await vi.advanceTimersByTimeAsync(1001);
  expect(connectionState.instances[1]!.execute).toHaveBeenCalledWith(expect.objectContaining({ action: "open", request: expect.objectContaining({ launch: "resume", effort: "high" }) }));
  expect(session.reattached).toBe(false);
  expect(session.confirmedEffort).toBe("high");
  await client.close();
});


it("leaves the omitted SSH native store unresolved despite main-server environment defaults", async () => {
  vi.stubEnv("HOME", "/main-account-home");
  vi.stubEnv("CLAUDE_CONFIG_DIR", "/main-only-native-store");
  const { client, options } = setup({ nativeDefault: true });
  await client.createSession(options).start();
  expect(connectionState.instances[0]!.ensureInputs).toEqual([{
    tenantId: "tenant", principalId: "principal", executionEnvironmentId: "remote", backendInstanceId: "claude",
    executablePath: "/bin/claude", configDirectory: undefined, initializationTimeoutMs: 1000,
  }]);
  await client.close();
});

it.each([undefined, 2, 3, 4, 5, 6, 7, 8])("fails closed when Claude runtime support is absent or uses an old major (%s)", async runtimeMajor => {
  const { client, carriers, options } = setup(runtimeMajor === undefined ? { supportsRuntime: false } : { runtimeMajor });
  await expect(client.readAccountUsage(new AbortController().signal, undefined, { onDemand: true })).resolves.toBeNull();
  await expect(client.createSession(options).start()).rejects.toThrow("claude_remote_runtime_unsupported");
  expect(connectionState.instances).toHaveLength(0);
  expect(carriers).toHaveLength(2);
  expect(carriers[0]!.release).toHaveBeenCalledOnce();
  expect(carriers[1]!.release).toHaveBeenCalledOnce();
  await client.close();
});

it.each(["retained", "missing", "replaced"] as const)("uses existing-only lookup after a revision change and carrier loss: %s", async disposition => {
  vi.useFakeTimers();
  const { client, acquire, carriers, options } = setup();
  const originalAcquire = acquire.getMockImplementation()!;
  const onFailure = vi.fn();
  const session = client.createSession({ ...options, onFailure });
  await session.start();
  const { ClaudeSidecarRuntimeConnection } = await import("../../src/server/backends/claude/runtime/claude-sidecar-runtime.js");
  const lookup = vi.spyOn(ClaudeSidecarRuntimeConnection.prototype, "lookup")
    .mockResolvedValue(disposition === "missing" ? undefined : disposition === "replaced" ? "other-runtime" : "runtime");
  acquire.mockImplementation(async (signal, acquisition) => {
    if (!acquisition?.existingOnly) throw new Error("sidecar_unavailable", { cause: new Error("sidecar_revision_changed") });
    return originalAcquire(signal, acquisition);
  });
  carriers[0]!.lost.resolve();
  await vi.advanceTimersByTimeAsync(1001);
  expect(acquire).toHaveBeenCalledWith(expect.any(AbortSignal), { existingOnly: true });
  expect(lookup).toHaveBeenCalledOnce();
  expect(connectionState.instances[1]!.ensureInputs).toEqual([]);
  if (disposition === "retained") {
    expect(session.closed).toBe(false);
    expect(connectionState.instances[1]!.execute).toHaveBeenCalledWith(expect.objectContaining({ action: "open", request: expect.objectContaining({ sessionId: SESSION_ID }) }));
  } else {
    expect(session.closed).toBe(true);
    expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ message: "claude_persistent_retained_runtime_unavailable" }));
    expect(connectionState.instances[1]!.execute).not.toHaveBeenCalled();
  }
  await client.close(); lookup.mockRestore();
});


it("preserves unknown delivery when the send response is lost", async () => {
  const { client, options } = setup(); const onFailure = vi.fn();
  const session = client.createSession({ ...options, onFailure });
  await session.start();
  const connection = connectionState.instances[0]!;
  connection.execute.mockImplementationOnce(async () => { throw new Error("response_lost"); });
  await expect(session.send({ operationId: PROBE_ID, content: "do not replay" })).rejects.toThrow("response_lost");
  expect(onFailure).toHaveBeenCalledOnce();
  await client.close();
});

it.each(["claude_persistent_query_closed", "claude_persistent_input_capacity_exceeded", "claude_persistent_operation_capacity_exceeded"])("preserves the known pre-send refusal %s", async code => {
  const { client, options } = setup(); const onFailure = vi.fn();
  const session = client.createSession({ ...options, onFailure }); await session.start();
  connectionState.instances[0]!.execute.mockResolvedValueOnce({ accepted: false, code });
  await expect(session.send({ operationId: PROBE_ID, content: "refused" })).rejects.toMatchObject({
    category: "unavailable", crossedSubmissionBoundary: false, backendCode: code, steerRejectionReason: undefined,
    steerRetryAvailable: undefined, retryable: false,
  });
  expect(onFailure).toHaveBeenCalledTimes(code === "claude_persistent_query_closed" ? 1 : 0);
  await client.close();
});

it.each(["claude_persistent_query_closed", "claude_persistent_query_busy", "claude_persistent_input_capacity_exceeded",
  "claude_persistent_operation_capacity_exceeded"])("only qualifies a pre-admission capacity refusal for a Steer (%s)", async code => {
  const { client, options } = setup();
  const session = client.createSession({ ...options, onFailure: vi.fn() }); await session.start();
  connectionState.instances[0]!.execute.mockResolvedValueOnce({ accepted: false, code });
  const capacity = code === "claude_persistent_input_capacity_exceeded" || code === "claude_persistent_operation_capacity_exceeded";
  const input = { operationId: PROBE_ID, content: "steer", priority: "next" as const };
  await expect(session.send(input)).rejects.toMatchObject({
    crossedSubmissionBoundary: false, backendCode: code, steerRejectionReason: capacity ? "queue_fallback_available" : undefined,
    steerRetryAvailable: capacity ? true : undefined, retryable: capacity || code === "claude_persistent_query_busy",
  });
  if (capacity) {
    const { execute } = connectionState.instances[0]!;
    execute.mockResolvedValueOnce({ accepted: true });
    await expect(session.send(input)).resolves.toBeUndefined();
    expect(execute.mock.calls.filter(([command]) => command.action === "send").map(([command]) => command.request))
      .toEqual(Array(2).fill({ ...input, queryId: SESSION_ID }));
  }
  await client.close();
});

it("retains an exact accounting-failed event without blocking later delivery and retries its existing replay", async () => {
  const { client, options } = setup();
  let storageAvailable = false;
  const onFailure = vi.fn();
  const onMessage = vi.fn<ClaudeRuntimeSessionOptions["onMessage"]>((message) =>
    message.uuid === PROBE_ID && !storageAvailable ? false : undefined);
  const session = client.createSession({...options, onMessage, onFailure});
  await session.start();
  const connection = connectionState.instances[0]!;
  const original: ClaudePersistentEvent = {sessionId:SESSION_ID,sequence:1,payload:{kind:"message",message:{type:"assistant",uuid:PROBE_ID,session_id:SESSION_ID,message:{content:[]}}}};
  const later: ClaudePersistentEvent = {sessionId:SESSION_ID,sequence:2,payload:{kind:"message",message:{type:"assistant",uuid:SESSION_ID,session_id:SESSION_ID,message:{content:[]}}}};
  connection.listener!(original);
  await session.flushMessages?.();
  const acked = () => connection.execute.mock.calls.flatMap(([command]) => command.action === "acknowledge" ? [command.request.sequence] : []);
  expect(acked()).not.toContain(1);
  connection.listener!(later);
  await session.flushMessages?.();
  expect(acked()).toContain(2);expect(acked()).not.toContain(1);
  expect(onFailure).not.toHaveBeenCalled();expect(session.closed).toBe(false);
  // The original remains in the existing host journal. Replayed originals
  // must retry accounting instead of entering the delivered-event ACK fast path.
  storageAvailable = true;
  connection.listener!(original);
  await session.flushMessages?.();
  expect(onMessage).toHaveBeenCalledTimes(3);expect(acked()).toContain(1);
  connection.listener!(original);
  await session.flushMessages?.();
  expect(onMessage).toHaveBeenCalledTimes(3);
  await client.close();
});

it("Stop and its read-only reconciliation use only the existing authenticated attachment", async () => {
  vi.useFakeTimers();
  const { client, acquire, carriers, options } = setup();
  const session = client.createSession(options);
  await session.start();
  const connection = connectionState.instances[0]!;
  const input = { applicationOperationId: crypto.randomUUID(), deadlineAt: Date.now() + 30_000 };
  connection.execute.mockResolvedValueOnce({ receipt: { still_queued: [] } });
  await session.interrupt(input);
  expect(connection.execute).toHaveBeenLastCalledWith(expect.objectContaining({ action: "interrupt", request: expect.objectContaining({
    queryId: SESSION_ID, startupProbeUuid: PROBE_ID, operationId: input.applicationOperationId, timeoutMilliseconds: 30_000,
  }) }), expect.objectContaining({ deadlineMilliseconds: 30_000 }));
  connection.execute.mockResolvedValueOnce({ outcome: "accepted" });
  expect(await session.reconcileInterrupt!(input)).toBe("accepted");
  expect(acquire).toHaveBeenCalledOnce();
  carriers[0]!.lost.resolve();
  await vi.advanceTimersByTimeAsync(0);
  const attempts = acquire.mock.calls.length;
  await expect(session.interrupt({ ...input, applicationOperationId: crypto.randomUUID() })).rejects.toThrow("claude_persistent_control_unavailable");
  await expect(session.reconcileInterrupt!(input)).rejects.toThrow("claude_persistent_control_unavailable");
  expect(acquire).toHaveBeenCalledTimes(attempts);
  expect(connection.execute.mock.calls.filter(([command]) => command.action === "open")).toHaveLength(1);
  await client.close();
});

it("reports native-owner replacement separately from replacement of its carrier", async () => {
  vi.useFakeTimers();
  const { client, carriers, options } = setup();
  const changed = vi.fn();
  const session = client.createSession({ ...options, onControlAuthorityChanged: changed });
  await session.start();
  carriers[0]!.lost.resolve();
  await vi.advanceTimersByTimeAsync(1001);
  expect(changed).not.toHaveBeenCalled();
  const next = crypto.randomUUID();
  connectionState.nextOpen = { ...opened([], false), startupProbeUuid: next };
  carriers[1]!.lost.resolve();
  await vi.advanceTimersByTimeAsync(1001);
  expect(changed).toHaveBeenCalledOnce();
  expect(session.startupProbeUuid).toBe(next);
  await client.close();
});


it("discards quota from a lost carrier and rejects extra reply fields", async () => {
  vi.useFakeTimers();
  const { client, acquire, carriers, options } = setup();
  const session = client.createSession(options);
  const signal = new AbortController().signal;
  try {
    await session.start();
    const connection = connectionState.instances[0]!;
    connection.execute.mockResolvedValueOnce({ observation: null, privateBreakdown: [] });
    await expect(client.readAccountUsage(signal)).rejects.toThrow();
    const pending = deferred<unknown>();
    connection.execute.mockReturnValueOnce(pending.promise);
    const result = client.readAccountUsage(signal);
    expect(connection.execute).toHaveBeenLastCalledWith({ action: "account_usage", request: {}, runtimeId: "runtime", controllerEpoch: 1 },
      { deadlineMilliseconds: 10_000 });
    carriers[0]!.lost.resolve();
    await vi.advanceTimersByTimeAsync(0);
    pending.resolve({ observation: { discarded: true } });
    await expect(result).resolves.toBeNull();
    await expect(client.readAccountUsage(signal)).resolves.toBeNull();
    expect(acquire).toHaveBeenCalledOnce();
    expect(session.closed).toBe(false);
  } finally { await client.close(); }
});

it("reads context only from the current attachment and never reconnects to fill the meter", async () => {
  vi.useFakeTimers();
  const { client, acquire, carriers, options } = setup();
  const session = client.createSession(options);
  await expect(session.contextUsage()).rejects.toThrow();
  expect(acquire).not.toHaveBeenCalled();
  try {
    await session.start();
    const connection = connectionState.instances[0]!;
    const context = { usedTokens: 20, windowTokens: 1_000, percent: 2 };
    connection.execute.mockResolvedValueOnce(context);
    const controller = new AbortController();
    expect(await session.contextUsage(controller.signal)).toEqual(context);
    expect(connection.execute).toHaveBeenLastCalledWith({ action: "context_usage", runtimeId: "runtime", controllerEpoch: 1,
      request: { queryId: SESSION_ID, startupProbeUuid: PROBE_ID } }, { signal: controller.signal, deadlineMilliseconds: 5_000 });
    connection.execute.mockResolvedValueOnce({ ...context, privateBreakdown: [] });
    await expect(session.contextUsage()).rejects.toThrow();
    carriers[0]!.lost.resolve(); await vi.advanceTimersByTimeAsync(0);
    await expect(session.contextUsage()).rejects.toThrow("unavailable");
    expect(acquire).toHaveBeenCalledOnce();
    expect(session.closed).toBe(false);
  } finally { await client.close(); }
});

it("forwards probe cache intent through sidecar admission on every call and verifies version assessment", async () => {
  const { client, options } = setup();
  const probePayload = {
    cliRelease: "2.1.287",
    account: { apiProvider: "firstParty", subscriptionType: "Claude Max", tokenSource: "oauth" },
    models: [],
    commands: [],
    skillNames: [],
    terminalCommandNames: [],
  };
  try {
    await client.attachment();
    const firstConnection = connectionState.instances[0]!;
    firstConnection.execute.mockResolvedValue(probePayload);
    const firstAssessment = vi.fn();
    const secondAssessment = vi.fn();
    const baseProbe = {
      executablePath: options.executablePath,
      cwd: options.cwd,
      timeoutMs: options.initializationTimeoutMs,
      environment: {},
    };

    await client.probe({ ...baseProbe, cache: "allow", onVersionAssessment: firstAssessment });
    expect(firstConnection.execute).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: "probe",
        request: { cwd: options.cwd, cache: "allow" },
      }),
    );
    expect(firstAssessment).toHaveBeenCalledOnce();

    // Every call traverses sidecar admission so live policy/worker checks are never bypassed.
    await client.probe({ ...baseProbe, onVersionAssessment: secondAssessment });
    expect(firstConnection.execute).toHaveBeenCalledTimes(2);
    expect(firstConnection.execute).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: "probe",
        request: { cwd: options.cwd },
      }),
    );
    expect(secondAssessment).toHaveBeenCalledOnce();
  } finally {
    await client.close();
  }
});
