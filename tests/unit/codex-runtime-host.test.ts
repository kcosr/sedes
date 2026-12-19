import { describe, expect, it, vi } from "vitest";
import { CodexRuntimeHost } from "../../src/server/backends/codex/runtime/codex-runtime-host.js";
import { CodexRuntimeSessions } from "../../src/server/backends/codex/runtime/codex-runtime-sessions.js";
import { CodexRuntimeClient } from "../../src/server/backends/codex/runtime/codex-runtime-client.js";
import { CodexInteractionBridge } from "../../src/server/backends/codex/codex-interaction-bridge.js";
import { CodexSharedClientFacade } from "../../src/server/backends/codex/codex-client-facade.js";
import { codexRuntimeMethod, type CodexRuntimeAuthority, type CodexRuntimeEvent } from "../../src/server/backends/codex/runtime/codex-runtime-protocol.js";
import type { CodexRpcRequestReceipt } from "../../src/server/backends/codex/rpc/codex-rpc-client.js";
import { decodeCodexServerNotificationParams, decodeCodexServerRequestParams, type OfficialCodexClientRequestResult } from "../../src/server/provider-protocol/bindings/codex-app-server/codex-app-server-binding.js";
import type { CodexRuntimeReceiptSink } from "../../src/server/backends/codex/runtime/codex-runtime-receipt-store.js";
import { codexAccountUsageResult } from "../helpers/codex-account-usage.js";

const scope = { tenantId: "tenant", principalId: "principal", executionEnvironmentId: "remote", backendInstanceId: "backend" };
const authority: CodexRuntimeAuthority = { scope, runtimeId: "runtime", controllerId: "1" };
const request = { operationId: "operation", generation: 1, method: "thread/name/set" as const, params: { threadId: "thread", name: "name" }, timeoutMilliseconds: 1000 };
const modelResult = { data: [], nextCursor: null };
function resumed(): OfficialCodexClientRequestResult<"thread/resume"> {
  return codexRuntimeMethod("thread/resume").decodeResult({
    thread: {
      id: "thread", extra: {}, sessionId: "session", forkedFromId: null, parentThreadId: null,
      preview: "A thread", ephemeral: false, section: null, sectionEnteredAt: null,
      projectId: null, historyMode: "legacy", modelProvider: "openai", model: null,
      reasoningEffort: null, createdAt: 1_700_000_000, updatedAt: 1_700_000_100,
      recencyAt: 1_700_000_100, status: { type: "idle" }, path: "/provider/rollout.jsonl",
      cwd: "/workspace", cliVersion: "0.162.1", source: "appServer", canAcceptDirectInput: true,
      threadSource: null, agentNickname: null, agentRole: null, gitInfo: null, name: "Fixture", turns: [],
    },
    model: "gpt-5.6", modelProvider: "openai", serviceTier: "default", cwd: "/workspace",
    runtimeWorkspaceRoots: ["/workspace"], instructionSources: [], approvalPolicy: "never",
    approvalsReviewer: "user", sandbox: { type: "readOnly", networkAccess: false },
    activePermissionProfile: { id: ":read-only", extends: null }, reasoningEffort: "low",
    multiAgentMode: "explicitRequestOnly", initialTurnsPage: null, turnsBackwardsCursor: null, itemsBackwardsCursor: null,
  }) as OfficialCodexClientRequestResult<"thread/resume">;
}
function fixture(runtimeId = authority.runtimeId) {
  let settle!: (value: CodexRpcRequestReceipt<unknown>) => void;
  const promise = new Promise<CodexRpcRequestReceipt<unknown>>(resolve => { settle = resolve; });
  const dispatch = vi.fn(async () => await promise);
  const client = new CodexSharedClientFacade({
    current: () => ({ generation: 1, request: async () => modelResult as never, requestWithReceipt: dispatch as never }),
    latestGeneration: () => 1, retireGeneration: async () => undefined,
  });
  client.updateLifecycle({ state: "ready", generation: 1 });
  const host = new CodexRuntimeHost({ scope, runtimeId });
  host.bind(client);
  const events: CodexRuntimeEvent[] = [];
  return { host, client, dispatch, events, settle, connect: () => host.attach({ ...authority, runtimeId }, event => events.push(event)) };
}
it.each(["active turn", "active goal", "idle", "parked"] as const)(
  "prepares a cold archive against the existing native target with %s", async state => {
    const f = fixture();
    const beforeRelease = vi.fn();
    const metadata = resumed().thread;
    if (state === "parked") f.client.updateLifecycle({ state: "idle", generation: 1 });
    const values = [
      { thread: { ...metadata, status: state === "active turn" ? { type: "active", activeFlags: [] } : metadata.status } },
      { thread: metadata }, { goal: state === "active goal" ? { threadId: metadata.id, status: "active" } : null }, { status: "unsubscribed" },
    ];
    for (const [sequence, result] of values.entries()) {
      f.dispatch.mockResolvedValueOnce({ generation: 1, inboundSequence: sequence + 1, result });
    }
    try {
      await expect(f.host.prepareThreadArchive(metadata.id, metadata.cwd, AbortSignal.timeout(3000), beforeRelease))
        .resolves.toBe(state === "idle" ? "released" : state === "parked" ? "inconclusive" : "busy");
      const methods = (f.dispatch.mock.calls as unknown as [{ method: string }][]).map(([spec]) => spec.method);
      expect(methods).toEqual(state === "parked" ? [] : state === "active turn" ? ["thread/read"] :
        ["thread/read", "thread/read", "thread/goal/get", ...(state === "idle" ? ["thread/unsubscribe"] : [])]);
      expect(beforeRelease).toHaveBeenCalledTimes(state === "idle" ? 1 : 0);
    } finally { f.host.dispose(); }
  },
);

it("limits remote archive to B while a native mutation on A is awaiting its reply", async () => {
  const f = fixture();
  const metadata = resumed().thread;
  try {
    await f.connect();
    await f.host.submit(authority, { ...request, params: { threadId: "thread-A", name: "Editing A" } });
    await vi.waitFor(() => expect(f.dispatch).toHaveBeenCalledOnce());
    for (const [sequence, result] of [{ thread: metadata }, { thread: metadata }, { goal: null }, { status: "unsubscribed" }].entries()) {
      f.dispatch.mockResolvedValueOnce({ generation: 1, inboundSequence: sequence + 2, result });
    }
    await expect(f.host.prepareThreadArchive(metadata.id, metadata.cwd, AbortSignal.timeout(2000), () => {})).resolves.toBe("released");
    expect(f.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ method: "thread/unsubscribe" }),
      { threadId: metadata.id }, expect.anything());
  } finally {
    f.settle({ generation: 1, inboundSequence: 1, result: {} });
    f.host.dispose();
  }
});

const sink: CodexRuntimeReceiptSink = { reserve: () => { throw new Error("not used"); }, recordOutcome: () => "untracked", pending: () => [], reconcileRecordedApplicationState: () => 0, reconcileReleasedThread: () => true, releaseRejected: () => false, compactRetiredRuntime: () => 0 };

describe("persistent Codex runtime ownership", () => {
  it("preserves an approval's wake identity across controller reconnect and distinguishes a fresh provider request", async () => {
    async function observeRequest(runtimeId: string, generation: number, sequence: number, options: {
      reconnect?: boolean; nativeOwnership?: "owned" | "external"; callId?: string; nativeNamespace?: string;
      fileChanges?: Record<string, { type: "add"; content: string }>;
    } = {}) {
      const { host, client } = fixture(runtimeId);
      client.updateLifecycle({ state: "ready", generation });
      const controller = new AbortController();
      const method = "applyPatchApproval";
      let nativeResponse: Promise<unknown> | undefined;
      async function observeOnCarrier(generationOffset: number) {
        const remote = new CodexRuntimeClient({
          connection: host, authority: { ...authority, runtimeId, controllerId: String(generationOffset) },
          generationOffset, nativeOwnership: options.nativeOwnership ?? "owned", receipts: sink,
        });
        const bridge = new CodexInteractionBridge({
          router: remote.serverRequests, nativeNamespace: options.nativeNamespace ?? "fixture-store",
          nativeThreadId: "thread", ownsRoute: () => true, emit: () => {},
        });
        const unsubscribe = remote.client.subscribeLifecycle(lifecycle => {
          if (lifecycle.state === "ready") bridge.activate(lifecycle.generation);
          else bridge.deactivate();
        });
        try {
          await remote.start();
          // First controller receives a live event. Its successor receives the
          // same still-pending request from the native host's attach snapshot.
          nativeResponse ??= Promise.resolve(host.serverRequests.handlersForGeneration(generation)[method]!({
            generation, sequence, id: 1, method, signal: controller.signal,
            params: decodeCodexServerRequestParams(method, { conversationId: "thread", callId: options.callId ?? "call",
              fileChanges: options.fileChanges ?? {}, reason: null, grantRoot: null }),
          }));
          await vi.waitFor(() => expect(bridge.pendingCount()).toBe(1));
          return bridge.pendingInteractions()[0]!;
        } finally {
          remote.disconnected();
          unsubscribe();
          bridge.close();
          await remote.close();
        }
      }
      try {
        const first = await observeOnCarrier(10);
        expect(first.requestIdentity).toBeDefined();
        if (options.reconnect) {
          const replay = await observeOnCarrier(30);
          expect(replay.backendInteractionId).not.toBe(first.backendInteractionId);
          expect(replay.requestIdentity).toBe(first.requestIdentity);
        }
        return first.requestIdentity;
      } finally {
        controller.abort();
        if (nativeResponse) await expect(nativeResponse).rejects.toThrow("request_expired");
        host.dispose();
      }
    }
    const original = await observeRequest("runtime", 1, 5, { reconnect: true });
    expect(await observeRequest("new-runtime", 1, 5)).not.toBe(original);
    expect(await observeRequest("runtime", 2, 5)).not.toBe(original);
    expect(await observeRequest("runtime", 1, 6)).not.toBe(original);
    const external = { nativeOwnership: "external" } as const;
    const pending = await observeRequest("runtime", 1, 5, external);
    expect(await observeRequest("replacement", 2, 6, external)).toBe(pending);
    expect(await observeRequest("replacement", 2, 6, { ...external, callId: "new-call" })).not.toBe(pending);
    expect(await observeRequest("replacement", 2, 6, { ...external, nativeNamespace: "other-endpoint" })).not.toBe(pending);
    const add = { type: "add", content: "hello" } as const;
    const paths = await observeRequest("runtime", 1, 5, { ...external, fileChanges: { z: add, ["__proto__"]: add } });
    expect(await observeRequest("replacement", 2, 6, { ...external, fileChanges: { ["__proto__"]: add, z: add } })).toBe(paths);
    expect(await observeRequest("replacement", 2, 6, { ...external, fileChanges: { z: add } })).not.toBe(paths);
  });

  it.each([1, 2, 3, 4, 5])("rejects retained protocol %s before dispatching work", async protocolVersion => {
    const f = fixture();
    const snapshot = await f.connect();
    vi.spyOn(f.host, "attach").mockResolvedValue({ ...snapshot, protocolVersion: protocolVersion as typeof snapshot.protocolVersion });
    const remote = new CodexRuntimeClient({ connection: f.host, authority, receipts: sink });
    await expect(remote.start()).rejects.toThrow("codex_runtime_protocol_mismatch");
    expect(remote.client.lifecycleSnapshot().state).not.toBe("ready");
    expect(f.dispatch).not.toHaveBeenCalled();
    await remote.close();
  });

  it.each(["thread/archive", "thread/unarchive"] as const)("retains the %s outcome and invalidates native session metadata after success", async method => {
    const f = fixture();
    await f.connect();
    const invalidate = vi.spyOn(CodexRuntimeSessions.prototype, "invalidateArchivedThread");
    try {
      const pending = await f.host.submit(authority, { ...request, method, params: { threadId: "thread" } });
      expect(pending.status).toBe("pending");
      expect(invalidate).not.toHaveBeenCalled();
      f.settle({ result: method === "thread/archive" ? {} : { thread: resumed().thread }, generation: 1, inboundSequence: 1 });
      await vi.waitFor(() => expect(f.host.readRetainedOutcome(request.operationId)).toMatchObject({ status: "completed", method }));
      expect(invalidate).toHaveBeenCalledExactlyOnceWith("thread", 1);
      const replacement = { ...authority, controllerId: "replacement" };
      await f.host.detach(authority);
      await f.host.attach(replacement, () => {});
      expect(await f.host.outcome(replacement, request.operationId)).toMatchObject({ status: "completed", method });
      await f.host.acknowledge(replacement, request.operationId);
      expect(f.host.retainedOutcomeReferences()).toEqual([]);
    } finally { invalidate.mockRestore(); f.host.dispose(); }
  });

  it("invalidates retained native authority after an uncertain archive failure", async () => {
    const f = fixture();
    await f.connect();
    const invalidate = vi.spyOn(CodexRuntimeSessions.prototype, "invalidateArchivedThread");
    f.dispatch.mockRejectedValueOnce(new Error("native_archive_outcome_unknown"));
    try {
      await f.host.submit(authority, { ...request, method: "thread/archive", params: { threadId: "thread" } });
      await vi.waitFor(() => expect(f.host.readRetainedOutcome(request.operationId)).toMatchObject({
        status: "failed", failure: { delivery: "sent_outcome_unknown" },
      }));
      expect(invalidate).toHaveBeenCalledExactlyOnceWith("thread", 1);
    } finally { invalidate.mockRestore(); f.host.dispose(); }
  });

  it("carries archive and restore through the remote client without leaking retained receipts", async () => {
    const f = fixture();
    const remote = new CodexRuntimeClient({ connection: f.host, authority, receipts: sink });
    try {
      await remote.start();
      f.dispatch.mockResolvedValue({ result: {}, generation: 1, inboundSequence: 1 });
      await expect(remote.client.requestWithReceipt(codexRuntimeMethod("thread/archive"), { threadId: "thread" },
        { timeoutMilliseconds: 1_000 })).resolves.toMatchObject({ result: {}, generation: 1 });
      await remote.drainAcknowledgements();
      f.dispatch.mockResolvedValue({ result: { thread: resumed().thread }, generation: 1, inboundSequence: 2 });
      await expect(remote.client.requestWithReceipt(codexRuntimeMethod("thread/unarchive"), { threadId: "thread" },
        { timeoutMilliseconds: 1_000 })).resolves.toMatchObject({ result: { thread: { id: "thread" } }, generation: 1 });
      await remote.drainAcknowledgements();
      expect(f.host.retainedOutcomeReferences()).toEqual([]);
    } finally { await remote.close(); f.host.dispose(); }
  });

  it("invalidates the retained configuration only after native unsubscribe succeeds", async () => {
    const f = fixture();
    await f.connect();
    const invalidate = vi.spyOn(CodexRuntimeSessions.prototype, "unsubscribe");
    try {
      await f.host.submit(authority, { ...request, method: "thread/unsubscribe", params: { threadId: "thread" } });
      expect(invalidate).not.toHaveBeenCalled();
      f.settle({ result: { status: "unsubscribed" }, generation: 1, inboundSequence: 1 });
      await vi.waitFor(() => expect(f.host.readRetainedOutcome(request.operationId).status).toBe("completed"));
      expect(invalidate).toHaveBeenCalledExactlyOnceWith("thread", 1);
      await f.host.acknowledge(authority, request.operationId);
    } finally { invalidate.mockRestore(); }
  });

  it("reports a refused resume tracker allocation as not sent without dispatching native work", async () => {
    const f = fixture();
    await f.connect();
    const tracker = vi.spyOn(CodexRuntimeSessions.prototype, "trackResume").mockImplementationOnce(() => {
      throw new Error("codex_runtime_resume_already_pending");
    });
    try {
      await f.host.submit(authority, { ...request, method: "thread/resume", params: { threadId: "thread", excludeTurns: true } });
      await vi.waitFor(() => expect(f.host.readRetainedOutcome(request.operationId)).toMatchObject({ status: "failed", method: "thread/resume",
        failure: { kind: "delivery", code: "codex_runtime_resume_already_pending", delivery: "not_sent", generation: 1, method: "thread/resume" } }));
      expect(f.dispatch).not.toHaveBeenCalled();
      await f.host.acknowledge(authority, request.operationId);
    } finally { tracker.mockRestore(); }
  });

  it("remaps only the generation of a replayed item start delivered before its resume outcome", async () => {
    const f = fixture();
    const recordOutcome = vi.fn(() => "untracked" as const);
    const remote = new CodexRuntimeClient({
      connection: f.host, authority, generationOffset: 41, receipts: { ...sink, recordOutcome },
    });
    const forward = vi.fn();
    const unsubscribe = remote.client.subscribeNotifications(forward);
    try {
      await remote.start();
      const resume = remote.client.requestWithReceipt(codexRuntimeMethod("thread/resume"),
        { threadId: "thread", excludeTurns: true }, { timeoutMilliseconds: 1_000 });
      await vi.waitFor(() => expect(f.dispatch).toHaveBeenCalledOnce());
      const initial = resumed();
      const replay = {
        kind: "decoded_notification", method: "item/started", generation: 1,
        sequence: 11, resumeResponseSequence: 10,
        params: decodeCodexServerNotificationParams("item/started", {
          threadId: "thread", turnId: "turn", startedAtMs: 1, item: { type: "plan", id: "item", text: "" },
        }),
      } as const;
      // Both frames arrive before the host's async continuation records the resume outcome.
      f.settle({ generation: 1, inboundSequence: 10, result: {
        ...initial, thread: { ...initial.thread, status: { type: "active", activeFlags: [] } },
      } });
      f.client.forwardNotification(1, replay);
      await expect(resume).resolves.toMatchObject({ generation: 42, inboundSequence: 10 });
      expect(forward).toHaveBeenCalledExactlyOnceWith({ ...replay, generation: 42 });
      expect(recordOutcome).toHaveBeenCalledOnce();
      expect(forward).toHaveBeenCalledBefore(recordOutcome);
    } finally {
      unsubscribe();
      await remote.close();
      f.host.dispose();
    }
  });

  it("reattaches a replacement controller with settings newer than its retained resume receipt", async () => {
    const f = fixture();
    const initial = resumed();
    await f.connect();
    try {
      await f.host.submit(authority, { ...request, method: "thread/resume", params: { threadId: "thread" } });
      f.settle({ result: initial, generation: 1, inboundSequence: 10 });
      // Both frames arrive before the async resume continuation installs its
      // receipt. The later settings frame must survive that installation.
      f.client.forwardNotification(1, { kind: "decoded_notification", generation: 1, sequence: 11,
        method: "thread/settings/updated", params: decodeCodexServerNotificationParams("thread/settings/updated", {
          threadId: "thread", threadSettings: {
            cwd: "/workspace", approvalPolicy: "never", approvalsReviewer: "user",
            sandboxPolicy: { type: "dangerFullAccess" }, activePermissionProfile: null,
            model: "gpt-5.6", modelProvider: "openai", serviceTier: "default", effort: "high",
            summary: null, collaborationMode: { mode: "default", settings: {
              model: "gpt-5.6", reasoning_effort: "high", developer_instructions: null,
            } }, multiAgentMode: "explicitRequestOnly", personality: null, disabledPluginIds: [],
          },
        }) });
      await vi.waitFor(() => expect(f.host.readRetainedOutcome(request.operationId)).toMatchObject({
        status: "completed", receipt: { inboundSequence: 10, result: { sandbox: { type: "readOnly" } } },
      }));
      await f.host.detach(authority);
      const replacement = { ...authority, controllerId: "replacement" };
      await f.host.attach(replacement, () => {});
      f.dispatch.mockImplementation(async () => ({ result: { thread: initial.thread }, generation: 1, inboundSequence: 12 }));
      expect(await f.host.reattachThread(replacement, "thread", 1_000)).toMatchObject({ result: {
        sandbox: { type: "dangerFullAccess" }, reasoningEffort: "high", activePermissionProfile: null,
      } });
      expect(f.dispatch).toHaveBeenCalledTimes(3);
      await f.host.acknowledge(replacement, request.operationId);
    } finally { f.host.dispose(); }
  });

  it("repairs unknown retained settings through an ordinary native resume", async () => {
    const f = fixture();
    const initial = resumed();
    await f.connect();
    try {
      await f.host.submit(authority, { ...request, method: "thread/resume", params: { threadId: "thread" } });
      f.settle({ result: initial, generation: 1, inboundSequence: 10 });
      await vi.waitFor(() => expect(f.host.readRetainedOutcome(request.operationId).status).toBe("completed"));
      f.client.forwardNotification(1, { kind: "undecodable_notification", generation: 1, sequence: 11,
        method: "thread/settings/updated", nativeThreadId: "thread", code: "codex_rpc_notification_params_undecodable" });
      await f.host.detach(authority);
      const replacement = { ...authority, controllerId: "replacement" };
      await f.host.attach(replacement, () => {});

      await expect(f.host.reattachThread(replacement, "thread", 1_000)).resolves.toBeUndefined();
      expect(f.dispatch).toHaveBeenCalledOnce();
      const current: OfficialCodexClientRequestResult<"thread/resume"> = {
        ...initial, sandbox: { type: "dangerFullAccess" }, activePermissionProfile: null, reasoningEffort: "high",
      };
      f.dispatch.mockResolvedValue({ result: current, generation: 1, inboundSequence: 12 });
      await f.host.submit(replacement, { ...request, operationId: "repair", method: "thread/resume", params: { threadId: "thread" } });
      await vi.waitFor(() => expect(f.host.readRetainedOutcome("repair")).toMatchObject({
        status: "completed", receipt: { result: { sandbox: { type: "dangerFullAccess" } } },
      }));

      f.dispatch.mockResolvedValue({ result: { thread: current.thread }, generation: 1, inboundSequence: 13 });
      await expect(f.host.reattachThread(replacement, "thread", 1_000)).resolves.toMatchObject({ result: {
        sandbox: { type: "dangerFullAccess" }, reasoningEffort: "high", activePermissionProfile: null,
      } });
      expect(f.dispatch).toHaveBeenCalledTimes(4);
      await f.host.acknowledge(replacement, request.operationId);
      await f.host.acknowledge(replacement, "repair");
    } finally { f.host.dispose(); }
  });

  it("uses definitions identity rather than resolved environment values for replay", async () => {
    const f = fixture(); await f.connect();
    const input = { ...request, method: "thread/start" as const,
      params: { config: { shell_environment_policy: { set: { PROVIDER_KEY: "secret-one", SEDES_AGENT_TOOL_SOURCE_CAPABILITY: "generated-one" } } } },
      environmentVariablesFingerprint: "a".repeat(64),
    };
    await f.host.submit(authority, input);
    await f.host.submit(authority, { ...input, params: { config: { shell_environment_policy: { set: { PROVIDER_KEY: "secret-two", SEDES_AGENT_TOOL_SOURCE_CAPABILITY: "generated-two" } } } } });
    await expect(f.host.submit(authority, { ...input, environmentVariablesFingerprint: "b".repeat(64) })).rejects.toThrow("operation_conflict");
    await vi.waitFor(() => expect(f.dispatch).toHaveBeenCalledOnce());
    expect(f.dispatch.mock.calls[0]).toBeDefined();
  });

  it.each(["wake", "detach", "replacement"])("cancels deferred idle retirement on %s before an old read finishes", async action => {
    const f = fixture();
    await f.connect();
    const read = f.host.submit(authority, { ...request, method: "model/list", params: {} });
    const retire = vi.fn(async () => {});
    expect(await f.host.idle(authority, 1, retire)).toBe(false);
    if (action === "wake") f.host.cancelIdle();
    else if (action === "detach") await f.host.detach(authority);
    else await f.host.attach({ ...authority, controllerId: "replacement" }, () => {});
    f.settle({ result: modelResult, generation: 1, inboundSequence: 1 });
    await read;
    expect(retire).not.toHaveBeenCalled();
  });

  it("does not remove a later Stop admission fence when idle cleanup completes", async () => {
    const f = fixture();
    await f.connect();
    let finish!: () => void;
    const idle = f.host.idle(authority, 1, () => new Promise<void>(resolve => { finish = resolve; }));
    f.host.freezeAdmission();
    finish();
    await idle;
    await expect(f.host.submit(authority, request)).rejects.toThrow("draining");
  });

  it("defers an unconfirmed remote eviction without poisoning main's handle cleanup", async () => {
    const f = fixture();
    const failure = new Error("carrier_closed");
    vi.spyOn(f.host, "evictThread").mockRejectedValueOnce(failure);
    const report = vi.fn();
    const lost = vi.fn();
    const remote = new CodexRuntimeClient({ connection: f.host, authority, receipts: sink, onIdleReleaseError: report, onAttachmentFailure: lost });
    await remote.start();
    await expect(remote.client.persistentSessions!.detachThread("thread", 1, true)).resolves.toBeUndefined();
    expect(report).toHaveBeenCalledWith(failure);
    expect(lost).toHaveBeenCalledOnce();
    await remote.close();
  });

  it("keeps in-flight reads and retained outcomes alive during an idle release", async () => {
    const f = fixture();
    await f.connect();
    const retire = vi.fn(async () => { f.client.updateLifecycle({ state: "idle", generation: 1 }); });
    const read = f.host.submit(authority, { ...request, method: "model/list", params: {} });
    await expect(f.host.idle(authority, 1, retire)).resolves.toBe(false);
    await f.host.submit(authority, { ...request, operationId: "mutation" });
    f.settle({ result: modelResult, generation: 1, inboundSequence: 1 });
    await read;
    await vi.waitFor(() => expect(f.host.readRetainedOutcome("mutation").status).toBe("completed"));
    await expect(f.host.idle(authority, 1, retire)).resolves.toBe(false);
    await f.host.acknowledge(authority, "mutation");
    await expect(f.host.idle(authority, 1, retire)).resolves.toBe(true);
    expect(retire).toHaveBeenCalledTimes(1);
    await f.host.detach(authority);
    await expect(f.host.idle(authority, 1, retire)).rejects.toThrow("controller_stale");
  });

  it("emits an eviction only for deliberate idle handle cleanup", async () => {
    const f = fixture();
    const evict = vi.spyOn(f.host, "evictThread");
    const remote = new CodexRuntimeClient({ connection: f.host, authority, receipts: sink });
    await remote.start();
    await remote.client.persistentSessions!.detachThread("thread", 1);
    expect(evict).not.toHaveBeenCalled();
    await remote.client.persistentSessions!.detachThread("thread", 1, true);
    expect(evict).toHaveBeenCalledWith(authority, "thread", 1);
    await remote.close();
    expect(evict).toHaveBeenCalledTimes(1);
  });

  it("force interruption settles sent and queued work distinctly and rejects unanswered requests", async () => {
    const f = fixture();
    await f.connect();
    for (let index = 0; index < 5; index++) await f.host.submit(authority, { ...request, operationId: `stopped_${index}` });
    expect(f.dispatch).toHaveBeenCalledTimes(4);
    const handler = f.host.serverRequests.handlersForGeneration(1)["item/tool/requestUserInput"]!;
    const response = Promise.resolve(handler({
      generation: 1, sequence: 1, id: "request", method: "item/tool/requestUserInput",
      params: decodeCodexServerRequestParams("item/tool/requestUserInput", {
        threadId: "thread", turnId: "turn", itemId: "item", questions: [], isBlocking: true,
      }),
      signal: new AbortController().signal,
    }));
    const assertion = expect(response).rejects.toThrow("operator_stopped");
    f.host.abandonPendingWork();
    await assertion;
    for (let index = 0; index < 5; index++) expect(f.host.readRetainedOutcome(`stopped_${index}`)).toMatchObject({ status: "failed",
      failure: { kind: "delivery", delivery: index < 4 ? "sent_outcome_unknown" : "not_sent" } });
    f.host.restoreAdmission();
    await expect(f.host.submit(authority, { ...request, operationId: "late" })).rejects.toThrow("draining");
    f.settle({ result: {}, generation: 1, inboundSequence: 2 });
    await vi.waitFor(() => expect(f.host.pendingInteractionCount()).toBe(0));
    expect(f.dispatch).toHaveBeenCalledTimes(4);
    expect(f.host.readRetainedOutcome("stopped_0")).toMatchObject({ status: "failed", failure: { delivery: "sent_outcome_unknown" } });
  });
  it("uses a free mutation slot while another call remains slow", async () => {
    const method = "thread/name/set" as const;
    const f = fixture();
    let releaseFirst!: (value: CodexRpcRequestReceipt<unknown>) => void;
    f.dispatch.mockImplementationOnce(async () => await new Promise(resolve => { releaseFirst = resolve; }));
    await f.connect();
    const calls = Array.from({ length: 5 }, (_, index) => f.host.submit(authority, {
      ...request, operationId: `parallel_${index}`, method,
      params: request.params,
    }));
    await vi.waitFor(() => expect(f.dispatch).toHaveBeenCalledTimes(4));
    const receipt = { result: {}, generation: 1, inboundSequence: 2 };
    f.settle(receipt);
    try {
      // Request five must use a newly free slot, even while request one is
      // unresolved. Fixed round-robin promise lanes would leave it blocked.
      await vi.waitFor(() => expect(f.dispatch).toHaveBeenCalledTimes(5));
    } finally {
      releaseFirst(receipt);
      await Promise.all(calls);
    }
  });

  it("accounts for actual mutation data while bounding concurrent native dispatch", async () => {
    const f = fixture();
    await f.connect();
    // The former 128 MiB reservation rejected request five, despite each
    // request needing only a few bytes of retained state.
    for (let index = 0; index < 12; index++) {
      await expect(f.host.submit(authority, { ...request, operationId: `mutation_${index}` })).resolves.toMatchObject({ status: "pending" });
    }
    expect(f.dispatch).toHaveBeenCalledTimes(4);
    expect(f.host.pendingOutcomeCount()).toBe(12);
    await f.host.detach(authority);
    f.settle({ result: {}, generation: 1, inboundSequence: 2 });
    await vi.waitFor(() => expect(f.dispatch).toHaveBeenCalledTimes(12));
    const replacement = { ...authority, controllerId: "replacement" };
    const snapshot = await f.host.attach(replacement, () => {});
    expect(snapshot.outcomes).toHaveLength(12);
    expect(snapshot.outcomes.every(outcome => outcome.status === "completed")).toBe(true);
    for (const outcome of snapshot.outcomes) await f.host.acknowledge(replacement, outcome.operationId);
    expect(f.host.pendingOutcomeCount()).toBe(0);
  });

  it("dispatches overlapping reads without filling mutation receipts or waiting for acknowledgements", async () => {
    const f = fixture();
    const record = vi.fn(() => "untracked" as const);
    const acknowledge = vi.spyOn(f.host, "acknowledge");
    const remote = new CodexRuntimeClient({ connection: f.host, authority, receipts: { ...sink, recordOutcome: record } });
    await remote.start();
    const reads = Array.from({ length: 12 }, () => remote.client.requestWithReceipt(codexRuntimeMethod("model/list"), { limit: 10 }, { timeoutMilliseconds: 1000 }));
    await vi.waitFor(() => expect(f.dispatch).toHaveBeenCalledTimes(12));
    expect(f.host.pendingOutcomeCount()).toBe(0);
    f.settle({ result: modelResult, generation: 1, inboundSequence: 2 });
    await expect(Promise.all(reads)).resolves.toHaveLength(12);
    expect(f.dispatch).toHaveBeenCalledTimes(12);
    expect(record).not.toHaveBeenCalled();
    expect(acknowledge).not.toHaveBeenCalled();
    expect(f.host.pendingOutcomeCount()).toBe(0);
    await remote.close();
  });

  it("carries account quota reads without mutation receipts or acknowledgements", async () => {
    const f = fixture();
    const record = vi.fn(() => "untracked" as const);
    const acknowledge = vi.spyOn(f.host, "acknowledge");
    const remote = new CodexRuntimeClient({ connection: f.host, authority, receipts: { ...sink, recordOutcome: record } });
    try {
      await remote.start();
      const result = codexAccountUsageResult();
      f.dispatch.mockResolvedValue({ result, generation: 1, inboundSequence: 2 });
      await expect(remote.client.request(codexRuntimeMethod("account/rateLimits/read"),
        { excludeResetCreditDetails: true }, { timeoutMilliseconds: 1_000 })).resolves.toEqual(result);
      expect(record).not.toHaveBeenCalled();
      expect(acknowledge).not.toHaveBeenCalled();
      expect(f.host.retainedOutcomeReferences()).toEqual([]);
    } finally { await remote.close(); f.host.dispose(); }
  });

  it("returns a metadata read while four unrelated native reads remain slow", async () => {
    const f = fixture();
    let releaseSlow!: (receipt: CodexRpcRequestReceipt<unknown>) => void;
    const slow = new Promise<CodexRpcRequestReceipt<unknown>>(resolve => { releaseSlow = resolve; });
    const receipt = { result: modelResult, generation: 1, inboundSequence: 2 };
    f.dispatch.mockResolvedValue(receipt);
    for (let index = 0; index < 4; index++) f.dispatch.mockImplementationOnce(async () => await slow);
    await f.connect();
    const reads = Array.from({ length: 4 }, (_, index) => f.host.submit(authority, {
      ...request, operationId: `slow_${index}`, method: "model/list", params: { limit: 10 },
    }));
    try {
      await expect(f.host.submit(authority, { ...request, operationId: "fast", method: "model/list", params: { limit: 10 } })).resolves.toMatchObject({ status: "completed" });
      expect(f.dispatch).toHaveBeenCalledTimes(5);
      expect(f.host.pendingOutcomeCount()).toBe(0);
    } finally {
      releaseSlow(receipt);
      await Promise.all(reads);
    }
  });

  it("returns a durably recorded mutation while its carrier acknowledgement is delayed", async () => {
    const f = fixture();
    let releaseAck!: () => void;
    const delayed = new Promise<void>(resolve => { releaseAck = resolve; });
    const originalAck = f.host.acknowledge.bind(f.host);
    vi.spyOn(f.host, "acknowledge").mockImplementation(async (...args) => { await delayed; await originalAck(...args); });
    const record = vi.fn(() => "untracked" as const);
    const remote = new CodexRuntimeClient({ connection: f.host, authority, receipts: { ...sink, recordOutcome: record } });
    await remote.start();
    const result = remote.client.requestWithReceipt(codexRuntimeMethod("thread/name/set"), request.params, { timeoutMilliseconds: 1000 });
    f.settle({ result: {}, generation: 1, inboundSequence: 2 });
    await expect(result).resolves.toMatchObject({ generation: 1, inboundSequence: 2 });
    expect(record).toHaveBeenCalledOnce();
    expect(f.host.pendingOutcomeCount()).toBe(1);
    releaseAck();
    await vi.waitFor(() => expect(f.host.pendingOutcomeCount()).toBe(0));
    await remote.close();
  });

  it("continues admitted work after detach, retains its outcome and never submits a duplicate", async () => {
    const f = fixture();
    await f.connect();
    await expect(f.host.submit(authority, request)).resolves.toMatchObject({ status: "pending" });
    await f.host.detach(authority);
    f.settle({ result: {}, generation: 1, inboundSequence: 7 });
    await vi.waitFor(() => expect(f.host.unsettledCount()).toBe(1));
    const replacement = { ...authority, controllerId: "2" };
    await f.host.attach(replacement, event => f.events.push(event));
    await vi.waitFor(async () => { await expect(f.host.outcome(replacement, "operation")).resolves.toMatchObject({ status: "completed", receipt: { inboundSequence: 7 } }); });
    await f.host.submit(replacement, request);
    expect(f.dispatch).toHaveBeenCalledTimes(1);
    await f.host.acknowledge(replacement, "operation");
    expect(f.host.unsettledCount()).toBe(0);
    await expect(f.host.submit(replacement, request)).rejects.toMatchObject({ delivery: "sent_outcome_unknown" });
    expect(f.dispatch).toHaveBeenCalledTimes(1);
  });

  it("denies every scope axis, stale controllers and conflicting operation replay", async () => {
    const f = fixture(); await f.connect();
    for (const field of ["tenantId", "principalId", "executionEnvironmentId", "backendInstanceId"] as const) {
      await expect(f.host.attach({ ...authority, scope: { ...scope, [field]: "other" } }, () => {})).rejects.toThrow("scope_denied");
    }
    await f.host.submit(authority, request);
    await expect(f.host.submit(authority, { ...request, params: { threadId: "thread", name: "changed" } })).rejects.toThrow("operation_conflict");
    await f.host.attach({ ...authority, controllerId: "2" }, () => {});
    await expect(f.host.acknowledge(authority, request.operationId)).rejects.toThrow("controller_stale");
    await expect(f.host.respond(authority, { generation: 1, requestId: "x", result: {} })).rejects.toThrow("controller_stale");
  });

  it("keeps approvals pending without upstream, replays on attach and rejects conflicting responses", async () => {
    const f = fixture(); await f.connect();
    const controller = new AbortController();
    const params = decodeCodexServerRequestParams("item/tool/requestUserInput", { threadId: "thread", turnId: "turn", itemId: "item", questions: [], isBlocking: true });
    const incoming = { generation: 1, sequence: 9, id: "approval", method: "item/tool/requestUserInput", params, signal: controller.signal } as const;
    const handler = f.host.serverRequests.handlersForGeneration(1)[incoming.method]!;
    const response = handler(incoming);
    await f.host.detach(authority);
    const replacement = { ...authority, controllerId: "2" };
    const snapshot = await f.host.attach(replacement, () => {});
    expect(snapshot.pendingRequests).toHaveLength(1);
    await f.host.respond(replacement, { generation: 1, requestId: "approval", result: { answers: {} } });
    await expect(response).resolves.toEqual({ answers: {} });
    await f.host.respond(replacement, { generation: 1, requestId: "approval", result: { answers: {} } });
    await expect(f.host.respond(replacement, { generation: 1, requestId: "approval", result: { answers: { one: { answers: ["yes"] } } } })).rejects.toThrow("response_conflict");
  });

  it("preserves provider expiration while disconnected", async () => {
    const f = fixture(); await f.connect();
    const controller = new AbortController();
    const handler = f.host.serverRequests.handlersForGeneration(1)["item/tool/requestUserInput"]!;
    const response = Promise.resolve(handler({
      generation: 1, sequence: 1, id: "request", method: "item/tool/requestUserInput",
      params: decodeCodexServerRequestParams("item/tool/requestUserInput", {
        threadId: "thread", turnId: "turn", itemId: "item", questions: [], isBlocking: true,
      }),
      signal: controller.signal,
    }));
    const assertion = expect(response).rejects.toThrow("request_expired");
    await f.host.detach(authority); controller.abort(); await assertion;
    const snapshot = await f.host.attach({ ...authority, controllerId: "2" }, () => {});
    expect(snapshot.pendingRequests).toHaveLength(0);
  });

  it("presents the existing facade and acknowledges only after its outcome sink accepts delivery", async () => {
    const f = fixture();
    const record = vi.fn(() => "untracked" as const);
    const remote = new CodexRuntimeClient({ connection: f.host, authority, receipts: { ...sink, recordOutcome: record } });
    await remote.start();
    const result = remote.client.requestWithReceipt(codexRuntimeMethod("thread/name/set"), { threadId: "thread", name: "name" }, { timeoutMilliseconds: 1000 });
    f.settle({ result: {}, generation: 1, inboundSequence: 2 });
    await expect(result).resolves.toEqual({ result: {}, generation: 1, inboundSequence: 2 });
    expect(record).toHaveBeenCalled();
    expect(f.host.unsettledCount()).toBe(0);
    await remote.close();
    expect(f.client.lifecycleSnapshot().state).toBe("ready");
  });

  it("retains the authoritative host result when durable receipt storage fails", async () => {
    const f = fixture();
    const failed = vi.fn();
    const remote = new CodexRuntimeClient({ connection: f.host, authority,
      receipts: { ...sink, recordOutcome: () => { throw new Error("database_full"); } },
      onAttachmentFailure: failed,
    });
    await remote.start();
    const result = remote.client.requestWithReceipt(codexRuntimeMethod("thread/name/set"), { threadId: "thread", name: "name" }, { timeoutMilliseconds: 1000 });
    const rejected = expect(result).rejects.toMatchObject({ delivery: "sent_outcome_unknown" });
    f.settle({ result: {}, generation: 1, inboundSequence: 3 });
    await rejected;
    expect(failed).toHaveBeenCalledOnce();
    expect(f.host.pendingOutcomeCount()).toBe(1);
    expect(f.client.lifecycleSnapshot().state).toBe("ready");
    const replacement = await f.host.attach({ ...authority, controllerId: "2" }, () => {});
    expect(replacement.outcomes).toMatchObject([{ status: "completed" }]);
    await remote.close();
  });
});
