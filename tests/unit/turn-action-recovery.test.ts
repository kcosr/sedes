import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { applicationTurnIdForBackendTurn } from "../../src/server/conversations/conversation-projector.js";
import { InventoryRepository } from "../../src/server/db/repositories/inventory-repository.js";
import { applicationSummaryFixture } from "../support/application-summary-fixture.js";
import { recoverTurnActions, type TurnActionRetry } from "../../src/server/conversations/turn-action-recovery.js";

it("backs off per affected thread, reports repeated read failures once, and retries a new action immediately", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const candidates = ["first", "second"].map(threadId => ({
      threadId, turnId: "turn", inventoryRevision: 1, readable: 1 as const,
    }));
    const retries = new Map<string, TurnActionRetry>();
    const resolve = vi.fn().mockRejectedValue(new Error("history offline"));
    const onError = vi.fn();
    const check = (milliseconds: number) => {
      vi.setSystemTime(milliseconds);
      return recoverTurnActions({
        scope: { tenantId: "tenant", principalId: "principal" }, backendInstanceId: "backend", retries,
        inventory: { listPendingTurnActions: () => candidates, finishTurnAction: vi.fn() },
        targets: { resolve }, signal: new AbortController().signal,
        isAdmitted: () => true, runtimePreventsSettle: () => false, hasLiveTurn: () => false, publish: vi.fn(), onError,
      });
    };
    await check(0);
    await check(30_000);
    await check(60_000);
    expect(resolve).toHaveBeenCalledTimes(4);
    expect(onError).toHaveBeenCalledTimes(2);

    candidates[0]!.inventoryRevision++;
    await check(60_001);
    expect(resolve.mock.calls.map(([, id]) => id)).toEqual(["first", "second", "first", "second", "first"]);
    expect(onError).toHaveBeenCalledTimes(3);

    candidates.length = 0;
    expect(await check(90_000)).toBe(false);
    expect(retries.size).toBe(0);
  } finally { vi.useRealTimers(); }
});

it.each([
  { action: "settle", state: "unknown", reason: "work is still outstanding" },
  { action: "settle", state: "background", reason: "work is still outstanding" },
  { action: "settle", state: "question", reason: "input requested" },
  { action: "park", state: "question", reason: "input requested" },
  { action: "park", state: "running", reason: "newer work" },
] as const)("keeps a dormant thread Active on $action recovery with $state evidence", async ({ action, state, reason }) => {
  const { scope, database, bindings, ids } = applicationSummaryFixture(1);
  try {
    const threadId = ids[0]!;
    const binding = bindings.bindDiscoveredConversation(scope, threadId, { backendConversationId: "source", now: 400 });
    const { backendInstanceId } = binding;
    const backendTurnId = "finished";
    let active: string | undefined = applicationTurnIdForBackendTurn({ backendInstanceId, sourceApplicationThreadId: threadId, backendTurnId });
    const inventory = new InventoryRepository(database, () => active);
    inventory.transitionInventory(scope, threadId, {
      change: { action }, expectedRevision: 0, mutationId: randomUUID(), now: 500,
    });
    active = undefined;
    const snapshot = {
      orderedBackendTurnIds: [backendTurnId],
      turnsById: { [backendTurnId]: {
        backendTurnId, status: "completed", endedBy: "agent_settled", orderedBackendItemIds: ["reply"],
      } },
      itemsById: { reply: {
        backendTurnId, semanticKind: "assistant_message",
        ...(state === "question" ? { nonblockingQuestions: { sourceItemId: "reply" } } : {}),
      } },
      runState: state === "running" ? "running" : "idle",
      backgroundActivity: {
        state: state === "unknown" ? "unknown" : "known", agents: 0, commands: state === "background" ? 1 : 0, other: 0,
      },
    };
    const close = vi.fn();
    const driver = { openHistory: async () => ({ readSnapshot: async () => ({ snapshot }), close }) };
    const publish = vi.fn(), onError = vi.fn();
    await recoverTurnActions({
      scope, backendInstanceId, inventory, retries: new Map(), targets: { resolve: vi.fn().mockResolvedValue({ scope, binding, driver }) },
      signal: new AbortController().signal, isAdmitted: () => true, runtimePreventsSettle: () => false,
      hasLiveTurn: () => false, publish, onError,
    });
    expect(onError).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({
      inventoryState: "active", turnActionNotice: expect.stringContaining(reason),
    }));
    expect(inventory.getInventory(scope, threadId).pendingAction).toBeUndefined();
  } finally { database.close(); }
});
