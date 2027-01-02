import { describe, expect, it, vi } from "vitest";
import { mapAgentToolDomainError } from "../../src/server/agent-tools/invocation/canonical-inline-agent-tool-service.js";
import { AgentToolRegistry } from "../../src/server/agent-tools/registry/agent-tool-registry.js";
import {
  createThreadMessagesToolDefinition,
} from "../../src/server/agent-tools/tools/thread-control-tools.js";
import type { ConversationActorSnapshotState } from "../../src/server/conversations/conversation-actor.js";
import {
  MAXIMUM_THREAD_MESSAGES_OUTPUT_BYTES,
  ThreadMessagesService,
} from "../../src/server/conversations/thread-messages-service.js";
import { serializedUtf8Bytes } from "../../src/shared/protocol/payload.js";
import type {
  ConversationItem,
  ConversationTurn,
  DeliveryBatchMember,
  HistoryPage,
} from "../../src/shared/protocol/conversation.js";
import type { RequestScope } from "../../src/server/identity/identity-provider.js";
import type { TrustedEnvironmentAuthorityGrant } from "../../src/server/agent-tools/environment/environment-authority.js";

const scope: RequestScope = {
  tenantId: "tenant-1",
  principalId: "principal-1",
};

const environmentAuthority: TrustedEnvironmentAuthorityGrant = Object.freeze({
  id: "grant-1",
  callerKind: "thread_agent",
  resourceScope: {allowOtherEnvironments:true,allowOtherProjects:true},
  defaults: Object.freeze({
    kind: "thread_agent",
    environmentId: "environment-1",
    workspaceId: "workspace-1",
    projectId: "project-1",
    threadId: "thread-1",
  }),
  policyIdentity: Object.freeze({
    ownerKind: "thread",
    ownerId: "thread-1",
    revision: 1,
  }),
  admittedEnvironmentIds: Object.freeze(["environment-1"]),
  targetEnvironmentIds: Object.freeze([]),
  resolvedResourceRefs: Object.freeze([
    Object.freeze({
      kind: "thread" as const,
      id: "thread-1",
      environmentId: "environment-1",
      workspaceId: "workspace-1",
      projectId:"project-1",
    }),
  ]),
  canonicalInputDigest: "input-digest",
  authorityDigest: "authority-digest",
  display: Object.freeze({
    targetEnvironmentLabels: Object.freeze([]),
    resourceLabels: Object.freeze([]),
  }),
});

function turn(
  id: string,
  status: ConversationTurn["status"] = "completed",
  revision = 0,
  itemIds: readonly string[] = [],
): ConversationTurn {
  return {
    id,
    revision,
    status,
    ...(status === "completed" ? { endedBy: "agent_settled" as const } : {}),
    startedAt: "2026-08-09T10:00:00.000Z",
    ...(status === "in_progress"
      ? {}
      : { completedAt: "2026-08-09T10:01:00.000Z" }),
    orderedItemIds: [...itemIds],
  };
}

function item(
  id: string,
  turnId: string,
  kind: "user" | "assistant",
  text: string,
  status: ConversationItem["status"] = "completed",
  deliveryOperationId?: string,
): ConversationItem {
  const base = {
    id,
    turnId,
    status,
    revision: 0,
  };
  return kind === "user"
    ? {
        ...base,
        kind: "user_message",
        ...(deliveryOperationId ? { deliveryOperationId } : {}),
        content: [{ kind: "text", text: { text } }],
      }
    : { ...base, kind: "assistant_message", markdown: { text } };
}

function state(
  turns: readonly ConversationTurn[],
  items: readonly ConversationItem[] = [],
  input: {
    generation?: string;
    previousCursor?: string;
    branching?: boolean;
  } = {},
): ConversationActorSnapshotState {
  return {
    timeline: {
      generation: input.generation ?? "generation-1",
      orderedTurnIds: turns.map(({ id }) => id),
      turnsById: Object.fromEntries(turns.map((value) => [value.id, value])),
      itemsById: Object.fromEntries(items.map((value) => [value.id, value])),
      runState: turns.some(({ status }) => status === "in_progress")
        ? "running"
        : "idle",
      ...(turns.find(({ status }) => status === "in_progress")
        ? {
            activeTurnId: turns.find(({ status }) => status === "in_progress")!
              .id,
          }
        : {}),
    },
    backendCapabilities: {
      revision: "capabilities-1",
      actions: [],
      deliveryModes: ["submit"],
      steerTarget: null,
      composerAttachments: { fileStaging: false, nativeImage: false },
      nonblockingQuestions: false,
      providerOutputArtifacts: { nativeImage: false },
      supportsHistory: Boolean(input.previousCursor),
      branching: input.branching
        ? {
            availability: "available",
            boundaries: ["selected_completed_turn"],
            method: "provider_native",
            sourceMustBeIdle: false,
            settingsInheritance: "native",
            fidelity: {
              instructions: true,
              messages: true,
              toolCalls: true,
              toolResults: true,
              compaction: true,
              attachments: true,
              settings: true,
              limitations: [],
            },
            childIdentity: "application_reserved",
            creationRecovery: "exactly_reconcilable",
          }
        : { availability: "unavailable", reason: { text: "No branching" } },
      interactionKinds: [],
      usageAccounting: "supported" as const, turnThroughput: "unsupported" as const, liveSpeechStarts: { final: false, provisional: false }, usageSections: [],
      effectiveSettings: {},
    },
    usage: {},
    history: input.previousCursor
      ? { operational: true, previousCursor: input.previousCursor }
      : { operational: false },
  };
}

function fixture(
  initialState: ConversationActorSnapshotState,
  historyPages: Record<string, HistoryPage> = {},
  input: {
    now?: () => number;
    backingState?: "bound" | "unbound";
    maximumCursors?: number;
  } = {},
) {
  let currentState = initialState;
  const publish = vi.fn();
  const history = vi.fn(
    async ({ cursor }: { cursor?: string; limit: number }) => ({
      generation: currentState.timeline.generation,
      page: historyPages[cursor ?? ""]!,
    }),
  );
  const locateTurn = vi.fn(async ({ targetTurnId }: { targetTurnId: string }) => {
    const page = Object.values(historyPages).find(value => value.turnsById[targetTurnId]);
    return page ? { status: "found", page } : { status: "not_found" };
  });
  const sendRecords = {
    queue: { findByMutationId: vi.fn(), hasFailedSteerReceipt: vi.fn() },
    creation: { findByMutationId: vi.fn() },
    completions: { find: vi.fn() },
  };
  const release = vi.fn();
  const acquire = vi.fn(async () => ({
    actor: { captureSnapshotState: async () => currentState, history, locateTurn },
    hub: { publish },
    publishAuthoritativeReplacement: vi.fn(),
    release,
  }));
  const inventory = {
    getAuthorized: vi.fn(
      async (requestScope: RequestScope, threadId: string) => ({
        tenantId: requestScope.tenantId,
        ownerPrincipalId: requestScope.principalId,
        backendInstanceId: "backend-1",
        thread: { id: threadId, backingState: input.backingState ?? "bound" },
        environment: { id: "environment-1" },
        workspace: { id: "workspace-1", projectId: "project-1" },
      }),
    ),
  };
  const rawService = new ThreadMessagesService({
    inventory: inventory as never,
    runtimes: { acquire } as never,
    sendRecords,
    ...(input.now ? { now: input.now, cursorLifetimeMilliseconds: 10 } : {}),
    ...(input.maximumCursors === undefined
      ? {}
      : { maximumCursors: input.maximumCursors }),
  });
  const service = {
    list(
      requestScope: RequestScope,
      threadId: string,
      request: Omit<
        import("../../src/server/conversations/thread-messages-service.js").ThreadMessagesInput,
        "environmentAuthority"
      > = {},
    ) {
      return rawService.list(requestScope, threadId, {
        ...request,
        environmentAuthority: {
          ...environmentAuthority,
          resolvedResourceRefs: [
            {
              kind: "thread",
              id: threadId,
              environmentId: "environment-1",
              workspaceId: "workspace-1",
              projectId: "project-1",
            },
          ],
        },
      });
    },
  };
  return {
    service,
    rawService,
    acquire,
    sendRecords,
    locateTurn,
    history,
    publish,
    release,
    inventory,
    setState(value: ConversationActorSnapshotState) {
      currentState = value;
    },
  };
}

function historyPage(
  turns: readonly ConversationTurn[],
  items: readonly ConversationItem[] = [],
  previousCursor?: string,
  forkable = false,
): HistoryPage {
  return {
    orderedTurnIds: turns.map(({ id }) => id),
    turnsById: Object.fromEntries(turns.map((value) => [value.id, value])),
    forkSource: forkable
      ? {
          selectedCompletedTurn: { available: true },
          latestProviderSnapshot: { available: true },
        }
      : {
          selectedCompletedTurn: {
            available: false,
            unavailableReason: { text: "No branching" },
          },
          latestProviderSnapshot: {
            available: false,
            unavailableReason: { text: "No branching" },
          },
        },
    summariesByTurnId: {},
    forksByTurnId: Object.fromEntries(
      turns.map((value) => [
        value.id,
        forkable
          ? {
              sourceTurnId: value.id,
              expectedTurnRevision: value.revision,
              available: true,
            }
          : {
              sourceTurnId: value.id,
              expectedTurnRevision: value.revision,
              available: false,
              unavailableReason: { text: "No branching" },
            },
      ]),
    ),
    itemsById: Object.fromEntries(items.map((value) => [value.id, value])),
    ...(previousCursor ? { previousCursor } : {}),
  };
}

describe("ThreadMessagesService", () => {
  it("preserves the order and distinct authors of a mixed batch in active and settled reads", async () => {
    const batchMembers: DeliveryBatchMember[] = ["Neon", "Claude Opus"].map((label, i) => ({
      queuedInputId: `queue-${i}`, deliveryOperationId: `report-${i}`, text: "identical",
      origin: { kind: "agent_result" as const, sourceThreadId: `thread-${i}`,
        sourceThreadLabel: { text: label }, callbackId: `callback-${i}` },
      outcome: "completed" as const,
    }));
    batchMembers.splice(1, 0, { queuedInputId: "user-queue", deliveryOperationId: "human", text: "identical" });
    const batch: ConversationItem = {
      kind: "user_message", turnId: "t", id: "batch", status: "completed", revision: 0,
      deliveryOperationId: "parent", content: [], batchMembers,
    };
    const h = fixture(state([turn("t", "in_progress", 0, [batch.id])], [batch]));
    const active = await h.service.list(scope, "thread-1");
    const messages = batchMembers.map(member => ({
      role: "user", ...(member.origin ? { origin: member.origin } : {}), text: { text: member.text },
    }));
    expect(active.activeTurn?.messages).toEqual(messages.map((message, i) => ({
      ...message, id: `batch_member_parent_${i}`,
    })));
    h.setState(state([turn("t", "completed", 0, [batch.id])], [batch]));
    expect((await h.service.list(scope, "thread-1")).turns[0]?.messages).toEqual(messages);
  });

  it("counts human batch members individually before limiting the tool response", async () => {
    const batch: ConversationItem = {
      kind: "user_message", turnId: "t", id: "batch", status: "completed", revision: 0,
      deliveryOperationId: "parent", content: [],
      batchMembers: Array.from({ length: 18 }, (_, i) => ({
        queuedInputId: `queue-${i}`, deliveryOperationId: `input-${i}`, text: `message ${i}`,
      })),
    };
    const older = historyPage([turn("t", "completed", 0, [batch.id])], [batch]);
    const h = fixture(state([], [], { previousCursor: "older" }), { older });
    const [result] = (await h.service.list(scope, "thread-1")).turns;
    expect(result?.messagesTruncation?.omittedCount).toBe(2);
    expect(result?.messages).toEqual(batch.batchMembers!.slice(0, 16).map(({ text }) => ({
      role: "user", text: { text },
    })));
  });

  it("denies transcript disclosure when its project changes during capture",async()=>{
    const harness=fixture(state([turn("one","completed",0,["answer"])],[item("answer","one","assistant","private") ]));
    const initial=await harness.inventory.getAuthorized(scope,"thread-1");
    harness.inventory.getAuthorized.mockResolvedValueOnce(initial).mockResolvedValueOnce({...initial,workspace:{id:"workspace-1",projectId:"other-project"}});
    await expect(harness.rawService.list(scope,"thread-1",{environmentAuthority:{...environmentAuthority,resourceScope:{allowOtherEnvironments:false,allowOtherProjects:false}}})).rejects.toMatchObject({code:"permission_denied"});
    expect(harness.release).toHaveBeenCalledOnce();
  });

  it.each(["promoted", "linked"])("reads after a %s Steer as its turn streams and settles", async kind => {
    const deliveryId = kind === "linked" ? "second-copy" : "promoted";
    const messages = [
      item("before", "t", "assistant", "before the send"),
      item("lookalike", "t", "user", "identical input"),
      item("anchor", "t", "user", "identical input", "completed", deliveryId),
      item("update", "t", "assistant", "finished update"),
      item("partial", "t", "assistant", "partial", "streaming"),
      item("failed", "t", "assistant", "discarded", "failed"),
    ];
    const ids = messages.map(message => message.id);
    const h = fixture(state([turn("older"), turn("t", "in_progress", 0, ids)], messages));
    h.sendRecords.queue.findByMutationId.mockReturnValue({
      applicationThreadId: "thread-1", initiatingAgentThreadId: "thread-1", retryOfId: null, state: "accepted",
      backendCorrelation: deliveryId, steerOriginalOperationId: kind === "linked" ? "promoted" : null,
    });
    h.sendRecords.completions.find.mockReturnValue({ operationId: "promoted", backendCorrelation: deliveryId, applicationTurnId: null });
    const read = () => h.service.list(scope, "thread-1", { afterOperationId: "send" });
    expect(await read()).toMatchObject({
      turns: [], nextCursor: null, activeTurn: { id: "t", messages: [{ id: "update", text: { text: "finished update" } }] },
    });
    expect(h.sendRecords.queue.findByMutationId).toHaveBeenCalledWith(scope, "thread-1", "send");
    expect(h.sendRecords.completions.find).toHaveBeenCalledWith(scope, "thread-1", "promoted");
    const final = item("final", "t", "assistant", "final reply");
    h.setState(state([turn("t", "completed", 1, [...ids, final.id]), turn("newer", "in_progress")], [...messages, final]));
    h.sendRecords.completions.find.mockReturnValue({ operationId: "promoted", backendCorrelation: deliveryId, applicationTurnId: "t" });
    expect(await read()).toMatchObject({
      turns: [{ id: "t", revision: 1, messages: [{ text: { text: "finished update" } }, { text: { text: "final reply" } }] }],
      nextCursor: null, activeTurn: null,
    });
    expect(h.history).not.toHaveBeenCalled();
  });

  it("keeps the same latest 16 post-send messages through settlement, including the final answer", async () => {
    const updates = Array.from({ length: 19 }, (_, i) => item(`update-${i}`, "t", "assistant", `Update ${i}`));
    const items = [
      item("before", "t", "assistant", "Before the send"),
      item("anchor", "t", "user", "Request", "completed", "send"),
      ...updates,
      item("ignored", "t", "assistant", "Interrupted", "interrupted"),
      item("reply", "t", "assistant", "The final answer"),
    ];
    const ids = items.map(message => message.id);
    const h = fixture(state([turn("t", "in_progress", 0, ids)], items));
    h.sendRecords.queue.findByMutationId.mockReturnValue({
      state: "accepted", retryOfId: null, applicationThreadId: "thread-1", initiatingAgentThreadId: "thread-1",
    });
    h.sendRecords.completions.find.mockReturnValue({ operationId: "send", applicationTurnId: null });
    const read = () => h.service.list(scope, "thread-1", { afterOperationId: "send" });
    const expected = [...updates.slice(4).map((_, i) => `Update ${i + 4}`), "The final answer"];
    const active = (await read()).activeTurn!;
    expect(active.messages.map(m => m.text.text)).toEqual(expected);
    expect(active.messagesTruncation).toEqual({ truncated: true, omittedCount: 4, reason: "entry_limit" });
    h.setState(state([turn("t", "completed", 1, ids)], items));
    h.sendRecords.completions.find.mockReturnValue({ operationId: "send", applicationTurnId: "t" });
    const settled = (await read()).turns[0]!;
    expect(settled.messages.map(m => m.text.text)).toEqual(expected);
    expect(settled.messagesTruncation).toEqual(active.messagesTruncation);
  });

  it("locates only the settled consuming turn of a first send outside the live window", async () => {
    const messages = [
      item("anchor", "old", "user", "request", "completed", "send"),
      item("reply", "old", "assistant", "response"),
    ];
    const h = fixture(state([turn("later")], [], { previousCursor: "older" }), {
      older: historyPage([turn("old", "completed", 0, ["anchor", "reply"])], messages, undefined, true),
    });
    h.sendRecords.creation.findByMutationId.mockReturnValue({
      creationKind: "first_input", phase: "bound", forceResetAt: null, applicationThreadId: "thread-1", initiatingToolClientId: "client",
    });
    h.sendRecords.completions.find.mockReturnValue({ operationId: "send", applicationTurnId: "old" });
    expect(await h.rawService.list(scope, "thread-1", {
      afterOperationId: "send", environmentAuthority: { ...environmentAuthority,
        policyIdentity: { ownerKind: "principal_client", ownerId: "client", credentialGeneration: 1, revision: 1 },
      },
    })).toMatchObject({ turns: [{ id: "old", forkable: true, messages: [{ text: { text: "response" } }] }], activeTurn: null });
    expect(h.locateTurn).toHaveBeenCalledWith({ targetTurnId: "old" });
    expect(h.history).not.toHaveBeenCalled();
  });

  it.each(["settled_during_capture", "incomplete_live_projection"])(
    "recovers the exact historical input after a live snapshot miss (%s)",
    async scenario => {
      const answer = item("answer", "old", "assistant", "after the send");
      const h = fixture(state([turn("old", "completed", 0, ["answer"])], [answer], { previousCursor: "older" }), {
        older: historyPage([turn("old", "completed", 0, ["anchor", "answer"])], [
          item("anchor", "old", "user", "request", "completed", "send"), answer,
        ]),
      });
      h.sendRecords.queue.findByMutationId.mockReturnValue({
        state: "accepted", retryOfId: null, applicationThreadId: "thread-1", initiatingAgentThreadId: "thread-1",
      });
      if (scenario === "settled_during_capture") {
        h.sendRecords.completions.find.mockReturnValueOnce({ operationId: "send", applicationTurnId: null });
      }
      h.sendRecords.completions.find.mockReturnValue({ operationId: "send", applicationTurnId: "old" });
      expect(await h.service.list(scope, "thread-1", { afterOperationId: "send" })).toMatchObject({
        turns: [{ id: "old", messages: [{ role: "assistant", text: { text: "after the send" } }] }],
      });
      expect(h.locateTurn).toHaveBeenCalledExactlyOnceWith({ targetTurnId: "old" });
    },
  );

  it.each(["steer", "queue"])("waits for exact late Steer acceptance after initial %s admission", async mode => {
    const steerOperationId = mode === "queue" ? "manual-promotion" : "send";
    const items = [
      item("before", "t", "assistant", "Before"),
      item("steer", "t", "user", "Request", "completed", steerOperationId),
      item("reply", "t", "assistant", "After"),
    ];
    const h = fixture(state([turn("t", "completed", 0, items.map(message => message.id))], items));
    const row = {
      applicationThreadId: "thread-1", initiatingAgentThreadId: "thread-1", retryOfId: null,
      id: "queue-entry", state: "failed", resolvedDeliveryMode: mode, deliveryMode: null, dispatchStartedAt: 10,
      failureAcknowledgedAt: null, failureReason: null, backendCorrelation: null, reconciliationToken: null,
    };
    const read = () => h.service.list(scope, "thread-1", { afterOperationId: "send" });
    h.sendRecords.queue.findByMutationId.mockReturnValue(row);
    h.sendRecords.queue.hasFailedSteerReceipt.mockReturnValue(true);
    await expect(read().catch(mapAgentToolDomainError)).resolves.toMatchObject({ code: "conflict", retryable: true });
    expect(h.sendRecords.queue.hasFailedSteerReceipt).toHaveBeenCalledExactlyOnceWith(scope, "thread-1", "queue-entry");
    expect(h.acquire).not.toHaveBeenCalled();
    h.sendRecords.queue.findByMutationId.mockReturnValue({ ...row, state: "accepted", backendCorrelation: steerOperationId });
    h.sendRecords.completions.find.mockReturnValue({ operationId: steerOperationId, backendCorrelation: steerOperationId, applicationTurnId: "t" });
    expect(await read()).toMatchObject({ turns: [{ messages: [{ role: "assistant", text: { text: "After" } }] }] });
    for (const terminalFailure of [{ failureReason: "not_sent" }, { failureAcknowledgedAt: 20 }, { dispatchStartedAt: null }]) {
      h.sendRecords.queue.findByMutationId.mockReturnValue({ ...row, ...terminalFailure });
      await expect(read()).rejects.toMatchObject({ code: "not_found", retryable: false });
    }
  });

  it("reports a non-retryable tool error for a failed Submit even while its provider outcome remains unknown", async () => {
    const h = fixture(state([], []));
    h.sendRecords.queue.findByMutationId.mockReturnValue({
      id: "queue-entry", applicationThreadId: "thread-1", initiatingAgentThreadId: "thread-1", retryOfId: null,
      state: "failed", resolvedDeliveryMode: "submit", deliveryMode: null, dispatchStartedAt: 10,
      failureAcknowledgedAt: null, failureReason: null,
    });
    h.sendRecords.queue.hasFailedSteerReceipt.mockReturnValue(false);
    const read = h.service.list(scope, "thread-1", { afterOperationId: "send" });
    await expect(read.catch(mapAgentToolDomainError)).resolves.toMatchObject({ code: "not_found", retryable: false });
    expect(h.acquire).not.toHaveBeenCalled();
  });

  it("returns no transcript for a pending, ambiguous, foreign or missing send anchor", async () => {
    const h = fixture(state([turn("t", "in_progress", 0, ["same", "private"])], [
      item("same", "t", "user", "looks like the input"), item("private", "t", "assistant", "private"),
    ]));
    const send = { retryOfId: null, applicationThreadId: "thread-1", initiatingAgentThreadId: "thread-1", backendCorrelation: "send" };
    const read = () => h.service.list(scope, "thread-1", { afterOperationId: "send" });
    await expect(read()).rejects.toMatchObject({ code: "not_found" });
    for (const kind of ["agent_request", "agent_question_response"]) {
      h.sendRecords.queue.findByMutationId.mockReturnValue({ ...send, state: "accepted", inputOrigin: { kind } });
      await expect(read()).rejects.toMatchObject({ code: "not_found" });
    }
    h.sendRecords.queue.findByMutationId.mockReturnValue({ ...send, state: "pending" });
    await expect(read()).rejects.toMatchObject({ code: "invalid_transition", retryable: true });
    h.sendRecords.queue.findByMutationId.mockReturnValue({ ...send, state: "accepted", initiatingAgentThreadId: "different-caller" });
    await expect(read()).rejects.toMatchObject({ code: "not_found" });
    expect(h.acquire).not.toHaveBeenCalled();
    h.sendRecords.queue.findByMutationId.mockReturnValue({ ...send, state: "accepted" });
    h.sendRecords.completions.find.mockReturnValue({ operationId: "send", applicationTurnId: null });
    await expect(read()).rejects.toMatchObject({ code: "invalid_transition", retryable: true });
    const anchors = ["first", "second"].map(id => (item(id, "t", "user", "same", "completed", "send")));
    h.setState(state([turn("t", "in_progress", 0, ["first", "second", "private"])], [...anchors, item("private", "t", "assistant", "private")]));
    await expect(read()).rejects.toMatchObject({ code: "not_found" });
    h.sendRecords.completions.find.mockReturnValue({ operationId: "send", applicationTurnId: "absent-turn" });
    await expect(read()).rejects.toMatchObject({ code: "not_found" });
  });

  it("rejects operation-scoped pagination and checks the target environment again after capture", async () => {
    const h = fixture(state([turn("t", "completed", 0, ["anchor", "reply"])], [
      item("anchor", "t", "user", "request", "completed", "send"),
      item("reply", "t", "assistant", "sensitive"),
    ]));
    for (const options of [{ cursor: "other-page" }, { pageSize: 1 }]) {
      await expect(h.service.list(scope, "thread-1", { afterOperationId: "send", ...options })).rejects.toMatchObject({ code: "bad_request" });
    }
    h.sendRecords.queue.findByMutationId.mockReturnValue({ state: "accepted", retryOfId: null, applicationThreadId: "thread-1", initiatingAgentThreadId: "thread-1" });
    h.sendRecords.completions.find.mockReturnValue({ operationId: "send", applicationTurnId: "t" });
    const authorized = await h.inventory.getAuthorized(scope, "thread-1");
    h.inventory.getAuthorized.mockResolvedValueOnce(authorized).mockResolvedValueOnce({ ...authorized, workspace: { id: "w", projectId: "other" } });
    await expect(h.rawService.list(scope, "thread-1", { afterOperationId: "send", environmentAuthority: {
      ...environmentAuthority, resourceScope: { allowOtherEnvironments: false, allowOtherProjects: false },
    } })).rejects.toMatchObject({ code: "permission_denied" });
    expect(h.release).toHaveBeenCalledOnce();
  });

  it("reads an inline reference in place and keeps identical literal user text", async () => {
    const reference = { threadId: "99c14688-f218-438e-a2dd-07347834da66", title: "Parked speech" };
    const link = `[${reference.title}](sedes-thread:${reference.threadId})`;
    const rich: ConversationItem = {
      id: "rich", turnId: "t", revision: 0, status: "completed", kind: "user_message",
      deliveryOperationId: "capture",
      content: [{ kind: "thread_reference_body", parts: ["Compare ", reference, " with ", link] }],
    };
    const harness = fixture(state([turn("t", "completed", 0, ["rich"])], [rich]));
    const page = await harness.service.list(scope, "thread-1");
    expect(page.turns[0]?.messages).toEqual([
      { role: "user", text: { text: `Compare ${link} with ${link}` } },
    ]);
  });

  it("reports the source revision for agent forks while omitting page presentation items", async () => {
    const page: ConversationItem = { id: "page", turnId: "turn-1", revision: 0, kind: "page", status: "completed", page: {
      pageId: "22222222-2222-4222-8222-222222222222", threadId: "thread-1", revision: 1, title: "Preview", viewport: {},
      createdAt: "2026-10-11T00:00:00.000Z", sha256: "a".repeat(64), byteSize: 123,
    } };
    const message = item("message", "turn-1", "assistant", "Published");
    const harness = fixture(state([turn("turn-1", "completed", 3, [message.id, page.id])], [message, page]));
    const result = await harness.service.list(scope, "thread-1");
    expect(result.turns[0]?.revision).toBe(2);
    expect(result.turns[0]?.messages).toEqual([{ role: "assistant", text: { text: "Published" } }]);
  });

  it.each(["in_progress", "completed"] as const)(
    "projects question answers in a %s turn through the canonical tool output schema",
    async (status) => {
      const answer: ConversationItem = {
        id: "question-answer",
        turnId: "turn-1",
        kind: "user_message",
        status: "completed",
        revision: 0,
        origin: {
          kind: "question_response",
          requestId: "request-1",
          sourceItemId: "question-item",
          answers: [{ questionIndex: 0, question: "Proceed?", answer: "Yes" }],
        },
        content: [{ kind: "text", text: { text: "Proceed? Yes" } }],
      };
      const agentMessage: ConversationItem = {
        ...answer,
        id: "agent-message",
        origin: {
          kind: "agent_message",
          sourceThreadId: "other-thread",
          sourceThreadLabel: { text: "Research" },
        },
        content: [{ kind: "text", text: { text: "Research result" } }],
      };
      const source = { sourceThreadId: "other-thread", sourceThreadLabel: { text: "Research" } };
      const notice: ConversationItem = {
        ...agentMessage, id: "notice",
        origin: { kind: "agent_request", ...source, noticeId: "33333333-3333-4333-8333-333333333333" },
      };
      const agentAnswer: ConversationItem = {
        ...answer, id: "agent-answer",
        origin: {
          kind: "agent_question_response", ...source, revision: 1, requestId: "request-2", sourceItemId: "question",
          answers: [{ questionIndex: 0, question: "Proceed?", answer: "Yes" }],
        },
      };
      const items = [answer, agentMessage, notice, agentAnswer];
      const harness = fixture(state([turn("turn-1", status, 0, items.map(item => item.id))], items));
      const page = await harness.service.list(scope, "thread-1");
      const messages =
        status === "in_progress"
          ? page.activeTurn!.messages
          : page.turns[0]!.messages;
      expect(messages).toHaveLength(4);
      expect(messages[0]).toMatchObject({
        role: "user",
        text: { text: "Proceed? Yes" },
      });
      expect(messages[0]).not.toHaveProperty("origin");
      expect(messages[1]).toMatchObject({ origin: agentMessage.origin });
      expect(messages[2]).toHaveProperty("origin", { kind: "agent_request", ...source });
      expect(messages[3]).toHaveProperty("origin", { kind: "agent_question_response", ...source });
      const definition = createThreadMessagesToolDefinition({
        messages: harness.rawService,
        conversations: { sendDirect: vi.fn(), rename: vi.fn() },
        forks: { forkAgent: vi.fn(), forkPrincipalClient: vi.fn() },
        inventory: {
          archive: vi.fn(), restore: vi.fn(), setState: vi.fn(),
          setPinned: vi.fn(), setGroup: vi.fn(), createGroup: vi.fn(),
        },
      });
      const registry = new AgentToolRegistry();
      registry.register(definition);
      expect(
        registry.validatesOutput(definition.id, definition.schemaVersion, page),
      ).toBe(true);
    },
  );

  it.each(["in_progress", "completed", "history"] as const)(
    "preserves automatic retry attribution in %s transcript tool output",
    async (projection) => {
      const text = "Please continue from where you left off.";
      const human = item("human", "turn-1", "user", text);
      const automatic: ConversationItem = {
        ...item("retry", "turn-1", "user", text),
        kind: "user_message",
        content: [{ kind: "text", text: { text } }],
        deliveryOperationId: "automatic-operation",
        origin: { kind: "automatic_retry" },
      };
      const messages = [human, automatic];
      const projectedTurn = turn("turn-1", projection === "history" ? "completed" : projection, 0, messages.map(({ id }) => id));
      const harness = projection === "history"
        ? fixture(state([], [], { previousCursor: "older" }), { older: historyPage([projectedTurn], messages) })
        : fixture(state([projectedTurn], messages));
      const page = await harness.service.list(scope, "thread-1");
      const output = projection === "in_progress" ? page.activeTurn!.messages : page.turns[0]!.messages;
      expect(output[0]).toMatchObject({ role: "user", text: { text } });
      expect(output[0]).not.toHaveProperty("origin");
      expect(output[0]).not.toHaveProperty("automaticRetry");
      expect(output[1]).toMatchObject({ role: "user", text: { text }, automaticRetry: true });
      expect(output[1]).not.toHaveProperty("origin");
      const definition = createThreadMessagesToolDefinition({
        messages: harness.rawService,
        conversations: { sendDirect: vi.fn(), rename: vi.fn() },
        forks: { forkAgent: vi.fn(), forkPrincipalClient: vi.fn() },
        inventory: {
          archive: vi.fn(), restore: vi.fn(), setState: vi.fn(),
          setPinned: vi.fn(), setGroup: vi.fn(), createGroup: vi.fn(),
        },
      });
      const registry = new AgentToolRegistry();
      registry.register(definition);
      expect(registry.validatesOutput(definition.id, definition.schemaVersion, page)).toBe(true);
      expect(registry.validatesOutput(definition.id, definition.schemaVersion, {
        turns: [], nextCursor: null, activeTurn: {
          id: "active", status: "in_progress", messages: [{
            id: "missing-source", role: "user", text: { text },
            origin: { kind: "agent_message" },
          }],
        },
      })).toBe(false);
      expect(harness.publish).not.toHaveBeenCalled();
    },
  );

  it("returns an empty page for an unbound thread without acquiring a runtime", async () => {
    const harness = fixture(state([]), {}, { backingState: "unbound" });
    await expect(harness.service.list(scope, "thread-1")).resolves.toEqual({
      turns: [],
      nextCursor: null,
      activeTurn: null,
    });
    expect(harness.acquire).not.toHaveBeenCalled();
  });

  it("fails closed when the inventory reader returns another owner", async () => {
    const harness = fixture(state([turn("one")]));
    harness.inventory.getAuthorized.mockResolvedValueOnce({
      tenantId: scope.tenantId,
      ownerPrincipalId: "principal-other",
      backendInstanceId: "backend-1",
      thread: { id: "thread-1", backingState: "bound" },
    } as never);
    await expect(harness.service.list(scope, "thread-1")).rejects.toThrowError(
      "thread_messages_scope_mismatch",
    );
    expect(harness.acquire).not.toHaveBeenCalled();
  });

  it("projects only terminal conversational messages without publishing browser history", async () => {
    const messages: ConversationItem[] = [
      {
        id: "u1",
        turnId: "turn-1",
        kind: "user_message",
        status: "completed",
        revision: 0,
        deliveryOperationId: "operation-u1",
        origin: {
          kind: "agent_result",
          callbackId: "callback-1",
          sourceThreadId: "worker-thread",
          sourceThreadLabel: { text: "Research agent" },
        },
        content: [{ kind: "text", text: { text: "question" } }],
      },
      {
        id: "reasoning-secret",
        turnId: "turn-1",
        kind: "reasoning",
        status: "completed",
        revision: 0,
        markdown: { text: "private reasoning" },
      },
      {
        id: "tool-secret",
        turnId: "turn-1",
        kind: "command",
        status: "completed",
        revision: 0,
        phase: "completed",
        command: { text: "rm secret" },
      },
      item("a1", "turn-1", "assistant", "answer"),
      {
        id: "image-user",
        turnId: "turn-2",
        kind: "user_message",
        status: "completed",
        revision: 0,
        content: [{ kind: "image", omitted: true }],
      },
      item("active-user", "turn-active", "user", "follow up"),
      item("active-final", "turn-active", "assistant", "working update"),
      item(
        "active-streaming",
        "turn-active",
        "assistant",
        "unfinished partial",
        "streaming",
      ),
      {
        id: "active-reasoning",
        turnId: "turn-active",
        kind: "reasoning",
        status: "completed",
        revision: 0,
        markdown: { text: "active private reasoning" },
      },
    ];
    const harness = fixture(
      state(
        [
          turn("turn-1", "completed", 3, [
            "u1",
            "reasoning-secret",
            "tool-secret",
            "a1",
          ]),
          turn("turn-2", "failed", 1, ["image-user"]),
          turn("turn-active", "in_progress", 2, [
            "active-user",
            "active-final",
            "active-streaming",
            "active-reasoning",
          ]),
        ],
        messages,
        { branching: true },
      ),
    );

    const page = await harness.service.list(scope, "thread-1");
    expect(page.turns.map(({ id }) => id)).toEqual(["turn-1", "turn-2"]);
    expect(page.turns[0]).toMatchObject({
      revision: 3,
      status: "completed",
      forkable: true,
    });
    expect(page.turns[0]!.messages).toEqual([
      {
        role: "user",
        text: { text: "question" },
        origin: {
          kind: "agent_result",
          callbackId: "callback-1",
          sourceThreadId: "worker-thread",
          sourceThreadLabel: { text: "Research agent" },
        },
      },
      { role: "assistant", text: { text: "answer" } },
    ]);
    expect(page.turns[1]!.messages[0]).toMatchObject({
      role: "user",
      text: {
        text: "",
        truncation: { reason: "binary_omitted", truncated: true },
      },
    });
    expect(page.activeTurn).toEqual({
      id: "turn-active",
      status: "in_progress",
      startedAt: "2026-08-09T10:00:00.000Z",
      messages: [
        {
          id: "active-user",
          role: "user",
          text: { text: "follow up" },
        },
        {
          id: "active-final",
          role: "assistant",
          text: { text: "working update" },
        },
      ],
    });
    expect(JSON.stringify(page)).not.toMatch(
      /reasoning|private|rm secret|unfinished partial/,
    );
    expect(harness.publish).not.toHaveBeenCalled();
    expect(harness.release).toHaveBeenCalledOnce();
  });

  it("returns newest pages first and keeps turns chronological within each page", async () => {
    const activeMessage = item(
      "active-message",
      "active",
      "assistant",
      "still running",
    );
    const harness = fixture(
      state(
        [
          turn("one"),
          turn("two"),
          turn("three"),
          turn("active", "in_progress", 0, [activeMessage.id]),
        ],
        [activeMessage],
      ),
    );
    const newest = await harness.service.list(scope, "thread-1", {
      pageSize: 2,
    });
    expect(newest.turns.map(({ id }) => id)).toEqual(["two", "three"]);
    expect(newest.activeTurn).toMatchObject({
      id: "active",
      messages: [{ id: "active-message" }],
    });
    expect(newest.nextCursor).toMatch(/^thread_messages_/);

    const older = await harness.service.list(scope, "thread-1", {
      pageSize: 2,
      cursor: newest.nextCursor!,
    });
    expect(older.turns.map(({ id }) => id)).toEqual(["one"]);
    expect(older.nextCursor).toBeNull();
    expect(older).not.toHaveProperty("activeTurn");
    await expect(
      harness.service.list(scope, "thread-1", {
        pageSize: 2,
        cursor: newest.nextCursor!,
      }),
    ).rejects.toMatchObject({ code: "cursor_invalid" });
  });

  it("returns the newest bounded active-message tail with stable item ids", async () => {
    const messages = Array.from({ length: 18 }, (_, index) =>
      item(
        `active-${index}`,
        "active",
        index % 2 ? "assistant" : "user",
        `message ${index}`,
      ),
    );
    messages.push(
      item("active-streaming", "active", "assistant", "partial", "streaming"),
    );
    const harness = fixture(
      state(
        [
          turn(
            "active",
            "in_progress",
            0,
            messages.map(({ id }) => id),
          ),
        ],
        messages,
      ),
    );

    const page = await harness.service.list(scope, "thread-1");
    expect(page.activeTurn?.messages.map(({ id }) => id)).toEqual(
      Array.from({ length: 16 }, (_, index) => `active-${index + 2}`),
    );
    expect(page.activeTurn?.messagesTruncation).toEqual({
      truncated: true,
      omittedCount: 2,
      reason: "entry_limit",
    });
    expect(JSON.stringify(page)).not.toContain("partial");
  });

  it("keeps an active turn out of a settled cursor snapshot after it settles", async () => {
    const activeMessage = item(
      "active-message",
      "active",
      "assistant",
      "finished text",
    );
    const harness = fixture(
      state(
        [
          turn("one"),
          turn("two"),
          turn("active", "in_progress", 0, [activeMessage.id]),
        ],
        [activeMessage],
      ),
    );

    const first = await harness.service.list(scope, "thread-1", {
      pageSize: 1,
    });
    expect(first.turns.map(({ id }) => id)).toEqual(["two"]);
    expect(first.activeTurn).toMatchObject({ id: "active" });

    harness.setState(
      state(
        [
          turn("one"),
          turn("two"),
          turn("active", "completed", 1, [activeMessage.id]),
        ],
        [activeMessage],
      ),
    );
    const older = await harness.service.list(scope, "thread-1", {
      pageSize: 1,
      cursor: first.nextCursor!,
    });
    expect(older.turns.map(({ id }) => id)).toEqual(["one"]);
    expect(older).not.toHaveProperty("activeTurn");

    const refreshed = await harness.service.list(scope, "thread-1", {
      pageSize: 1,
    });
    expect(refreshed.turns.map(({ id }) => id)).toEqual(["active"]);
    expect(refreshed.activeTurn).toBeNull();
  });

  it("treats a terminal turn awaiting its run-state update as settled only", async () => {
    const terminal = state([turn("settled")]);
    const harness = fixture({
      ...terminal,
      timeline: {
        ...terminal.timeline,
        runState: "running",
        activeTurnId: "settled",
      },
    });

    await expect(
      harness.service.list(scope, "thread-1"),
    ).resolves.toMatchObject({
      turns: [{ id: "settled" }],
      activeTurn: null,
    });
  });

  it("accepts a continuation admitted from the cursor-bearing request input", async () => {
    const harness = fixture(state([turn("one"), turn("two"), turn("three")]));
    const newest = await harness.rawService.list(scope, "thread-1", {
      pageSize: 2,
      environmentAuthority: {
        ...environmentAuthority,
        id: "first-invocation-grant",
        canonicalInputDigest: "first-input-digest",
        authorityDigest: "first-invocation-authority-digest",
      },
    });

    await expect(
      harness.rawService.list(scope, "thread-1", {
        pageSize: 2,
        cursor: newest.nextCursor!,
        environmentAuthority: {
          ...environmentAuthority,
          id: "cursor-invocation-grant",
          canonicalInputDigest: "cursor-input-digest",
          authorityDigest: "cursor-invocation-authority-digest",
        },
      }),
    ).resolves.toMatchObject({ turns: [{ id: "one" }], nextCursor: null });
  });

  it("rejects continuation authority changes without duplicate entry checks", async () => {
    const harness = fixture(state([turn("one"), turn("two")]));
    const first = await harness.service.list(scope, "thread-1", {
      pageSize: 1,
    });

    for (const changedAuthority of [
      {
        ...environmentAuthority,
        admittedEnvironmentIds: ["environment-1", "environment-2"],
      },
      {
        ...environmentAuthority,
        resolvedResourceRefs: [
          ...environmentAuthority.resolvedResourceRefs,
          {
            kind: "environment" as const,
            id: "environment-2",
            environmentId: "environment-2",
          },
        ],
      },
    ]) {
      await expect(
        harness.rawService.list(scope, "thread-1", {
          cursor: first.nextCursor!,
          pageSize: 1,
          environmentAuthority: changedAuthority,
        }),
      ).rejects.toMatchObject({ code: "cursor_invalid" });
    }
  });
  it("evicts the oldest lightweight cursor when the registry is full", async () => {
    const harness = fixture(
      state([turn("one"), turn("two")]),
      {},
      {
        maximumCursors: 2,
      },
    );
    const first = await harness.service.list(scope, "thread-1", {
      pageSize: 1,
    });
    const second = await harness.service.list(scope, "thread-1", {
      pageSize: 1,
    });
    const third = await harness.service.list(scope, "thread-1", {
      pageSize: 1,
    });

    await expect(
      harness.service.list(scope, "thread-1", {
        pageSize: 1,
        cursor: first.nextCursor!,
      }),
    ).rejects.toMatchObject({ code: "cursor_invalid" });
    await expect(
      harness.service.list(scope, "thread-1", {
        pageSize: 1,
        cursor: second.nextCursor!,
      }),
    ).resolves.toMatchObject({ turns: [{ id: "one" }] });
    expect(third.nextCursor).toMatch(/^thread_messages_/);
  });

  it("fills a page from normalized backend history without exposing its cursor", async () => {
    const olderItems = [item("u3", "three", "user", "older")];
    const harness = fixture(
      state([turn("five")], [], { previousCursor: "native-secret-1" }),
      {
        "native-secret-1": historyPage(
          [turn("three", "completed", 0, ["u3"]), turn("four")],
          olderItems,
          "native-secret-2",
          true,
        ),
        "native-secret-2": historyPage([turn("one"), turn("two")]),
      },
    );
    const newest = await harness.service.list(scope, "thread-1", {
      pageSize: 3,
    });
    expect(newest.turns.map(({ id }) => id)).toEqual(["three", "four", "five"]);
    expect(JSON.stringify(newest)).not.toContain("native-secret");
    const oldest = await harness.service.list(scope, "thread-1", {
      pageSize: 3,
      cursor: newest.nextCursor!,
    });
    expect(oldest.turns.map(({ id }) => id)).toEqual(["one", "two"]);
    expect(oldest.nextCursor).toBeNull();
  });

  it("rejects cursor use across principal, thread, page size, generation, and expiry", async () => {
    let now = 100;
    const harness = fixture(
      state([turn("one"), turn("two")]),
      {},
      { now: () => now },
    );
    const first = await harness.service.list(scope, "thread-1", {
      pageSize: 1,
    });
    const cursor = first.nextCursor!;
    await expect(
      harness.service.list(
        { ...scope, principalId: "principal-2" },
        "thread-1",
        { cursor, pageSize: 1 },
      ),
    ).rejects.toMatchObject({ code: "cursor_invalid" });
    await expect(
      harness.service.list(scope, "thread-2", { cursor, pageSize: 1 }),
    ).rejects.toMatchObject({ code: "cursor_invalid" });
    await expect(
      harness.service.list(scope, "thread-1", { cursor, pageSize: 2 }),
    ).rejects.toMatchObject({ code: "cursor_invalid" });

    harness.setState(
      state([turn("one"), turn("two")], [], { generation: "generation-2" }),
    );
    await expect(
      harness.service.list(scope, "thread-1", { cursor, pageSize: 1 }),
    ).rejects.toMatchObject({ code: "cursor_invalid" });

    harness.setState(state([turn("one"), turn("two")]));
    const expiring = (
      await harness.service.list(scope, "thread-1", { pageSize: 1 })
    ).nextCursor!;
    now = 111;
    await expect(
      harness.service.list(scope, "thread-1", {
        cursor: expiring,
        pageSize: 1,
      }),
    ).rejects.toMatchObject({ code: "cursor_invalid" });
  });

  it("binds cursors to the admitted environment and policy authority", async () => {
    const harness = fixture(state([turn("one"), turn("two")]));
    const first = await harness.service.list(scope, "thread-1", {
      pageSize: 1,
    });

    await expect(
      harness.rawService.list(scope, "thread-1", {
        cursor: first.nextCursor!,
        pageSize: 1,
        environmentAuthority: {
          ...environmentAuthority,
          policyIdentity: {
            ...environmentAuthority.policyIdentity,
            revision: 2,
          },
        },
      }),
    ).rejects.toMatchObject({ code: "cursor_invalid" });
    expect(harness.acquire).toHaveBeenCalledTimes(1);
  });

  it("bounds output and reports byte and entry truncation explicitly", async () => {
    const long = "🙂".repeat(40_000);
    const settledMessages = Array.from({ length: 20 }, (_, index) =>
      item(
        `message-${index}`,
        "turn-1",
        index % 2 ? "assistant" : "user",
        long,
      ),
    );
    const activeMessages = Array.from({ length: 20 }, (_, index) =>
      item(
        `active-message-${index}`,
        "active",
        index % 2 ? "assistant" : "user",
        long,
      ),
    );
    const messages = [...settledMessages, ...activeMessages];
    const harness = fixture(
      state(
        [
          turn(
            "turn-1",
            "completed",
            0,
            settledMessages.map(({ id }) => id),
          ),
          turn(
            "active",
            "in_progress",
            0,
            activeMessages.map(({ id }) => id),
          ),
        ],
        messages,
      ),
    );
    const page = await harness.service.list(scope, "thread-1");
    expect(serializedUtf8Bytes(page)).toBeLessThanOrEqual(
      MAXIMUM_THREAD_MESSAGES_OUTPUT_BYTES,
    );
    expect(page.turns[0]!.messages).toHaveLength(16);
    expect(page.turns[0]!.messagesTruncation).toEqual({
      truncated: true,
      omittedCount: 4,
      reason: "entry_limit",
    });
    expect(page.turns[0]!.messages[0]!.text.truncation).toMatchObject({
      truncated: true,
      reason: "byte_limit",
    });
    expect(page.activeTurn?.messages).toHaveLength(16);
    expect(page.activeTurn?.messagesTruncation).toEqual({
      truncated: true,
      omittedCount: 4,
      reason: "entry_limit",
    });
    expect(page.activeTurn?.messages[0]?.text.truncation).toMatchObject({
      truncated: true,
      reason: "byte_limit",
    });
    expect(
      Buffer.byteLength(page.turns[0]!.messages[0]!.text.text, "utf8") % 4,
    ).toBe(0);
  });

  it.each([0, 26, 1.5])("rejects invalid page size %s", async (pageSize) => {
    const harness = fixture(state([]));
    await expect(
      harness.service.list(scope, "thread-1", { pageSize }),
    ).rejects.toMatchObject({ code: "cursor_invalid" });
    expect(harness.acquire).not.toHaveBeenCalled();
  });
});
