import { turnSummaryExcerpt } from "../support/turn-summary-excerpt.js";
import { describe, expect, it } from "vitest";
import {
  ConversationProjector,
  projectedThreadForkSourceCapability,
  projectedTurnForkCapability,
} from "../../src/server/conversations/conversation-projector.js";
import type {
  BackendConversationSnapshot,
  BackendItem,
} from "../../src/shared/protocol/backend.js";
import type { DeliveryInputSnapshot } from "../../src/server/db/repositories/delivery-input-snapshot-repository.js";
import type { ContextExcerpt } from "../../src/shared/protocol/context-excerpts.js";
import {
  conversationTurnSchema,
  deliveryBatchMembersSchema,
  type DeliveryBatchMember,
  userMessageItemSchema,
} from "../../src/shared/protocol/conversation.js";
import { expandDeliveryBatch } from "../../src/shared/delivery-batch.js";
import { selectedSummarySource } from "../../src/server/conversations/turn-summary-source.js";

const reports = ["Neon", "Claude Opus"].map((label, index) => ({
  queuedInputId: `queued-${index}`,
  deliveryOperationId: `report-${index}`,
  text: "Same answer",
  origin: {
    kind: "agent_result" as const,
    callbackId: `callback-${index}`, sourceThreadId: `thread-${index}`, sourceThreadLabel: { text: label },
  },
  outcome: "completed" as const,
}));

function snapshot(): BackendConversationSnapshot {
  const item = {
    backendItemId: "assistant-1:0",
    backendTurnId: "user-1",
    semanticKind: "assistant_message",
    status: "completed",
    sourceOrder: 0,
    markdown: { text: "Hello" },
  } as BackendItem;
  return {
    orderedBackendTurnIds: ["user-1"],
    turnsById: {
      "user-1": {
        backendTurnId: "user-1",
        status: "completed",
        endedBy: "agent_settled",
        orderedBackendItemIds: [item.backendItemId],
      },
    },
    itemsById: { [item.backendItemId]: item },
    runState: "idle",
  };
}

describe("ConversationProjector", () => {
  it.each(["pi_sdk", "pi", "codex", "claude", "grok", "opencode", "antigravity"])(
    "keeps %s batch provenance and original message IDs across live, snapshot and historical projection",
    backendInstanceId => {
      const echo = "Agent result from another source: provider-only text";
      const members: DeliveryBatchMember[] = [
        reports[0]!,
        { queuedInputId: "user-queue", deliveryOperationId: "human", text: "Same answer" },
        reports[1]!,
      ];
      const projector = new ConversationProjector({
        backendInstanceId, bindingIdentity: "batch-binding",
        resolveDeliveryInputSnapshot: id => id === "parent" ? {
          tenantId: "tenant", principalId: "principal", threadId: "thread", deliveryOperationId: id,
          text: "Combined model prompt", batchMembers: members, contextExcerpts: [], taskContexts: [],
          attachments: [], fingerprint: "b".repeat(64), createdAt: 1,
        } : undefined,
      });
      const item: BackendItem = {
        backendItemId: "user", backendTurnId: "turn", semanticKind: "user_message",
        deliveryOperationId: "parent", status: "completed", sourceOrder: 0,
        content: [{ kind: "text", text: { text: echo } }],
      };
      const turn = { backendTurnId: "turn", orderedBackendItemIds: ["user"] };
      const page = {
        orderedBackendTurnIds: ["turn"],
        turnsById: { turn: { ...turn, status: "completed" as const, endedBy: "agent_settled" as const } },
        itemsById: { user: item },
      };
      projector.replace({ orderedBackendTurnIds: [], turnsById: {}, itemsById: {}, runState: "idle" }, -1);
      projector.apply({ handleSequence: 0, event: { type: "turn_started", turn: { ...turn, status: "in_progress" } } });
      const live = projector.apply({ handleSequence: 1, event: { type: "item_completed", item } });
      const expected = { deliveryOperationId: "parent", content: [], batchMembers: members };
      expect(live).toMatchObject({ kind: "events", events: [
        { type: "item_upsert", item: expected }, { type: "turn_upsert", turn: { orderedItemIds: [expect.any(String)] } },
      ] });
      const liveItem = userMessageItemSchema.parse(Object.values(projector.timeline().itemsById)[0]);
      const liveIds = expandDeliveryBatch(liveItem).map(child => child.id);
      const timeline = projector.replace({ ...page, runState: "idle" }, 2);
      const history = projector.projectHistoryPage(page, {
        branching: { availability: "unavailable", reason: { text: "Unavailable." } }, sourceRunState: "idle",
      });
      for (const source of [timeline, history]) {
        const [parent] = Object.values(source.itemsById);
        expect(parent).toMatchObject(expected);
        expect(JSON.stringify(parent)).not.toContain(echo);
        expect(JSON.stringify(parent)).not.toContain("Combined model prompt");
        const children = expandDeliveryBatch(userMessageItemSchema.parse(parent));
        expect(new Set(children.map(child => child.id)).size).toBe(members.length);
        expect(children.map(child => child.id)).toEqual(liveIds);
        expect(children.map(child => child.origin)).toEqual(members.map(member => member.origin));
        expect(children).toMatchObject(members.map(({ deliveryOperationId, text }) => ({
          deliveryOperationId, content: [{ kind: "text", text: { text } }],
        })));
        const summary = selectedSummarySource(source.turnsById[source.orderedTurnIds[0]!]!, source.itemsById, []);
        expect(summary?.userText).toBe(members.map(member => member.text).join("\n\n"));
      }
      const unrelated = projector.replace({
        ...page, itemsById: { user: { ...item, deliveryOperationId: "unrelated" } }, runState: "idle",
      }, 3);
      const [original] = Object.values(unrelated.itemsById);
      expect(original).not.toHaveProperty("batchMembers");
      expect(original).toMatchObject({ content: item.content });
    },
  );

  it("allows mixed authors while requiring a distinct parent and bounded, uniquely attributed members", () => {
    const a = reports[0]!;
    const b = reports[1]!;
    const human = { queuedInputId: "q", deliveryOperationId: "m", text: "Hello" };
    const batch = {
      id: "item", turnId: "turn", kind: "user_message", status: "completed", revision: 0,
      deliveryOperationId: "parent", content: [], batchMembers: reports,
    };
    expect(userMessageItemSchema.parse({ ...batch, batchMembers: [a, human] }).batchMembers).toEqual([a, human]);
    // Both attempts can be consumed. They share the admissions, while the
    // provider transcript contains two separately addressable sets of items.
    const original = expandDeliveryBatch(userMessageItemSchema.parse(batch));
    const linked = expandDeliveryBatch(userMessageItemSchema.parse({ ...batch, deliveryOperationId: "linked" }));
    expect(linked.map(item => item.deliveryOperationId)).toEqual(original.map(item => item.deliveryOperationId));
    expect(new Set([...original, ...linked].map(item => item.id)).size).toBe(4);
    const limit = 256 * 1024;
    const second = { queuedInputId: "q2", deliveryOperationId: "m2", text: "z".repeat(limit - 7) };
    expect(deliveryBatchMembersSchema.safeParse([human, second]).success).toBe(true);
    expect(deliveryBatchMembersSchema.safeParse([human, { ...second, text: second.text + "z" }]).success).toBe(false);
    expect(deliveryBatchMembersSchema.safeParse([{ ...a, text: human.text }, second]).success).toBe(false);
    for (const members of [
      [], [a], [a, a], [a, { ...b, origin: a.origin }],
      [a, { ...b, outcome: undefined }], [a, { ...b, text: "ä".repeat(32_769) }],
      [human, { ...human, queuedInputId: "q2", deliveryOperationId: "m2", text: "é".repeat(131_072) }],
    ]) {
      expect(deliveryBatchMembersSchema.safeParse(members).success).toBe(false);
    }
    for (const override of [
      { deliveryOperationId: undefined }, { deliveryOperationId: a.deliveryOperationId },
      { origin: a.origin }, { content: [{ kind: "text", text: { text: "also combined" } }] },
      { batchMembers: undefined },
    ]) {
      expect(userMessageItemSchema.safeParse({ ...batch, ...override }).success).toBe(false);
    }
  });

  it("retains completion-correlation-only updates without changing the browser timeline", () => {
    const projector = new ConversationProjector({ backendInstanceId: "backend", bindingIdentity: "binding" });
    const source = snapshot();
    const turn = {
      backendTurnId: "user-1",
      status: "in_progress" as const,
      orderedBackendItemIds: source.turnsById["user-1"]!.orderedBackendItemIds,
    };
    const initial = projector.replace({
      ...source,
      turnsById: { [turn.backendTurnId]: turn },
      activeBackendTurnId: turn.backendTurnId,
      runState: "running",
    }, -1);
    const turnId = initial.orderedTurnIds[0]!;
    expect(projector.backendTurns()[0]).not.toHaveProperty("completionCorrelations");

    const updates: Array<string[] | undefined> = [
      ["submit-operation"],
      ["submit-operation", "steer-operation"],
      ["steer-operation", "submit-operation"],
      ["steer-operation", "submit-operation"],
      undefined,
    ];
    for (const [handleSequence, completionCorrelations] of updates.entries()) {
      expect(projector.apply({ handleSequence, event: {
        type: "turn_updated", turn: {
          ...turn,
          ...(completionCorrelations ? { completionCorrelations } : {}),
        },
      } })).toEqual({ kind: "events", events: [] });
      expect(projector.backendTurns()[0]?.completionCorrelations).toEqual(completionCorrelations);
      expect(projector.timeline()).toEqual(initial);
      expect(projector.timeline().turnsById[turnId]).toBe(initial.turnsById[turnId]);
      expect(projector.timeline().turnsById[turnId]).not.toHaveProperty("completionCorrelations");
    }
  });

  it("preserves volatile throughput in snapshots and pages, publishes metric-only enrichment, and clears it on replacement", () => {
    const projector = new ConversationProjector({ backendInstanceId: "backend", bindingIdentity: "binding" });
    const source = snapshot();
    const initial = projector.replace(source, -1);
    const id = initial.orderedTurnIds[0]!;
    const throughput = { outputTokens: 200, requestDurationMs: 4000 };
    const turn = { ...source.turnsById["user-1"]!, throughput };
    expect(projector.apply({ handleSequence: 0, event: { type: "turn_completed", turn } })).toMatchObject({
      kind: "events", events: [{ type: "turn_upsert", turn: { id, revision: 1, throughput } }],
    });
    expect(projector.apply({ handleSequence: 1, event: { type: "turn_completed", turn } })).toEqual({ kind: "events", events: [] });
    const measured = { ...source, turnsById: { "user-1": turn } };
    const { runState: _runState, ...backendPage } = measured;
    const page = projector.projectHistoryPage(backendPage, {
      branching: { availability: "unavailable", reason: { text: "Unavailable" } }, sourceRunState: "idle",
    });
    expect(page.turnsById[id]?.throughput).toEqual(throughput);
    expect(projector.replace(measured, 1).turnsById[id]?.throughput).toEqual(throughput);
    expect(projector.replace(source, -1).turnsById[id]).not.toHaveProperty("throughput");
  });

  it("projects failure metadata without adding items, and publishes one-way diagnostic enrichment", () => {
    const projector = new ConversationProjector({ backendInstanceId: "backend", bindingIdentity: "binding" });
    const source = snapshot();
    const failed = { ...source.turnsById["user-1"]!, status: "failed" as const, endedBy: "failed" as const };
    const backend = { ...source, runState: "failed" as const, turnsById: { "user-1": failed } };
    const initial = projector.replace(backend, -1);
    const turnId = initial.orderedTurnIds[0]!;
    expect(initial.turnsById[turnId]?.failure?.message.text).toBe("The provider reported a failure but supplied no explanation.");
    const enriched = { ...failed, failure: { message: { text: "Unknown model" } } };
    const result = projector.apply({ handleSequence: 0, event: { type: "turn_updated", turn: enriched } });
    expect(result).toMatchObject({ kind: "events", events: [{ type: "turn_upsert", turn: { id: turnId, revision: 1, failure: enriched.failure } }] });
    expect(projector.timeline().itemsById).toEqual(initial.itemsById);
    expect(projector.timeline().turnsById[turnId]?.orderedItemIds).toEqual(initial.turnsById[turnId]?.orderedItemIds);
    const page = projector.projectHistoryPage({ orderedBackendTurnIds: backend.orderedBackendTurnIds, itemsById: backend.itemsById, turnsById: { "user-1": enriched } }, {
      branching: { availability: "unavailable", reason: { text: "Unavailable" } }, sourceRunState: "failed",
    });
    expect(page.turnsById[turnId]?.failure).toEqual(enriched.failure);
    expect(page.itemsById).toEqual(initial.itemsById);
    expect(projector.apply({ handleSequence: 1, event: { type: "turn_updated", turn: failed } })).toMatchObject({ kind: "resnapshot_required" });
  });

  it("retains assistant response classification only on the server across snapshots and updates", () => {
    const projector = new ConversationProjector({ backendInstanceId: "backend", bindingIdentity: "binding" });
    const source = snapshot();
    const item = source.itemsById["assistant-1:0"]!;
    if (item.semanticKind !== "assistant_message") throw new Error("Expected assistant fixture");
    const initial = projector.replace({ ...source, itemsById: {
      [item.backendItemId]: { ...item, responsePhase: "unclassified" },
    } }, -1);
    const browserItem = Object.values(initial.itemsById)[0]!;
    expect(browserItem).toMatchObject({ kind: "assistant_message", markdown: { text: "Hello" } });
    expect(browserItem).not.toHaveProperty("responsePhase");
    expect(projector.assistantItemsForTurn(item.backendTurnId)).toMatchObject([{ responsePhase: "unclassified" }]);

    const updated = projector.apply({ handleSequence: 0, event: {
      type: "item_updated", item: { ...item, responsePhase: "final" },
    } });
    expect(updated).toEqual({ kind: "events", events: [] });
    expect(projector.timeline()).toEqual(initial);
    expect(projector.timeline().itemsById[browserItem.id]).toBe(browserItem);
    expect(projector.assistantItemsForTurn(item.backendTurnId)).toMatchObject([{ responsePhase: "final" }]);

    const repeated = projector.apply({ handleSequence: 1, event: {
      type: "item_updated", item: { ...item, responsePhase: "final" },
    } });
    expect(repeated).toEqual({ kind: "events", events: [] });
    expect(projector.timeline()).toEqual(initial);
    expect(projector.timeline().itemsById[browserItem.id]).toBe(browserItem);

    const changedText = projector.apply({ handleSequence: 2, event: {
      type: "item_updated", item: { ...item, responsePhase: "provisional", markdown: { text: "Changed answer" } },
    } });
    expect(changedText).toMatchObject({ kind: "events", events: [{ type: "item_upsert", item: {
      id: browserItem.id, revision: browserItem.revision + 1, markdown: { text: "Changed answer" },
    } }] });
    expect(projector.timeline().itemsById[browserItem.id]).not.toHaveProperty("responsePhase");
  });

  it("projects live background work independently from turn completion and replaces it on a new generation", () => {
    const projector = new ConversationProjector({ backendInstanceId: "backend", bindingIdentity: "binding" });
    const activity = { state: "known" as const, agents: 1, commands: 1, other: 0 };
    const initial = projector.replace({ ...snapshot(), backgroundActivity: activity }, -1);
    expect(initial.backgroundActivity).toEqual(activity);
    expect(initial.runState).toBe("idle");
    const completed = { ...activity, agents: 0, commands: 0 };
    expect(projector.apply({ handleSequence: 0, event: {
      type: "background_activity_changed", activity: completed,
    } })).toEqual({ kind: "events", events: [{
      type: "background_activity_changed", generation: initial.generation, activity: completed,
    }] });
    expect(projector.timeline().backgroundActivity).toEqual(completed);
    expect(projector.timeline().turnsById).toEqual(initial.turnsById);
    expect(projector.replace(snapshot(), -1)).not.toHaveProperty("backgroundActivity");
  });

  it("preserves a genuine compaction summary and omits an absent one", () => {
    const projector = new ConversationProjector({
      backendInstanceId: "backend",
      bindingIdentity: "binding-compaction",
    });
    const summarized = {
      backendItemId: "compaction-with-summary",
      backendTurnId: "turn-1",
      semanticKind: "compaction" as const,
      status: "completed" as const,
      sourceOrder: 0,
      summary: { text: "A provider-authored summary" },
    };
    const marker = {
      backendItemId: "compaction-marker",
      backendTurnId: "turn-1",
      semanticKind: "compaction" as const,
      status: "completed" as const,
      sourceOrder: 1,
    };
    const projected = projector.replace(
      {
        orderedBackendTurnIds: ["turn-1"],
        turnsById: {
          "turn-1": {
            backendTurnId: "turn-1",
            status: "completed",
            endedBy: "agent_settled",
            orderedBackendItemIds: [
              summarized.backendItemId,
              marker.backendItemId,
            ],
          },
        },
        itemsById: {
          [summarized.backendItemId]: summarized,
          [marker.backendItemId]: marker,
        },
        runState: "idle",
      },
      -1,
    );
    const compactions = Object.values(projected.itemsById).filter(
      (item) => item.kind === "compaction",
    );

    expect(compactions).toHaveLength(2);
    expect(compactions[0]).toMatchObject({
      kind: "compaction",
      summary: { text: "A provider-authored summary" },
    });
    expect(compactions[1]).not.toHaveProperty("summary");
  });

  it("restores attachments and a question quote from common delivery snapshots", () => {
    const question: ContextExcerpt = {
      id: "889bc8f0-e331-4fe7-9e80-a38c4387afb9",
      excerpt: "Should I read both?",
      source: { kind: "conversation_message", itemId: "assistant-question", itemRevision: 3, quoteKind: "question" },
      locator: { kind: "text_quote" },
    };
    const imageDescriptor = {
      id: "2dff386b-2f0a-4cd2-acf1-3fc220b82947",
      kind: "image" as const,
      fileName: "photo.png",
      mediaType: "image/png" as const,
      byteSize: 123,
    };
    const fileDescriptor = {
      id: "2037ec40-5945-4639-889d-e68d1e6a1084",
      kind: "file" as const,
      fileName: "notes.bin",
      mediaType: "application/octet-stream" as const,
      byteSize: 42,
    };
    const snapshots = new Map<string, DeliveryInputSnapshot>([
      [
        "operation-image-only",
        {
          tenantId: "tenant-1",
          principalId: "principal-1",
          threadId: "thread-1",
          deliveryOperationId: "operation-image-only",
          text: "",
          contextExcerpts: [],
          taskContexts: [],
          attachments: [
            { descriptor: imageDescriptor, sha256: "a".repeat(64) },
          ],
          fingerprint: "b".repeat(64),
          createdAt: 1,
        },
      ],
      [
        "operation-mixed",
        {
          tenantId: "tenant-1",
          principalId: "principal-1",
          threadId: "thread-1",
          deliveryOperationId: "operation-mixed",
          text: "Read both",
          origin: {
            kind: "agent_result",
            callbackId: "callback-1",
            sourceThreadId: "worker-thread",
            sourceThreadLabel: { text: "Research agent" },
          },
          contextExcerpts: [question, turnSummaryExcerpt],
          taskContexts: [],
          attachments: [
            { descriptor: imageDescriptor, sha256: "a".repeat(64) },
            { descriptor: fileDescriptor, sha256: "c".repeat(64) },
          ],
          fingerprint: "d".repeat(64),
          createdAt: 2,
        },
      ],
    ]);
    const projector = new ConversationProjector({
      backendInstanceId: "local-codex",
      bindingIdentity: "binding-common-delivery",
      resolveDeliveryInputSnapshot: (operationId) => snapshots.get(operationId),
    });
    const imageOnly = {
      backendItemId: "item-image-only",
      backendTurnId: "turn-image-only",
      semanticKind: "user_message" as const,
      deliveryOperationId: "operation-image-only",
      status: "completed" as const,
      sourceOrder: 0,
      content: [
        { kind: "text" as const, text: { text: "coalesced manifest" } },
      ],
    };
    const mixed = {
      backendItemId: "item-mixed",
      backendTurnId: "turn-mixed",
      semanticKind: "user_message" as const,
      deliveryOperationId: "operation-mixed",
      status: "completed" as const,
      sourceOrder: 0,
      content: [{ kind: "image" as const, omitted: true as const }],
    };
    const timeline = projector.replace(
      {
        orderedBackendTurnIds: ["turn-image-only", "turn-mixed"],
        turnsById: {
          "turn-image-only": {
            backendTurnId: "turn-image-only",
            status: "completed",
            endedBy: "agent_settled",
            orderedBackendItemIds: [imageOnly.backendItemId],
          },
          "turn-mixed": {
            backendTurnId: "turn-mixed",
            status: "completed",
            endedBy: "agent_settled",
            orderedBackendItemIds: [mixed.backendItemId],
          },
        },
        itemsById: {
          [imageOnly.backendItemId]: imageOnly,
          [mixed.backendItemId]: mixed,
        },
        runState: "idle",
      },
      -1,
    );
    const userItems = Object.values(timeline.itemsById).filter(
      (item) => item.kind === "user_message",
    );
    expect(userItems[0]).toMatchObject({
      deliveryOperationId: "operation-image-only",
      content: [{ kind: "attachment", attachment: imageDescriptor }],
    });
    expect(userItems[1]).toMatchObject({
      deliveryOperationId: "operation-mixed",
      origin: {
        kind: "agent_result",
        callbackId: "callback-1",
        sourceThreadId: "worker-thread",
        sourceThreadLabel: { text: "Research agent" },
      },
      content: [
        { kind: "attachment", attachment: imageDescriptor },
        { kind: "attachment", attachment: fileDescriptor },
        { kind: "context_excerpt", excerpt: question },
        { kind: "context_excerpt", excerpt: turnSummaryExcerpt },
        { kind: "text", text: { text: "Read both" } },
      ],
    });

    const history = projector.projectHistoryPage(
      {
        orderedBackendTurnIds: ["turn-mixed"],
        turnsById: {
          "turn-mixed": {
            backendTurnId: "turn-mixed",
            status: "completed",
            endedBy: "agent_settled",
            orderedBackendItemIds: [mixed.backendItemId],
          },
        },
        itemsById: { [mixed.backendItemId]: mixed },
      },
      {
        branching: {
          availability: "unavailable",
          reason: { text: "Unavailable." },
        },
        sourceRunState: "idle",
      },
    );
    expect(Object.values(history.itemsById)[0]).toMatchObject({
      content: [
        { kind: "attachment", attachment: imageDescriptor },
        { kind: "attachment", attachment: fileDescriptor },
        { kind: "context_excerpt", excerpt: question },
        { kind: "context_excerpt", excerpt: turnSummaryExcerpt },
        { kind: "text", text: { text: "Read both" } },
      ],
    });
  });

  it.each(["pi", "codex", "claude", "grok", "opencode"])(
    "uses the same canonical Sedes-authored history projection for %s",
    (backendName) => {
      const operationId = `operation-${backendName}`;
      const descriptor = {
        id: "74e44bd7-94eb-4a14-8ef7-6ab01d68556f",
        kind: "image" as const,
        fileName: "shared.png",
        mediaType: "image/png" as const,
        byteSize: 77,
      };
      const projector = new ConversationProjector({
        backendInstanceId: `local-${backendName}`,
        bindingIdentity: `binding-${backendName}`,
        resolveDeliveryInputSnapshot: (candidate) =>
          candidate === operationId
            ? {
                tenantId: "tenant-1",
                principalId: "principal-1",
                threadId: "thread-1",
                deliveryOperationId: operationId,
                text: "Canonical prompt",
                contextExcerpts: [],
                taskContexts: [],
                attachments: [{ descriptor, sha256: "a".repeat(64) }],
                fingerprint: "b".repeat(64),
                createdAt: 1,
              }
            : undefined,
      });
      const backendItem: BackendItem = {
        backendItemId: "user-item",
        backendTurnId: "turn-1",
        semanticKind: "user_message",
        deliveryOperationId: operationId,
        status: "completed",
        sourceOrder: 0,
        content: [
          {
            kind: "text",
            text: { text: `provider-specific ${backendName} echo` },
          },
        ],
      };
      const timeline = projector.replace(
        {
          orderedBackendTurnIds: ["turn-1"],
          turnsById: {
            "turn-1": {
              backendTurnId: "turn-1",
              status: "completed",
              endedBy: "agent_settled",
              orderedBackendItemIds: [backendItem.backendItemId],
            },
          },
          itemsById: { [backendItem.backendItemId]: backendItem },
          runState: "idle",
        },
        -1,
      );
      expect(Object.values(timeline.itemsById)[0]).toMatchObject({
        deliveryOperationId: operationId,
        content: [
          { kind: "attachment", attachment: descriptor },
          { kind: "text", text: { text: "Canonical prompt" } },
        ],
      });
      expect(JSON.stringify(timeline)).not.toContain("provider-specific");
    },
  );

  it.each(["pi", "codex", "claude", "grok", "opencode"])(
    "restores page response history only through authenticated delivery correlation for %s",
    backendName => {
      const origin = { kind: "page_response" as const, pageId: "a6081ea9-e9f2-4b07-b2b2-b65062838998", revision: 2, title: "Options" };
      const text = "  /review selected answer\n  ";
      const echo = `Page response from Options (revision 2):\n\n${text}`;
      const projector = new ConversationProjector({
        backendInstanceId: `local-${backendName}`, bindingIdentity: `page-binding-${backendName}`,
        resolveDeliveryInputSnapshot: candidate => candidate === "page-operation" ? {
          tenantId: "tenant-1", principalId: "principal-1", threadId: "thread-1", deliveryOperationId: candidate,
          text, origin, contextExcerpts: [], taskContexts: [], attachments: [], fingerprint: "b".repeat(64), createdAt: 1,
        } : undefined,
      });
      const item: BackendItem = {
        backendItemId: "page-user", backendTurnId: "page-turn", semanticKind: "user_message",
        deliveryOperationId: "page-operation", status: "completed", sourceOrder: 0,
        content: [{ kind: "text", text: { text: echo } }],
      };
      const page = {
        orderedBackendTurnIds: ["page-turn"],
        turnsById: { "page-turn": { backendTurnId: "page-turn", status: "completed" as const,
          endedBy: "agent_settled" as const, orderedBackendItemIds: [item.backendItemId] } },
        itemsById: { [item.backendItemId]: item },
      };
      const timeline = projector.replace({ ...page, runState: "idle" }, -1);
      const expected = { origin, deliveryOperationId: "page-operation", content: [{ kind: "text", text: { text } }] };
      expect(Object.values(timeline.itemsById)[0]).toMatchObject(expected);
      const history = projector.projectHistoryPage(page, {
        branching: { availability: "unavailable", reason: { text: "Unavailable." } }, sourceRunState: "idle",
      });
      expect(Object.values(history.itemsById)[0]).toMatchObject(expected);
      const { deliveryOperationId: _operationId, ...uncorrelated } = item;
      const ordinary = projector.replace({ ...page, itemsById: { [item.backendItemId]: uncorrelated }, runState: "idle" }, 0);
      expect(Object.values(ordinary.itemsById)[0]).not.toHaveProperty("origin");
      expect(Object.values(ordinary.itemsById)[0]).toMatchObject({ content: [{ kind: "text", text: { text: echo } }] });
    },
  );

  it("offers fork descriptors only for agent-settled completed turns", () => {
    const branching = {
      availability: "available" as const,
      boundaries: [
        "selected_completed_turn" as const,
        "latest_provider_snapshot" as const,
      ],
      method: "provider_native" as const,
      sourceMustBeIdle: true,
      settingsInheritance: "native" as const,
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
      childIdentity: "application_reserved" as const,
      creationRecovery: "idempotent" as const,
    };
    for (const [status, endedBy, available] of [
      ["completed", "agent_settled", true],
      ["completed", "steer", false],
      ["completed", undefined, false],
      ["interrupted", "interrupted", false],
      ["in_progress", undefined, false],
    ] as const) {
      expect(
        projectedTurnForkCapability({
          itemsById: {},
          turn: {
            id: "turn-eligibility",
            revision: 0,
            status,
            ...(endedBy ? { endedBy } : {}),
            orderedItemIds: [],
          },
          branching,
          sourceRunState: "idle",
        }).available,
      ).toBe(available);
    }
    // A backend can withhold one completed turn that has no exact boundary.
    const reason = { text: "This turn has no exact fork boundary." };
    expect(projectedTurnForkCapability({
      itemsById: {},
      turn: { id: "turn-unforkable", revision: 2, status: "completed", endedBy: "agent_settled", forkUnavailableReason: reason, orderedItemIds: [] },
      branching,
      sourceRunState: "idle",
    })).toEqual({ sourceTurnId: "turn-unforkable", expectedTurnRevision: 2, available: false, unavailableReason: reason });
  });

  it("carries a backend turn's fork unavailability into the normalized turn", () => {
    const backend = snapshot();
    const reason = { text: "This turn has no exact fork boundary." };
    backend.turnsById["user-1"] = { ...backend.turnsById["user-1"]!, forkUnavailableReason: reason };
    const projector = new ConversationProjector({ backendInstanceId: "backend", bindingIdentity: "binding" });
    const initial = projector.replace(backend, -1);
    const [turnId] = initial.orderedTurnIds;
    expect(initial.turnsById[turnId!]).toMatchObject({ forkUnavailableReason: reason });
    const page = projector.projectHistoryPage({ orderedBackendTurnIds: backend.orderedBackendTurnIds, itemsById: backend.itemsById,
      turnsById: backend.turnsById }, { branching: { availability: "unavailable", reason: { text: "Unavailable" } }, sourceRunState: "idle" });
    expect(page.turnsById[turnId!]).toMatchObject({ forkUnavailableReason: reason });
  });

  it("publishes a fork unavailability that is added or cleared without any other turn change", () => {
    const backend = snapshot();
    const projector = new ConversationProjector({ backendInstanceId: "backend", bindingIdentity: "binding" });
    const [turnId] = projector.replace(backend, -1).orderedTurnIds;
    const reason = { text: "Claude cannot fork before its latest compaction." };
    const marked = { ...backend.turnsById["user-1"]!, forkUnavailableReason: reason };
    expect(projector.apply({ handleSequence: 0, event: { type: "turn_updated", turn: marked } })).toMatchObject({
      kind: "events", events: [{ type: "turn_upsert", turn: { id: turnId, revision: 1, forkUnavailableReason: reason } }] });
    expect(projector.timeline().turnsById[turnId!]).toMatchObject({ forkUnavailableReason: reason });
    const cleared = projector.apply({ handleSequence: 1, event: { type: "turn_updated", turn: backend.turnsById["user-1"]! } });
    expect(cleared).toMatchObject({ kind: "events", events: [{ type: "turn_upsert", turn: { id: turnId, revision: 2 } }] });
    expect(projector.timeline().turnsById[turnId!]).not.toHaveProperty("forkUnavailableReason");
  });

  it("carries a fork unavailability only on a completed turn", () => {
    const backend = snapshot();
    const running = { backendTurnId: "user-1", status: "in_progress" as const,
      orderedBackendItemIds: backend.turnsById["user-1"]!.orderedBackendItemIds };
    backend.turnsById["user-1"] = running;
    backend.runState = "running";
    backend.activeBackendTurnId = "user-1";
    const projector = new ConversationProjector({ backendInstanceId: "backend", bindingIdentity: "binding" });
    const [turnId] = projector.replace(backend, -1).orderedTurnIds;
    // A live event is not schema-checked at this boundary; the projection is.
    const reason = { text: "This turn has no exact fork boundary." };
    projector.apply({ handleSequence: 0, event: { type: "turn_updated", turn: { ...running, forkUnavailableReason: reason } } });
    const turn = projector.timeline().turnsById[turnId!]!;
    expect(turn).toMatchObject({ status: "in_progress" });
    expect(turn).not.toHaveProperty("forkUnavailableReason");
    expect(conversationTurnSchema.safeParse(turn).success).toBe(true);
  });

  it("allows active historical forks but keeps reconciling fail-closed", () => {
    const branching = {
      availability: "available" as const,
      boundaries: [
        "selected_completed_turn" as const,
        "latest_provider_snapshot" as const,
      ],
      method: "provider_native" as const,
      sourceMustBeIdle: false,
      settingsInheritance: "native" as const,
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
      childIdentity: "application_reserved" as const,
      creationRecovery: "idempotent" as const,
    };
    const turn = {
      id: "turn-settled-before-active",
      revision: 0,
      status: "completed" as const,
      endedBy: "agent_settled" as const,
      orderedItemIds: [],
    };

    for (const sourceMustBeIdle of [true, false]) {
      for (const sourceRunState of ["failed", "disconnected", "reconciling"] as const) {
        const expected = sourceRunState === "failed";
        expect(projectedTurnForkCapability({ turn, itemsById: {}, branching: { ...branching, sourceMustBeIdle }, sourceRunState }).available).toBe(expected);
        const projected = projectedThreadForkSourceCapability({ branching: { ...branching, sourceMustBeIdle }, sourceRunState });
        expect(projected.selectedCompletedTurn.available).toBe(expected);
        expect(projected.latestProviderSnapshot.available).toBe(expected);
      }
    }

    expect(
      projectedTurnForkCapability({
        itemsById: {},
        turn,
        branching,
        sourceRunState: "running",
      }),
    ).toMatchObject({ available: true });
    expect(
      projectedThreadForkSourceCapability({
        branching,
        sourceRunState: "running",
      }),
    ).toEqual({
      selectedCompletedTurn: { available: true },
      latestProviderSnapshot: { available: true },
    });
    expect(
      projectedTurnForkCapability({
        itemsById: {},
        turn,
        branching,
        sourceRunState: "reconciling",
      }),
    ).toMatchObject({
      available: false,
      unavailableReason: {
        text: "The source thread must be idle before it can be forked.",
      },
    });
    expect(
      projectedThreadForkSourceCapability({
        branching,
        sourceRunState: "reconciling",
      }),
    ).toEqual({
      selectedCompletedTurn: {
        available: false,
        unavailableReason: {
          text: "The source thread must be idle before it can be forked.",
        },
      },
      latestProviderSnapshot: {
        available: false,
        unavailableReason: {
          text: "The source thread must be idle before it can be forked.",
        },
      },
    });
  });

  it("preserves authenticated agent-tool correlation in normalized items", () => {
    const projector = new ConversationProjector({
      backendInstanceId: "local-pi",
      bindingIdentity: "binding-agent-tool",
    });
    const backendItemId = "assistant-agent-tool:0";
    const timeline = projector.replace(
      {
        orderedBackendTurnIds: ["user-agent-tool"],
        turnsById: {
          "user-agent-tool": {
            backendTurnId: "user-agent-tool",
            status: "completed",
            orderedBackendItemIds: [backendItemId],
          },
        },
        itemsById: {
          [backendItemId]: {
            backendItemId,
            backendTurnId: "user-agent-tool",
            semanticKind: "tool",
            status: "completed",
            sourceOrder: 0,
            phase: "completed",
            toolName: { text: "Reference check" },
            title: { text: "Reference check" },
            category: "other",
            agentToolInvocation: {
              toolId: "reference.check",
              schemaVersion: 3,
              invocationId: "inv-projected",
            },
          },
        },
        runState: "idle",
      },
      -1,
    );
    const item = timeline.itemsById[Object.keys(timeline.itemsById)[0]!];
    expect(item).toMatchObject({
      kind: "tool",
      agentToolInvocation: {
        toolId: "reference.check",
        schemaVersion: 3,
        invocationId: "inv-projected",
      },
    });
  });

  it("preserves ordered reasoning summaries separately from detailed content", () => {
    const projector = new ConversationProjector({
      backendInstanceId: "local-codex",
      bindingIdentity: "binding-reasoning-summary",
    });
    const backendItemId = "reasoning-1";
    const timeline = projector.replace(
      {
        orderedBackendTurnIds: ["turn-1"],
        turnsById: {
          "turn-1": {
            backendTurnId: "turn-1",
            status: "completed",
            endedBy: "agent_settled",
            orderedBackendItemIds: [backendItemId],
          },
        },
        itemsById: {
          [backendItemId]: {
            backendItemId,
            backendTurnId: "turn-1",
            semanticKind: "reasoning",
            status: "completed",
            sourceOrder: 0,
            summaryParts: [{ text: "First" }, { text: "Second" }],
            markdown: { text: "Detailed reasoning" },
          },
        },
        runState: "idle",
      },
      -1,
    );

    expect(Object.values(timeline.itemsById)[0]).toMatchObject({
      kind: "reasoning",
      summaryParts: [{ text: "First" }, { text: "Second" }],
      markdown: { text: "Detailed reasoning" },
    });
  });

  it("introduces a live user item before later assistant content without requiring a resnapshot", () => {
    const projector = new ConversationProjector({
      backendInstanceId: "local-pi",
      bindingIdentity: "binding-1",
    });
    projector.replace(
      {
        orderedBackendTurnIds: [],
        turnsById: {},
        itemsById: {},
        runState: "idle",
      },
      -1,
    );
    const turnStarted = projector.apply({
      handleSequence: 0,
      event: {
        type: "turn_started",
        turn: {
          backendTurnId: "turn-live",
          status: "in_progress",
          orderedBackendItemIds: ["turn-live:user"],
        },
      },
    });
    const user = projector.apply({
      handleSequence: 1,
      event: {
        type: "item_completed",
        item: {
          backendItemId: "turn-live:user",
          backendTurnId: "turn-live",
          semanticKind: "user_message",
          deliveryOperationId: "delivery-operation-1",
          status: "completed",
          sourceOrder: 0,
          content: [{ kind: "text", text: { text: "Question" } }],
        },
      },
    });
    const assistant = projector.apply({
      handleSequence: 2,
      event: {
        type: "item_started",
        item: {
          backendItemId: "turn-live:assistant",
          backendTurnId: "turn-live",
          semanticKind: "assistant_message",
          status: "streaming",
          sourceOrder: 1,
          markdown: { text: "Partial" },
        },
      },
    });
    expect(
      Object.values(projector.timeline().itemsById).find(
        (item) => item.kind === "user_message",
      ),
    ).toMatchObject({ deliveryOperationId: "delivery-operation-1" });

    expect(turnStarted.kind).toBe("events");
    expect(user.kind).toBe("events");
    expect(assistant.kind).toBe("events");
    expect(turnStarted).toMatchObject({
      kind: "events",
      events: [
        {
          type: "turn_upsert",
          turn: { revision: 0, orderedItemIds: [] },
        },
      ],
    });
    expect(
      user.kind === "events" ? user.events.map(({ type }) => type) : [],
    ).toEqual(["item_upsert", "turn_upsert"]);
    if (user.kind === "events") {
      const item = user.events[0];
      const turn = user.events[1];
      expect(item?.type).toBe("item_upsert");
      expect(turn).toMatchObject({
        type: "turn_upsert",
        turn: {
          revision: 1,
          orderedItemIds:
            item?.type === "item_upsert" ? [item.item.id] : undefined,
        },
      });
    }
    const timeline = projector.timeline();
    const turn = timeline.turnsById[timeline.orderedTurnIds[0]!]!;
    expect(
      turn.orderedItemIds.map((itemId) => timeline.itemsById[itemId]?.kind),
    ).toEqual(["user_message", "assistant_message"]);
  });

  it("emits an item before an existing turn first references it", () => {
    const projector = new ConversationProjector({
      backendInstanceId: "local-codex",
      bindingIdentity: "binding-existing-turn",
    });
    const first = {
      backendItemId: "turn-existing:first",
      backendTurnId: "turn-existing",
      semanticKind: "user_message",
      status: "completed",
      sourceOrder: 0,
      content: [{ kind: "text", text: { text: "Question" } }],
    } as BackendItem;
    projector.replace(
      {
        orderedBackendTurnIds: ["turn-existing"],
        turnsById: {
          "turn-existing": {
            backendTurnId: "turn-existing",
            status: "in_progress",
            orderedBackendItemIds: [first.backendItemId],
          },
        },
        itemsById: { [first.backendItemId]: first },
        runState: "running",
        activeBackendTurnId: "turn-existing",
      },
      -1,
    );

    const expandedTurn = projector.apply({
      handleSequence: 0,
      event: {
        type: "turn_updated",
        turn: {
          backendTurnId: "turn-existing",
          status: "in_progress",
          orderedBackendItemIds: [first.backendItemId, "turn-existing:reply"],
        },
      },
    });
    expect(expandedTurn).toEqual({ kind: "events", events: [] });
    expect(
      projector.timeline().turnsById[projector.timeline().orderedTurnIds[0]!]!,
    ).toMatchObject({ status: "in_progress", revision: 0 });

    const reply = projector.apply({
      handleSequence: 1,
      event: {
        type: "item_completed",
        item: {
          backendItemId: "turn-existing:reply",
          backendTurnId: "turn-existing",
          semanticKind: "assistant_message",
          status: "completed",
          sourceOrder: 1,
          markdown: { text: "Answer" },
        },
      },
    });
    expect(
      reply.kind === "events" ? reply.events.map(({ type }) => type) : [],
    ).toEqual(["item_upsert", "turn_upsert"]);
    if (reply.kind === "events") {
      const item = reply.events[0];
      const turn = reply.events[1];
      expect(item?.type).toBe("item_upsert");
      expect(turn).toMatchObject({
        type: "turn_upsert",
        turn: {
          revision: 1,
          status: "in_progress",
          orderedItemIds:
            item?.type === "item_upsert"
              ? [
                  projector.timeline().turnsById[
                    projector.timeline().orderedTurnIds[0]!
                  ]!.orderedItemIds[0],
                  item.item.id,
                ]
              : undefined,
        },
      });
    }

    const terminalTurn = projector.apply({
      handleSequence: 2,
      event: {
        type: "turn_completed",
        turn: {
          backendTurnId: "turn-existing",
          status: "completed",
          endedBy: "agent_settled",
          orderedBackendItemIds: [first.backendItemId, "turn-existing:reply"],
        },
      },
    });
    expect(terminalTurn).toMatchObject({
      kind: "events",
      events: [
        {
          type: "turn_upsert",
          turn: {
            revision: 2,
            status: "completed",
            endedBy: "agent_settled",
          },
        },
      ],
    });
  });

  it("fails closed when settlement leaves referenced items unresolved", () => {
    const terminal = new ConversationProjector({
      backendInstanceId: "local-codex",
      bindingIdentity: "binding-terminal-gap",
    });
    terminal.replace(
      {
        orderedBackendTurnIds: [],
        turnsById: {},
        itemsById: {},
        runState: "idle",
      },
      -1,
    );
    expect(
      terminal.apply({
        handleSequence: 0,
        event: {
          type: "turn_completed",
          turn: {
            backendTurnId: "turn-terminal-gap",
            status: "completed",
            endedBy: "agent_settled",
            orderedBackendItemIds: ["missing-terminal-item"],
          },
        },
      }),
    ).toEqual({
      kind: "resnapshot_required",
      reason: "backend_turn_items_unresolved_at_settlement",
    });

    const idle = new ConversationProjector({
      backendInstanceId: "local-pi",
      bindingIdentity: "binding-idle-gap",
    });
    idle.replace(
      {
        orderedBackendTurnIds: [],
        turnsById: {},
        itemsById: {},
        runState: "idle",
      },
      -1,
    );
    expect(
      idle.apply({
        handleSequence: 0,
        event: {
          type: "turn_started",
          turn: {
            backendTurnId: "turn-idle-gap",
            status: "in_progress",
            orderedBackendItemIds: ["missing-idle-item"],
          },
        },
      }),
    ).toMatchObject({ kind: "events" });
    expect(
      idle.apply({
        handleSequence: 1,
        event: {
          type: "run_state_changed",
          state: "running",
          activeBackendTurnId: "turn-idle-gap",
        },
      }),
    ).toMatchObject({ kind: "events" });
    expect(idle.timeline().runState).toBe("running");
    expect(
      idle.apply({
        handleSequence: 2,
        event: { type: "run_state_changed", state: "idle" },
      }),
    ).toEqual({
      kind: "resnapshot_required",
      reason: "backend_turn_items_unresolved_at_settlement",
    });
    expect(idle.timeline().runState).toBe("running");
  });

  it("uses stable opaque durable identity across authoritative generations", () => {
    const projector = new ConversationProjector({
      backendInstanceId: "local-pi",
      bindingIdentity: "binding-1",
    });
    const first = projector.replace(snapshot(), 4);
    const second = projector.replace(snapshot(), 9);

    expect(second.generation).not.toBe(first.generation);
    expect(second.orderedTurnIds).toEqual(first.orderedTurnIds);
    expect(Object.keys(second.itemsById)).toEqual(Object.keys(first.itemsById));
    expect(JSON.stringify(second)).not.toContain("assistant-1");
    expect(JSON.stringify(second)).not.toContain("user-1");
  });

  it("keeps a live completed turn locator stable after reconstruction", () => {
    const projector = new ConversationProjector({
      backendInstanceId: "local-pi",
      bindingIdentity: "binding-live-restart",
    });
    projector.replace(
      {
        orderedBackendTurnIds: [],
        turnsById: {},
        itemsById: {},
        runState: "idle",
      },
      -1,
    );
    projector.apply({
      handleSequence: 0,
      event: {
        type: "turn_started",
        turn: {
          backendTurnId: "live-durable-turn",
          status: "in_progress",
          orderedBackendItemIds: [],
        },
      },
    });
    projector.apply({
      handleSequence: 1,
      event: {
        type: "turn_completed",
        turn: {
          backendTurnId: "live-durable-turn",
          status: "completed",
          endedBy: "agent_settled",
          orderedBackendItemIds: [],
        },
      },
    });
    const liveTurnId = projector.timeline().orderedTurnIds[0]!;

    const reconstructed = projector.replace(
      {
        orderedBackendTurnIds: ["live-durable-turn"],
        turnsById: {
          "live-durable-turn": {
            backendTurnId: "live-durable-turn",
            status: "completed",
            endedBy: "agent_settled",
            orderedBackendItemIds: [],
          },
        },
        itemsById: {},
        runState: "idle",
      },
      -1,
    );
    expect(reconstructed.orderedTurnIds).toEqual([liveTurnId]);
  });

  it("normalizes paged history with the same durable identities and no backend IDs", () => {
    const projector = new ConversationProjector({
      backendInstanceId: "local-pi",
      bindingIdentity: "binding-1",
    });
    const live = projector.replace(snapshot(), 4);
    const page = projector.projectHistoryPage(
      {
        orderedBackendTurnIds: snapshot().orderedBackendTurnIds,
        turnsById: snapshot().turnsById,
        itemsById: snapshot().itemsById,
        previousCursor: "backend-native-cursor",
      },
      {
        branching: {
          availability: "available",
          boundaries: ["selected_completed_turn"],
          method: "provider_native",
          sourceMustBeIdle: true,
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
          creationRecovery: "idempotent",
        },
        sourceRunState: "idle",
      },
    );

    expect(page.orderedTurnIds).toEqual(live.orderedTurnIds);
    expect(Object.keys(page.itemsById)).toEqual(Object.keys(live.itemsById));
    expect(page.previousCursor).toBe("backend-native-cursor");
    expect(page.forksByTurnId[page.orderedTurnIds[0]!]).toMatchObject({
      available: true,
      expectedTurnRevision: 0,
    });
    expect(JSON.stringify(page.turnsById)).not.toContain("user-1");
    expect(JSON.stringify(page.itemsById)).not.toContain("assistant-1");
  });

  it("keeps one provisional item identity through full replacement updates", () => {
    const projector = new ConversationProjector({
      backendInstanceId: "local-pi",
      bindingIdentity: "binding-1",
    });
    projector.replace(
      {
        orderedBackendTurnIds: ["user-1"],
        turnsById: {
          "user-1": {
            backendTurnId: "user-1",
            status: "in_progress",
            orderedBackendItemIds: [],
          },
        },
        itemsById: {},
        runState: "running",
        activeBackendTurnId: "user-1",
      },
      -1,
    );

    const start = projector.apply({
      handleSequence: 0,
      event: {
        type: "item_started",
        item: {
          backendItemId: "stream:0",
          backendTurnId: "user-1",
          semanticKind: "command",
          status: "streaming",
          sourceOrder: 0,
          phase: "arguments_streaming",
          command: { text: "npm" },
        } as BackendItem,
      },
    });
    const update = projector.apply({
      handleSequence: 1,
      event: {
        type: "item_updated",
        item: {
          backendItemId: "stream:0",
          backendTurnId: "user-1",
          semanticKind: "command",
          status: "streaming",
          sourceOrder: 0,
          phase: "result_streaming",
          command: { text: "npm test" },
          output: { text: "passing" },
        } as BackendItem,
      },
    });

    expect(start.kind).toBe("events");
    expect(update.kind).toBe("events");
    const startItem =
      start.kind === "events" && start.events[0]?.type === "item_upsert"
        ? start.events[0].item
        : undefined;
    const updatedItem =
      update.kind === "events" && update.events[0]?.type === "item_upsert"
        ? update.events[0].item
        : undefined;
    expect(updatedItem?.id).toBe(startItem?.id);
    expect(updatedItem?.revision).toBe(1);
    expect(updatedItem).toMatchObject({
      kind: "command",
      output: { text: "passing" },
    });
  });

  it("requests a resnapshot for sequence gaps and state regression", () => {
    const projector = new ConversationProjector({
      backendInstanceId: "local-pi",
      bindingIdentity: "binding-1",
    });
    projector.replace(snapshot(), -1);
    expect(
      projector.apply({
        handleSequence: 2,
        event: { type: "run_state_changed", state: "idle" },
      }),
    ).toEqual({
      kind: "resnapshot_required",
      reason: "backend_sequence_gap",
    });
    expect(
      projector.apply({
        handleSequence: 0,
        event: { type: "resnapshot_required", reason: "sequence_gap" },
      }),
    ).toEqual({
      kind: "resnapshot_required",
      reason: "projector_invalidated",
    });
  });

  it.each(["buffer_overflow", "history_changed", "sequence_gap"] as const)(
    "preserves an explicit %s resnapshot cause across a noncontiguous sequence",
    (reason) => {
      const projector = new ConversationProjector({ backendInstanceId: "local-pi", bindingIdentity: "binding-1" });
      projector.replace(snapshot(), -1);
      expect(projector.apply({ handleSequence: 9, event: { type: "resnapshot_required", reason } }))
        .toEqual({ kind: "resnapshot_required", reason });
    },
  );

  it("leaves the prior generation intact when replacement validation fails", () => {
    const projector = new ConversationProjector({
      backendInstanceId: "local-pi",
      bindingIdentity: "binding-1",
    });
    const installed = projector.replace(snapshot(), 2);
    expect(() =>
      projector.replace(
        {
          ...snapshot(),
          turnsById: {},
        },
        8,
      ),
    ).toThrow("Backend timeline references a missing turn.");
    expect(projector.timeline()).toEqual(installed);
  });

  it("advances a duplicate backend turn event without emitting a new revision", () => {
    const projector = new ConversationProjector({
      backendInstanceId: "local-pi",
      bindingIdentity: "binding-1",
    });
    const installed = projector.replace(snapshot(), -1);
    const result = projector.apply({
      handleSequence: 0,
      event: {
        type: "turn_completed",
        turn: snapshot().turnsById["user-1"]!,
      },
    });

    expect(result).toEqual({ kind: "events", events: [] });
    expect(projector.timeline().turnsById).toEqual(installed.turnsById);
    expect(
      projector.apply({
        handleSequence: 1,
        event: { type: "run_state_changed", state: "idle" },
      }),
    ).toMatchObject({ kind: "events" });
  });

  it("invalidates semantic identity changes and turn reordering", () => {
    const projector = new ConversationProjector({
      backendInstanceId: "local-pi",
      bindingIdentity: "binding-1",
    });
    projector.replace(snapshot(), -1);
    expect(
      projector.apply({
        handleSequence: 0,
        event: {
          type: "item_updated",
          item: {
            ...snapshot().itemsById["assistant-1:0"]!,
            semanticKind: "reasoning",
            markdown: { text: "Changed kind" },
          } as BackendItem,
        },
      }),
    ).toMatchObject({
      kind: "resnapshot_required",
      reason: "backend_item_identity_changed",
    });

    const ordered = new ConversationProjector({
      backendInstanceId: "local-pi",
      bindingIdentity: "binding-2",
    });
    const first = snapshot().itemsById["assistant-1:0"]!;
    const second = {
      ...first,
      backendItemId: "assistant-1:1",
      sourceOrder: 1,
      markdown: { text: "Second" },
    } as BackendItem;
    ordered.replace(
      {
        ...snapshot(),
        turnsById: {
          "user-1": {
            ...snapshot().turnsById["user-1"]!,
            orderedBackendItemIds: [first.backendItemId, second.backendItemId],
          },
        },
        itemsById: {
          [first.backendItemId]: first,
          [second.backendItemId]: second,
        },
      },
      -1,
    );
    expect(
      ordered.apply({
        handleSequence: 0,
        event: {
          type: "turn_completed",
          turn: {
            ...snapshot().turnsById["user-1"]!,
            status: "completed",
            orderedBackendItemIds: [second.backendItemId, first.backendItemId],
          },
        },
      }),
    ).toMatchObject({
      kind: "resnapshot_required",
      reason: "backend_turn_identity_changed",
    });
  });

  it("accepts an authoritative started-at timestamp after an identity-only turn receipt", () => {
    const initial = snapshot();
    const backendTurn = initial.turnsById["user-1"]!;
    const projector = new ConversationProjector({
      backendInstanceId: "codex-local-uds",
      bindingIdentity: "binding-started-at",
    });
    const identityOnlyTurn = {
      backendTurnId: backendTurn.backendTurnId,
      status: "in_progress" as const,
      orderedBackendItemIds: backendTurn.orderedBackendItemIds,
    };
    projector.replace(
      {
        ...initial,
        runState: "running",
        activeBackendTurnId: backendTurn.backendTurnId,
        turnsById: {
          [backendTurn.backendTurnId]: identityOnlyTurn,
        },
      },
      -1,
    );

    const result = projector.apply({
      handleSequence: 0,
      event: {
        type: "turn_started",
        turn: {
          ...identityOnlyTurn,
          startedAt: "2026-08-04T02:43:54.000Z",
        },
      },
    });

    expect(result).toMatchObject({ kind: "events" });
    expect(Object.values(projector.timeline().turnsById)).toContainEqual(
      expect.objectContaining({
        startedAt: "2026-08-04T02:43:54.000Z",
      }),
    );
    expect(
      projector.apply({
        handleSequence: 1,
        event: { type: "turn_updated", turn: identityOnlyTurn },
      }),
    ).toMatchObject({
      kind: "resnapshot_required",
      reason: "backend_turn_identity_changed",
    });
  });
});
