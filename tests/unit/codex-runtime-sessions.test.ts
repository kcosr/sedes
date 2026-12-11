import { describe, expect, it, vi } from "vitest";
import { CodexRuntimeSessions } from "../../src/server/backends/codex/runtime/codex-runtime-sessions.js";
import { CodexRpcRemoteError } from "../../src/server/backends/codex/rpc/errors.js";
import { CodexSharedClientFacade } from "../../src/server/backends/codex/codex-client-facade.js";
import { codexRuntimeMethod } from "../../src/server/backends/codex/runtime/codex-runtime-protocol.js";
import type { OfficialCodexServerNotificationParams } from "../../src/server/provider-protocol/bindings/codex-app-server/codex-app-server-binding.js";

function thread(id = "thread", active = false) {
  return {
    id, extra: {}, sessionId: "session", forkedFromId: null, parentThreadId: null,
    preview: "A thread", ephemeral: false, section: null, sectionEnteredAt: null,
    projectId: null, historyMode: "legacy", modelProvider: "openai", model: null,
    reasoningEffort: null, createdAt: 1_700_000_000, updatedAt: 1_700_000_100,
    recencyAt: 1_700_000_100, status: active ? { type: "active", activeFlags: [] } : { type: "idle" },
    path: "/provider/rollout.jsonl", cwd: "/workspace", cliVersion: "0.153.0",
    source: "appServer", canAcceptDirectInput: true, threadSource: null,
    agentNickname: null, agentRole: null, gitInfo: null, name: "Fixture", turns: [],
  };
}
function resumed() {
  return codexRuntimeMethod("thread/resume").decodeResult({
    thread: thread(), model: "gpt-5.6", modelProvider: "openai", serviceTier: "default",
    cwd: "/workspace", runtimeWorkspaceRoots: ["/workspace"], instructionSources: [],
    approvalPolicy: "never", approvalsReviewer: "user", sandbox: { type: "readOnly", networkAccess: false },
    activePermissionProfile: { id: ":read-only", extends: null }, reasoningEffort: "low",
    multiAgentMode: "explicitRequestOnly", initialTurnsPage: null, turnsBackwardsCursor: null, itemsBackwardsCursor: null,
  });
}
function resumedWithActiveHead(turnId: string) {
  return {
    ...resumed(), thread: { ...thread("thread", true), turns: [{
      id: turnId, clientTurnId: null, rootTurnId: turnId, items: [], itemsView: "full", status: "inProgress",
      startedAt: null, completedAt: null, durationMs: null, error: null,
    }] },
  };
}
function updatedSettings(): OfficialCodexServerNotificationParams<"thread/settings/updated"> {
  return {
    threadId: "thread",
    threadSettings: {
      environments: null,
      cwd: "/workspace", approvalPolicy: "never", approvalsReviewer: "user",
      sandboxPolicy: { type: "dangerFullAccess" }, activePermissionProfile: null,
      model: "gpt-5.6", modelProvider: "openai", serviceTier: "default", effort: "high",
      summary: null, collaborationMode: { mode: "default", settings: {
        model: "gpt-5.6", reasoning_effort: "high", developer_instructions: null,
      } }, multiAgentMode: "explicitRequestOnly", personality: null, disabledPluginIds: [],
    },
  };
}
function fixture(answer: (method: string, params: Record<string, unknown>) => unknown) {
  let sequence = 0;
  const request = vi.fn(async (method, params) => ({ result: method.decodeResult(answer(method.method, params)), generation: 1, inboundSequence: ++sequence }));
  const client = new CodexSharedClientFacade({
    current: () => ({ generation: 1, request: async () => undefined as never, requestWithReceipt: request }),
    latestGeneration: () => 1, retireGeneration: async () => {},
  });
  client.updateLifecycle({ state: "ready", generation: 1 });
  return { sessions: new CodexRuntimeSessions(client), request, client };
}

describe("persistent Codex native session recovery", () => {
  it.each([false, true])("refreshes inventory of a goals-disabled app-server with active work %s", async active => {
    const f = fixture(method => {
      if (method === "thread/loaded/list") return { data: ["thread"], nextCursor: null };
      if (method === "thread/read") return { thread: thread("thread", active) };
      if (method === "thread/goal/get") throw new CodexRpcRemoteError({ method, generation: 1, code: -32600, message: "goals feature is disabled" });
      throw new Error(`unexpected_fixture_method:${method}`);
    });
    await f.sessions.refreshActivity();
    expect(f.sessions.activity()).toBe(active ? "active" : "idle");
  });

  it("invalidates an archived session and an earlier pending resume without affecting siblings", async () => {
    const f = fixture((_method, params) => ({ thread: thread(String(params.threadId)) }));
    f.sessions.observeResult("thread/resume", resumed(), 1);
    f.sessions.observeResult("thread/resume", { ...resumed(), thread: thread("sibling") }, 1);
    const pending = f.sessions.trackResume("thread", 1);
    f.sessions.invalidateArchivedThread("thread", 1);
    pending.apply({ result: resumed(), generation: 1, inboundSequence: 1 });
    pending.close();
    expect(f.sessions.hasCurrent("thread")).toBe(false);
    expect(await f.sessions.reattach("thread", { timeoutMilliseconds: 1_000 })).toBeUndefined();
    expect(f.sessions.hasCurrent("sibling")).toBe(true);
  });

  it.each(["thread/archived", "thread/unarchived"] as const)("drops retained configuration on native %s", method => {
    const f = fixture(() => ({}));
    f.sessions.observeResult("thread/resume", resumed(), 1);
    const pending = f.sessions.trackResume("thread", 1);
    f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence: 11, method, params: { threadId: "thread" } });
    pending.apply({ result: resumed(), generation: 1, inboundSequence: 10 });
    pending.close();
    expect(f.sessions.hasCurrent("thread")).toBe(false);
  });

  it("requires native resume after unsubscribe without invalidating a sibling session", async () => {
    const f = fixture((_method, params) => ({ thread: thread(String(params.threadId)) }));
    f.sessions.observeResult("thread/resume", resumed(), 1);
    f.sessions.observeResult("thread/resume", { ...resumed(), thread: thread("sibling") }, 1);
    f.sessions.evict("thread", 1);
    f.sessions.unsubscribe("thread", 1);
    expect(await f.sessions.reattach("thread", { timeoutMilliseconds: 1_000 })).toBeUndefined();
    expect(f.request).not.toHaveBeenCalled();
    expect((await f.sessions.reattach("sibling", { timeoutMilliseconds: 1_000 }))?.result.thread.id).toBe("sibling");
  });

  it("does not discard current subscription metadata for an older unsubscribe", () => {
    const f = fixture(() => ({}));
    f.sessions.observeResult("thread/resume", resumed(), 1);
    f.sessions.unsubscribe("thread", 0);
    expect(f.sessions.hasCurrent("thread")).toBe(true);
  });

  it.each(["turn/started", "turn/completed"] as const)("applies newer %s evidence after an in-flight resume response", method => {
    const f = fixture(() => ({}));
    const pending = f.sessions.trackResume("thread", 1);
    f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence: 11,
      method, params: { threadId: "thread", turn: { id: "newer-turn" } } });
    pending.apply({ result: { ...resumed(), thread: thread("thread", method === "turn/completed") }, generation: 1, inboundSequence: 10 });
    pending.close();
    f.sessions.evict("thread", 1);
    expect(f.sessions.canIdle()).toBe(method === "turn/completed");
  });

  it.each(["retained", "pending-resume", "resume-head"] as const)("preserves the exact newer turn in %s across late completion and idle hints", async source => {
    const f = fixture(method => { expect(method).toBe("turn/interrupt"); return {}; });
    if (source === "retained") f.sessions.observeResult("thread/resume", resumed(), 1);
    const pending = source === "retained" ? undefined : f.sessions.trackResume("thread", 1);
    const notifyTurn = (method: "turn/started" | "turn/completed", id: string, sequence: number) =>
      f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence,
        method, params: { threadId: "thread", turn: { id } } });
    if (source !== "resume-head") {
      notifyTurn("turn/started", "older", 11);
      notifyTurn("turn/started", "newer", 12);
    }
    for (const [sequence, status] of [[13, { type: "active", activeFlags: [] }], [14, { type: "idle" }]] as const) {
      f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence,
        method: "thread/status/changed", params: { threadId: "thread", status } });
    }
    notifyTurn("turn/completed", "older", 15);
    const result = source === "resume-head"
      ? resumedWithActiveHead("newer")
      : resumed();
    pending?.apply({ result, generation: 1, inboundSequence: 10 });
    pending?.close();
    f.sessions.evict("thread", 1);
    expect(f.sessions.canIdle()).toBe(false);

    await f.sessions.interruptKnownActiveTurns();
    if (source === "resume-head") expect(f.request).not.toHaveBeenCalled();
    else expect(f.request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ method: "turn/interrupt" }),
      { threadId: "thread", turnId: "newer" }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    notifyTurn("turn/completed", "newer", 16);
    expect(f.sessions.canIdle()).toBe(true);
  });

  it.each([{ type: "idle" }, { type: "active", activeFlags: [] }] as const)(
    "keeps the exact turn from a resume receipt after a buffered $type hint and a later unrelated completion",
    status => {
      const f = fixture(() => ({}));
      const pending = f.sessions.trackResume("thread", 1);
      f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence: 11,
        method: "thread/status/changed", params: { threadId: "thread", status } });
      pending.apply({ result: resumedWithActiveHead("newer"), generation: 1, inboundSequence: 10 });
      pending.close();
      f.sessions.evict("thread", 1);
      expect(f.sessions.canIdle()).toBe(false);

      const notifyCompletion = (id: string, sequence: number) => f.sessions.observeNotification({
        kind: "decoded_notification", generation: 1, sequence,
        method: "turn/completed", params: { threadId: "thread", turn: { id } },
      });
      notifyCompletion("older", 12);
      expect(f.sessions.canIdle()).toBe(false);
      notifyCompletion("newer", 13);
      expect(f.sessions.canIdle()).toBe(true);
    },
  );

  it.each([9, 11].flatMap(completionSequence =>
    [false, true].map(bufferIdle => ({ completionSequence, bufferIdle })),
  ))("keeps the exact resume turn after completion $completionSequence and buffered idle=$bufferIdle", ({
    completionSequence, bufferIdle,
  }) => {
    const f = fixture(() => ({}));
    const pending = f.sessions.trackResume("thread", 1);
    const complete = (id: string, sequence: number) => f.sessions.observeNotification({
      kind: "decoded_notification", generation: 1, sequence,
      method: "turn/completed", params: { threadId: "thread", turn: { id } },
    });
    complete("older", completionSequence);
    f.sessions.observeNotification({
      kind: "decoded_notification", generation: 1, sequence: 12,
      method: "thread/status/changed", params: { threadId: "thread", status: { type: "active", activeFlags: [] } },
    });
    if (bufferIdle) f.sessions.observeNotification({
      kind: "decoded_notification", generation: 1, sequence: 13,
      method: "thread/status/changed", params: { threadId: "thread", status: { type: "idle" } },
    });
    pending.apply({ result: resumedWithActiveHead("newer"), generation: 1, inboundSequence: 10 });
    pending.close();
    f.sessions.evict("thread", 1);
    expect(f.sessions.canIdle()).toBe(false);

    complete("unrelated", 14);
    expect(f.sessions.canIdle()).toBe(false);
    complete("newer", 15);
    expect(f.sessions.canIdle()).toBe(true);
  });

  it("preserves matching terminal proof when a buffered idle hint follows it", () => {
    const f = fixture(() => ({}));
    const pending = f.sessions.trackResume("thread", 1);
    f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence: 11,
      method: "turn/completed", params: { threadId: "thread", turn: { id: "newer" } } });
    f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence: 12,
      method: "thread/status/changed", params: { threadId: "thread", status: { type: "idle" } } });
    pending.apply({ result: resumedWithActiveHead("newer"), generation: 1, inboundSequence: 10 });
    pending.close();
    f.sessions.evict("thread", 1);
    expect(f.sessions.canIdle()).toBe(true);
  });

  it("does not override a resume response with older activity or a stale generation", () => {
    const f = fixture(() => ({}));
    const pending = f.sessions.trackResume("thread", 1);
    f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence: 9,
      method: "turn/completed", params: { threadId: "thread", turn: { id: "old-turn" } } });
    pending.apply({ result: { ...resumed(), thread: thread("thread", true) }, generation: 1, inboundSequence: 10 });
    pending.close();
    f.sessions.evict("thread", 1);
    expect(f.sessions.canIdle()).toBe(false);
    const stale = f.sessions.trackResume("stale", 1);
    f.client.updateLifecycle({ state: "ready", generation: 2 });
    f.sessions.invalidate();
    stale.apply({ result: { ...resumed(), thread: thread("stale", true) }, generation: 1, inboundSequence: 12 });
    stale.close();
    expect(f.sessions.hasCurrent("stale")).toBe(false);
    const fresh = f.sessions.trackResume("stale", 2);
    fresh.close();
  });

  it.each([false, true])("retains newer settings across a pending resume with an existing session: %s", async existing => {
    const f = fixture(() => ({ thread: thread() }));
    if (existing) f.sessions.observeResult("thread/resume", resumed(), 1);
    const pending = f.sessions.trackResume("thread", 1);
    f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence: 11,
      method: "thread/settings/updated", params: updatedSettings() });
    pending.apply({ result: resumed(), generation: 1, inboundSequence: 10 });
    pending.close();

    expect((await f.sessions.reattach("thread", { timeoutMilliseconds: 1_000 }))?.result).toMatchObject({
      sandbox: { type: "dangerFullAccess" }, reasoningEffort: "high", activePermissionProfile: null,
    });
    expect(f.request.mock.calls.map(([method]) => method.method)).toEqual(["thread/read", "thread/read"]);
  });

  it.each([
    { generation: 1, sequence: 9, threadId: "thread" },
    { generation: 1, sequence: 10, threadId: "thread" },
    { generation: 2, sequence: 11, threadId: "thread" },
    { generation: 1, sequence: 11, threadId: "sibling" },
  ])("does not import unrelated settings over a resume: $generation/$sequence/$threadId", async evidence => {
    const f = fixture(() => ({ thread: thread() }));
    const pending = f.sessions.trackResume("thread", 1);
    f.sessions.observeNotification({ kind: "decoded_notification", generation: evidence.generation, sequence: evidence.sequence,
      method: "thread/settings/updated", params: { ...updatedSettings(), threadId: evidence.threadId } });
    pending.apply({ result: resumed(), generation: 1, inboundSequence: 10 });
    pending.close();

    expect((await f.sessions.reattach("thread", { timeoutMilliseconds: 1_000 }))?.result).toMatchObject({
      sandbox: { type: "readOnly", networkAccess: false }, reasoningEffort: "low",
    });
  });

  it("keeps the latest settings notification while resume application is pending", async () => {
    const f = fixture(() => ({ thread: thread() }));
    const pending = f.sessions.trackResume("thread", 1);
    f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence: 12,
      method: "thread/settings/updated", params: updatedSettings() });
    const older = updatedSettings();
    f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence: 11,
      method: "thread/settings/updated", params: { ...older, threadSettings: {
        ...older.threadSettings, sandboxPolicy: { type: "readOnly", networkAccess: true }, effort: "medium",
      } } });
    pending.apply({ result: resumed(), generation: 1, inboundSequence: 10 });
    pending.close();

    expect((await f.sessions.reattach("thread", { timeoutMilliseconds: 1_000 }))?.result).toMatchObject({
      sandbox: { type: "dangerFullAccess" }, reasoningEffort: "high",
    });
  });

  it.each([false, true])("requires native resume for unknown settings with an existing session: %s", async existing => {
    const f = fixture(() => ({ thread: thread() }));
    if (existing) f.sessions.observeResult("thread/resume", resumed(), 1);
    const pending = f.sessions.trackResume("thread", 1);
    f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence: 11,
      method: "thread/settings/updated", params: updatedSettings() });
    f.sessions.observeNotification({ kind: "undecodable_notification", generation: 1, sequence: 12,
      method: "thread/settings/updated", nativeThreadId: "thread", code: "codex_rpc_notification_params_undecodable" });
    pending.apply({ result: resumed(), generation: 1, inboundSequence: 10 });
    pending.close();

    await expect(f.sessions.reattach("thread", { timeoutMilliseconds: 1_000 })).resolves.toBeUndefined();
    expect(f.sessions.hasCurrent("thread")).toBe(true);
    f.sessions.evict("thread", 1);
    expect(f.sessions.canIdle()).toBe(false);
    expect(f.request).not.toHaveBeenCalled();
    // Replayed older evidence cannot repair an unknown newer setting.
    f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence: 11,
      method: "thread/settings/updated", params: updatedSettings() });
    await expect(f.sessions.reattach("thread", { timeoutMilliseconds: 1_000 })).resolves.toBeUndefined();
    expect(f.request).not.toHaveBeenCalled();
    f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence: 13,
      method: "thread/settings/updated", params: updatedSettings() });
    expect((await f.sessions.reattach("thread", { timeoutMilliseconds: 1_000 }))?.result.sandbox).toEqual({ type: "dangerFullAccess" });
  });

  it("ignores an unknown settings observation older than the resume receipt", async () => {
    const f = fixture(() => ({ thread: thread() }));
    const pending = f.sessions.trackResume("thread", 1);
    f.sessions.observeNotification({ kind: "undecodable_notification", generation: 1, sequence: 9,
      method: "thread/settings/updated", nativeThreadId: "thread", code: "codex_rpc_notification_params_undecodable" });
    pending.apply({ result: resumed(), generation: 1, inboundSequence: 10 });
    pending.close();
    expect((await f.sessions.reattach("thread", { timeoutMilliseconds: 1_000 }))?.result.sandbox).toEqual({ type: "readOnly", networkAccess: false });
  });

  it.each(["legacy", "paginated"] as const)("requires native resume when settings become unknown during %s reattachment", async historyMode => {
    const f = fixture(method => {
      f.sessions.observeNotification({ kind: "undecodable_notification", generation: 1, sequence: 11,
        method: "thread/settings/updated", nativeThreadId: "thread", code: "codex_rpc_notification_params_undecodable" });
      return method === "thread/read"
        ? { thread: { ...thread(), historyMode } }
        : { data: [], nextCursor: null, backwardsCursor: null };
    });
    f.sessions.observeResult("thread/resume", resumed(), 1);
    await expect(f.sessions.reattach("thread", { timeoutMilliseconds: 1_000 })).resolves.toBeUndefined();
    expect(f.sessions.hasCurrent("thread")).toBe(true);
    f.sessions.evict("thread", 1);
    expect(f.sessions.canIdle()).toBe(false);
  });

  it.each(["invalidate", "close"] as const)("does not restore settings after pending resume %s", action => {
    const f = fixture(() => ({}));
    const pending = f.sessions.trackResume("thread", 1);
    f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence: 11,
      method: "thread/settings/updated", params: updatedSettings() });
    if (action === "invalidate") f.sessions.invalidate();
    else pending.close();
    pending.apply({ result: resumed(), generation: 1, inboundSequence: 10 });
    expect(f.sessions.hasCurrent("thread")).toBe(false);
    pending.close();
  });

  it.each(["thread/closed", "thread/deleted"] as const)("does not resurrect a child after newer settings and %s", method => {
    const f = fixture(() => ({}));
    const pending = f.sessions.trackResume("thread", 1);
    f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence: 11,
      method: "thread/settings/updated", params: updatedSettings() });
    f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence: 12,
      method, params: { threadId: "thread" } });
    pending.apply({ result: { ...resumed(), thread: thread("thread", true) }, generation: 1, inboundSequence: 10 });
    pending.close();
    expect(f.sessions.hasCurrent("thread")).toBe(false);
    expect(f.sessions.canIdle()).toBe(true);
  });

  it("rejects mismatched resume identity before mutating the registry", () => {
    const f = fixture(() => ({}));
    const pending = f.sessions.trackResume("expected", 1);
    expect(() => pending.apply({ result: { ...resumed(), thread: thread("foreign", true) }, generation: 1, inboundSequence: 10 })).toThrow("codex_runtime_session_identity_mismatch");
    pending.close();
    expect(f.sessions.hasCurrent("foreign")).toBe(false);
    expect(f.sessions.hasCurrent("expected")).toBe(false);
    expect(f.sessions.canIdle()).toBe(true);
  });

  it("preserves unknown activity and active goals observed during a resume", () => {
    const f = fixture(() => ({}));
    const pending = f.sessions.trackResume("thread", 1);
    f.sessions.observeNotification({ kind: "undecodable_notification", generation: 1, sequence: 11,
      method: "turn/completed", nativeThreadId: "thread", code: "codex_rpc_notification_params_undecodable" });
    pending.apply({ result: resumed(), generation: 1, inboundSequence: 10 });
    pending.close();
    f.sessions.evict("thread", 1);
    expect(f.sessions.canIdle()).toBe(false);
    const goal = f.sessions.trackResume("thread", 1);
    f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence: 21,
      method: "thread/goal/updated", params: { threadId: "thread", goal: { status: "active" } } });
    goal.apply({ result: resumed(), generation: 1, inboundSequence: 20 });
    goal.close();
    f.sessions.evict("thread", 1);
    expect(f.sessions.canIdle()).toBe(false);
  });

  it("requires every retained thread to be evicted and idle before retiring the shared process", () => {
    const f = fixture(() => ({}));
    f.sessions.observeResult("thread/resume", { ...resumed(), thread: thread("a") }, 1);
    f.sessions.observeResult("thread/resume", { ...resumed(), thread: thread("b") }, 1);
    f.sessions.evict("a", 1);
    expect(f.sessions.canIdle()).toBe(false);
    f.sessions.evict("b", 0);
    expect(f.sessions.canIdle()).toBe(false);
    f.sessions.evict("b", 1);
    expect(f.sessions.canIdle()).toBe(true);
    f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence: 1,
      method: "turn/started", params: { threadId: "b", turn: { id: "turn" } } } as Parameters<typeof f.sessions.observeNotification>[0]);
    expect(f.sessions.canIdle()).toBe(false);
    f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence: 2,
      method: "turn/completed", params: { threadId: "b", turn: { id: "turn" } } } as Parameters<typeof f.sessions.observeNotification>[0]);
    expect(f.sessions.canIdle()).toBe(true);
    f.sessions.observeResult("thread/resume", { ...resumed(), thread: thread("b") }, 1);
    expect(f.sessions.canIdle()).toBe(false);
  });

  it("interrupts only exact current-generation owned turns without querying fresh inventory", async () => {
    const f = fixture(method => { expect(method).toBe("turn/interrupt"); return {}; });
    for (const id of ["active", "idle", "unknown", "old", "finished"]) {
      f.sessions.observeResult("thread/resume", { ...resumed(), thread: thread(id) }, id === "old" ? 0 : 1);
    }
    const started = (threadId: string, generation = 1) => f.sessions.observeNotification({ kind: "decoded_notification", generation, sequence: 1,
      method: "turn/started", params: { threadId, turn: { id: `${threadId}-turn` } } } as Parameters<typeof f.sessions.observeNotification>[0]);
    started("active"); started("old", 0); started("finished");
    f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence: 2,
      method: "turn/completed", params: { threadId: "finished", turn: { id: "finished-turn" } } } as Parameters<typeof f.sessions.observeNotification>[0]);
    await f.sessions.interruptKnownActiveTurns();
    expect(f.request).toHaveBeenCalledOnce();
    expect(f.request).toHaveBeenCalledWith(expect.objectContaining({ method: "turn/interrupt" }), { threadId: "active", turnId: "active-turn" }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it("bounds a wedged owned turn interrupt and does not replay onto a replacement generation", async () => {
    const f = fixture(() => ({}));
    f.sessions.observeResult("thread/resume", resumed(), 1);
    f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence: 1,
      method: "turn/started", params: { threadId: "thread", turn: { id: "turn" } } } as Parameters<typeof f.sessions.observeNotification>[0]);
    f.request.mockReturnValue(new Promise(() => {}));
    vi.useFakeTimers();
    try {
      const interrupted = f.sessions.interruptKnownActiveTurns();
      await vi.advanceTimersByTimeAsync(1_000);
      await interrupted;
      expect(f.request).toHaveBeenCalledOnce();
      f.client.updateLifecycle({ state: "ready", generation: 2 });
      await f.sessions.interruptKnownActiveTurns();
      expect(f.request).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("reattaches to live session settings using current native history without thread/resume", async () => {
    const f = fixture((method, params) => {
      expect(method).toBe("thread/read");
      return { thread: { ...thread(), name: params.includeTurns ? "Current history" : "Current metadata" } };
    });
    f.sessions.observeResult("thread/resume", resumed(), 1);
    const result = await f.sessions.reattach("thread", { timeoutMilliseconds: 1000 });
    expect(result?.result).toMatchObject({ model: "gpt-5.6", cwd: "/workspace", thread: { name: "Current history" } });
    expect(f.request).toHaveBeenCalledTimes(2);
    expect(f.request.mock.calls.map(([method]) => method.method)).toEqual(["thread/read", "thread/read"]);
  });

  it("keeps the first metadata fence when paginated history spans notifications", async () => {
    const turn = {
      id: "turn-1", clientTurnId: "client-turn-1", rootTurnId: "turn-1",
      items: [], itemsView: "notLoaded", status: "completed", error: null,
      startedAt: 1_700_000_000, completedAt: 1_700_000_001, durationMs: 1_000,
    };
    const f = fixture(method => {
      if (method === "thread/read") return { thread: { ...thread(), historyMode: "paginated" } };
      if (method === "thread/turns/list") return {
        data: [{ ...turn, metadata: null }], nextCursor: null, backwardsCursor: "turn-head",
      };
      if (method === "thread/items/list") return {
        data: [{
          turnId: turn.id, startedAtMs: null, completedAtMs: null,
          item: { type: "plan", id: "plan-1", text: "Saved plan." },
        }],
        nextCursor: null, backwardsCursor: "item-head",
      };
      throw new Error(`unexpected_fixture_method:${method}`);
    });
    f.sessions.observeResult("thread/resume", resumed(), 1);
    const result = await f.sessions.reattach("thread", { timeoutMilliseconds: 1000 });
    expect(f.request).toHaveBeenCalledTimes(4);
    expect(result?.inboundSequence).toBe(1);
    expect(result?.result).toMatchObject({ turnsBackwardsCursor: "turn-head", itemsBackwardsCursor: "item-head" });
    expect(result?.result.initialTurnsPage).toEqual({
      data: [turn], nextCursor: null, backwardsCursor: "turn-head",
    });
  });

  it("retries a paginated snapshot when status changes between history reads", async () => {
    let reads = 0;
    const f = fixture(method => method === "thread/read"
      ? { thread: { ...thread("thread", ++reads === 1), historyMode: "paginated" } }
      : { data: [], nextCursor: null, backwardsCursor: null });
    f.sessions.observeResult("thread/resume", resumed(), 1);
    const result = await f.sessions.reattach("thread", { timeoutMilliseconds: 1000 });
    expect(f.request).toHaveBeenCalledTimes(8);
    expect(result?.inboundSequence).toBe(5);
    expect(result?.result.thread.status).toEqual({ type: "idle" });
  });

  it("bounds retries when a paginated snapshot never stabilizes", async () => {
    let reads = 0;
    const f = fixture(method => method === "thread/read"
      ? { thread: { ...thread("thread", ++reads % 2 === 1), historyMode: "paginated" } }
      : { data: [], nextCursor: null, backwardsCursor: null });
    f.sessions.observeResult("thread/resume", resumed(), 1);
    await expect(f.sessions.reattach("thread", { timeoutMilliseconds: 1000 })).rejects.toThrow("snapshot_changed");
    expect(f.request).toHaveBeenCalledTimes(12);
  });

  it("queries every loaded page and includes activity owned by independent native clients", async () => {
    const f = fixture((method, params) => {
      if (method === "thread/loaded/list") return params.cursor ? { data: ["other"], nextCursor: null } : { data: ["thread"], nextCursor: "next" };
      if (method === "thread/read") return { thread: thread(String(params.threadId), params.threadId === "other") };
      if (method === "thread/goal/get") return { goal: null };
      throw new Error(method);
    });
    f.sessions.observeResult("thread/resume", resumed(), 1);
    expect(f.sessions.activity()).toBe("unknown");
    await f.sessions.refreshActivity();
    expect(f.sessions.activity()).toBe("active");
    expect(f.request.mock.calls.filter(([method]) => method.method === "thread/loaded/list")).toHaveLength(4);
  });

  it("does not treat a newer inventoried turn as idle after an older completion", async () => {
    const f = fixture(method => method === "thread/loaded/list" ? { data: ["thread"], nextCursor: null }
      : method === "thread/read" ? { thread: thread() } : { goal: null });
    await f.sessions.refreshActivity();
    expect(f.sessions.activity()).toBe("idle");
    const notifyTurn = (method: "turn/started" | "turn/completed", id: string, sequence: number) =>
      f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence,
        method, params: { threadId: "thread", turn: { id } } });
    notifyTurn("turn/started", "older", 10);
    notifyTurn("turn/started", "newer", 11);
    f.sessions.observeNotification({ kind: "decoded_notification", generation: 1, sequence: 12,
      method: "thread/status/changed", params: { threadId: "thread", status: { type: "idle" } } });
    notifyTurn("turn/completed", "older", 13);
    expect(f.sessions.activity()).toBe("active");
    notifyTurn("turn/completed", "newer", 14);
    expect(f.sessions.activity()).toBe("idle");
  });

  it("refuses an inventory read that races newer turn activity", async () => {
    let lists = 0;
    const f = fixture(method => {
      if (method === "thread/loaded/list") {
        if (++lists === 2) f.sessions.observeNotification({ kind: "decoded_notification", generation: 1,
          sequence: 4, method: "turn/started", params: { threadId: "thread", turn: { id: "newer" } } });
        return { data: ["thread"], nextCursor: null };
      }
      return method === "thread/read" ? { thread: thread() } : { goal: null };
    });
    f.sessions.observeResult("thread/resume", resumed(), 1);
    f.sessions.evict("thread", 1);
    await expect(f.sessions.refreshActivity()).rejects.toThrow("inventory_changed");
    expect(f.sessions.activity()).toBe("unknown");
    expect(f.sessions.canIdle()).toBe(false);
  });

  it("proves an empty external inventory idle and refuses repeated cursors instead of truncating", async () => {
    let looping = false;
    const f = fixture(() => looping ? { data: [], nextCursor: "same" } : { data: [], nextCursor: null });
    await f.sessions.refreshActivity();
    expect(f.sessions.activity()).toBe("idle");
    looping = true;
    await expect(f.sessions.refreshActivity()).rejects.toThrow("inventory_incomplete");
    expect(f.sessions.activity()).toBe("unknown");
  });

  it("rejects a changed loaded set and a provider generation change during history attachment", async () => {
    let calls = 0;
    const f = fixture((method) => {
      if (method === "thread/loaded/list") return { data: ++calls === 1 ? [] : ["late"], nextCursor: null };
      f.client.updateLifecycle({ state: "ready", generation: 2 });
      return { thread: thread() };
    });
    await expect(f.sessions.refreshActivity()).rejects.toThrow("inventory_changed");
    expect(f.sessions.activity()).toBe("unknown");
    f.sessions.observeResult("thread/resume", resumed(), 1);
    await expect(f.sessions.reattach("thread", { timeoutMilliseconds: 1000 })).rejects.toThrow("generation_changed");
  });

  it.each(["notLoaded", "systemError"])("does not treat a loaded thread with %s status as idle", async status => {
    const f = fixture(method => method === "thread/loaded/list"
      ? { data: ["thread"], nextCursor: null }
      : { thread: { ...thread(), status: { type: status } } });
    await expect(f.sessions.refreshActivity()).rejects.toThrow("thread_unavailable");
    expect(f.sessions.activity()).toBe("unknown");
  });
});
