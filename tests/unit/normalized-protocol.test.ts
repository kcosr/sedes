import { describe, expect, it } from "vitest";
import {
  COMPOSER_ATTACHMENT_POLICY,
  SEDES_CLIENT_PROTOCOL_VERSION,
  ARCHIVE_IMPACT_TASK_SUMMARY_LIMIT,
  TASK_DETAILS_MAX_CHARACTERS,
  TASK_FILES_MAX_COUNT,
  TASK_FILE_MAX_PATH_BYTES,
  backendItemSchema,
  backendConversationSnapshotSchema,
  backendPresentationSchema,
  backendHistoryPageSchema,
  backendConversationEventSchema,
  backendTurnSchema,
  activityDetailModeSchema,
  activitySummaryItemSchema,
  applicationEventStreamQuerySchema,
  boundedValueSchema,
  conversationItemSchema,
  conversationTurnSchema,
  composerSkillDescriptorSchema,
  createTaskRequestSchema,
  fileRangeSchema,
  forkThreadRequestSchema,
  hasDeliverableComposerInput,
  conversationHistoryWindowSchema,
  historyPageSchema,
  inventoryTransitionSchema,
  loadThreadHistoryRequestSchema,
  normalizedThreadAttentionSchema,
  normalizedThreadAgentToolPolicySchema,
  normalizedApplicationSessionSchema,
  normalizedApplicationEventSchema,
  normalizedThreadSnapshotSchema,
  normalizedThreadEventSchema,
  readTurnSummaryBodiesRequestSchema,
  readTurnSummaryBodiesResultSchema,
  MAXIMUM_BACKEND_ITEMS_PER_TURN,
  MAXIMUM_BACKEND_SNAPSHOT_OR_PAGE_BYTES,
  MAXIMUM_NORMALIZED_ITEMS_PER_TURN,
  MAXIMUM_OUTPUT_IMAGE_BYTES,
  MAXIMUM_REASONING_SUMMARY_PARTS,
  queuedInputPresentationSchema,
  queuedInputSummarySchema,
  userMessageItemSchema,
  threadApplicationMutationResultSchema,
  threadDeliveryMutationResultSchema,
  threadQueueMutationResultSchema,
  threadApplicationOperationSchema,
  threadHistorySeekResultSchema,
  threadEventStreamQuerySchema,
  threadSnapshotQuerySchema,
  seekThreadHistoryRequestSchema,
  threadArchiveImpactSchema,
  threadForceResetImpactSchema,
  threadForceResetRequestSchema,
  threadForceResetResultSchema,
  threadOperationDescriptorSchema,
  threadEventEnvelopeSchema,
  threadCheckpointSchema,
  updateTaskRequestSchema,
  WORKSPACE_FILE_MAX_CONTENT_BYTES,
  WORKSPACE_FILE_MAX_PATH_BYTES,
  workspaceFilePathSchema,
  workspaceFileWriteRequestSchema,
  workspaceFileWriteResultSchema,
} from "../../src/shared/index.js";
import { expandDeliveryBatch } from "../../src/shared/delivery-batch.js";
import { SEDES_VERSION } from "../../src/shared/version.js";

describe("inline thread reference presentation", () => {
  it("accepts one rich body only from an ordinary user delivery", () => {
    const reference = { threadId: "99c14688-f218-438e-a2dd-07347834da66", title: "Parked speech" };
    const body = { kind: "thread_reference_body", parts: ["Compare ", reference, "."] };
    const message = { id: "item", turnId: "turn", revision: 0, kind: "user_message", status: "completed", content: [body] };
    const authored = { ...message, deliveryOperationId: "send" };
    expect(conversationItemSchema.parse(authored)).toEqual(authored);
    expect(conversationItemSchema.safeParse(message).success).toBe(false);
    expect(conversationItemSchema.safeParse({ ...authored, origin: { kind: "automatic_retry" } }).success).toBe(false);
    expect(conversationItemSchema.safeParse({ ...authored, content: [body, body] }).success).toBe(false);
    expect(conversationItemSchema.safeParse({ ...authored, content: [body, { kind: "text", text: { text: "duplicate" } }] }).success).toBe(false);
  });
});

describe("normalized skill aliases", () => {
  it("bounds search names without changing canonical selection identity or reference", () => {
    const skill = { id: "skill-id", name: { text: "canonical" }, reference: "/canonical", aliases: ["old-directory"] };
    expect(composerSkillDescriptorSchema.parse(skill)).toEqual(skill);
    for (const aliases of [[""], ["x".repeat(161)], Array.from({ length: 129 }, () => "alias"), [{ name: "alias" }]]) {
      expect(composerSkillDescriptorSchema.safeParse({ ...skill, aliases }).success).toBe(false);
    }
  });
});

describe("application session and resume contracts", () => {
  it("keeps session metadata strict and inventory-free", () => {
    const session = {
      clientProtocolVersion: SEDES_CLIENT_PROTOCOL_VERSION,
      version: SEDES_VERSION,
      csrfToken: "a".repeat(32),
      providerPulseEnabled: false, experimentalUsageEnabled: false,
    };

    expect(normalizedApplicationSessionSchema.parse(session)).toEqual(session);
    const { experimentalUsageEnabled: _usage, ...withoutUsageFlag } = session;
    expect(normalizedApplicationSessionSchema.safeParse(withoutUsageFlag).success).toBe(false);
    expect(
      normalizedApplicationSessionSchema.safeParse({
        ...session,
        snapshot: { threads: [] },
      }).success,
    ).toBe(false);
  });

  it("carries the server's product version in the session handshake", () => {
    const session = {
      clientProtocolVersion: SEDES_CLIENT_PROTOCOL_VERSION,
      version: SEDES_VERSION,
      csrfToken: "a".repeat(32),
      providerPulseEnabled: false, experimentalUsageEnabled: false,
    };

    expect(normalizedApplicationSessionSchema.parse(session).version).toBe(
      SEDES_VERSION,
    );
    const { version: _omitted, ...withoutVersion } = session;
    expect(
      normalizedApplicationSessionSchema.safeParse(withoutVersion).success,
    ).toBe(false);
    expect(
      normalizedApplicationSessionSchema.safeParse({ ...session, version: "" })
        .success,
    ).toBe(false);
  });

  it("accepts only one validated opaque application replay hint", () => {
    const replayCursor = "00000000-0000-4000-8000-000000000001.7";

    expect(applicationEventStreamQuerySchema.parse({ replayCursor })).toEqual({
      replayCursor,
    });
    expect(
      applicationEventStreamQuerySchema.safeParse({
        replayCursor: "foreign-or-malformed",
      }).success,
    ).toBe(false);
    expect(
      applicationEventStreamQuerySchema.safeParse({
        replayCursor,
        tenantId: "tenant",
      }).success,
    ).toBe(false);
    expect(
      applicationEventStreamQuerySchema.parse({
        handshake: "authoritative_replacement",
      }),
    ).toEqual({ handshake: "authoritative_replacement" });
    expect(
      applicationEventStreamQuerySchema.safeParse({
        replayCursor,
        handshake: "authoritative_replacement",
      }).success,
    ).toBe(false);
    expect(
      applicationEventStreamQuerySchema.safeParse({ handshake: "fresh" })
        .success,
    ).toBe(false);
  });
});

describe("fork requests", () => {
  it("keeps exact completed turns and latest provider snapshots distinct", () => {
    expect(
      forkThreadRequestSchema.parse({
        boundary: "selected_completed_turn",
        sourceTurnId: "turn-1",
        expectedTurnRevision: 4,
        mutationId: "20000000-0000-4000-8000-000000000001",
      }),
    ).toMatchObject({ boundary: "selected_completed_turn" });
    expect(
      forkThreadRequestSchema.parse({
        boundary: "latest_provider_snapshot",
        mutationId: "20000000-0000-4000-8000-000000000002",
      }),
    ).toEqual({
      boundary: "latest_provider_snapshot",
      mutationId: "20000000-0000-4000-8000-000000000002",
    });
    expect(
      forkThreadRequestSchema.safeParse({
        boundary: "latest_provider_snapshot",
        sourceTurnId: "turn-1",
        expectedTurnRevision: 4,
        mutationId: "20000000-0000-4000-8000-000000000003",
      }).success,
    ).toBe(false);
    expect(
      forkThreadRequestSchema.safeParse({
        sourceTurnId: "turn-1",
        expectedTurnRevision: 4,
        mutationId: "20000000-0000-4000-8000-000000000004",
      }).success,
    ).toBe(false);
  });
});

describe("composer delivery input", () => {
  it("requires meaningful text, one selected skill, or an annotated excerpt", () => {
    expect(hasDeliverableComposerInput({ text: "send this" })).toBe(true);
    expect(
      hasDeliverableComposerInput({
        text: "",
        selectedSkillId: "skill-review",
      }),
    ).toBe(true);
    expect(
      hasDeliverableComposerInput({
        text: "",
        contextExcerpts: [{ note: "Inspect this path." }],
      }),
    ).toBe(true);
    expect(
      hasDeliverableComposerInput({
        text: "",
        contextExcerpts: [{}],
      }),
    ).toBe(false);
    expect(
      hasDeliverableComposerInput({
        text: "  \n\t",
        selectedSkillId: "skill-review",
      }),
    ).toBe(true);
    expect(hasDeliverableComposerInput({ text: "  \n\t" })).toBe(false);
    expect(hasDeliverableComposerInput({ text: "" })).toBe(false);
  });
});

describe("delivery mutation receipts", () => {
  it("requires an authoritative cleared draft on delivery-specific results", () => {
    expect(
      threadApplicationMutationResultSchema.parse({
        status: "delivery_queued",
        queuedInputId: "queued-1",
        resolvedDeliveryMode: "queue",
        threadRevision: 7,
        draft: {
          text: "",
          contextExcerpts: [],
          attachments: [] as [],
          taskReferences: [] as [],
          revision: 5,
          updatedAt: "2026-08-07T07:00:00.000Z",
        },
      }),
    ).toMatchObject({
      status: "delivery_queued",
      threadRevision: 7,
      draft: { revision: 5 },
    });
    expect(() =>
      threadApplicationMutationResultSchema.parse({
        status: "delivery_queued",
        queuedInputId: "queued-1",
      }),
    ).toThrow();
    expect(() =>
      threadApplicationMutationResultSchema.parse({
        status: "delivery_queued",
        queuedInputId: "queued-1",
        draft: {
          text: "not cleared",
          contextExcerpts: [],
          attachments: [] as [],
          taskReferences: [] as [],
          revision: 5,
          updatedAt: "2026-08-07T07:00:00.000Z",
        },
      }),
    ).toThrow();
    expect(
      threadDeliveryMutationResultSchema.parse({
        status: "delivery_accepted",
        operationId: "delivery-operation-1",
        resolvedDeliveryMode: "submit",
        threadRevision: 8,
        draft: {
          text: "",
          contextExcerpts: [],
          attachments: [] as [],
          taskReferences: [] as [],
          revision: 5,
          updatedAt: "2026-08-07T07:00:00.000Z",
        },
      }),
    ).toMatchObject({
      status: "delivery_accepted",
      threadRevision: 8,
    });
    expect(() =>
      threadDeliveryMutationResultSchema.parse({
        status: "delivery_accepted",
        operationId: "delivery-operation-1",
        draft: {
          text: "",
          contextExcerpts: [],
          attachments: [] as [],
          taskReferences: [] as [],
          revision: 5,
          updatedAt: "2026-08-07T07:00:00.000Z",
        },
      }),
    ).toThrow();
  });

  it("requires the authoritative current draft on delivery recovery", () => {
    expect(
      threadDeliveryMutationResultSchema.parse({
        status: "recovery_required",
        retryable: false,
        draft: {
          text: "Retained after a proven non-acceptance",
          contextExcerpts: [],
          attachments: [],
          taskReferences: [],
          revision: 4,
          updatedAt: "2026-08-07T07:00:00.000Z",
        },
      }),
    ).toMatchObject({
      status: "recovery_required",
      draft: { revision: 4 },
    });
    expect(() =>
      threadDeliveryMutationResultSchema.parse({
        status: "recovery_required",
        retryable: false,
      }),
    ).toThrow();

    // Non-delivery operations share the generic recovery status but do not
    // fabricate a composer receipt.
    expect(
      threadApplicationMutationResultSchema.parse({
        status: "recovery_required",
        retryable: true,
      }),
    ).toEqual({ status: "recovery_required", retryable: true });
  });

  it("keeps pending materialization distinct from acceptance and recovery", () => {
    const retained = {
      text: "Wait for Pi to persist this steer",
      contextExcerpts: [],
      attachments: [],
      taskReferences: [],
      revision: 4,
      updatedAt: "2026-08-07T07:00:00.000Z",
    };
    expect(
      threadDeliveryMutationResultSchema.parse({
        status: "delivery_pending_materialization",
        operationId: "10000000-0000-4000-8000-000000000010",
        resolvedDeliveryMode: "steer",
        threadRevision: 8,
        draft: retained,
      }),
    ).toMatchObject({
      status: "delivery_pending_materialization",
      threadRevision: 8,
      draft: retained,
    });
    expect(() =>
      threadDeliveryMutationResultSchema.parse({
        status: "delivery_pending_materialization",
        operationId: "10000000-0000-4000-8000-000000000010",
        threadRevision: 8,
        draft: retained,
        retryable: true,
      }),
    ).toThrow();
  });
});

describe("thread rename", () => {
  const mutationId = "b787c0fe-22a2-4b04-bd31-68badc413044";

  it("accepts a normalized title and mutation ID without an aggregate revision", () => {
    const rename = { kind: "rename", mutationId, title: "  New\ntitle  " };
    expect(threadApplicationOperationSchema.parse(rename)).toEqual({ ...rename, title: "New title" });
    for (const invalid of [
      { ...rename, title: " " },
      { ...rename, expectedThreadRevision: 4 },
      { kind: "perform", mutationId, expectedThreadRevision: 4, operation: { action: "rename", title: "Old shape" } },
      { kind: "perform", mutationId, operation: { action: "compact" } },
    ]) {
      expect(threadApplicationOperationSchema.safeParse(invalid).success).toBe(false);
    }
  });
});

describe("queued input actions", () => {
  const mutationId = "10000000-0000-4000-8000-000000000001";
  const queue = [
    {
      id: "queued-1",
      deliveryOperationId: mutationId,
      sequence: 1,
      origin: "user" as const,
      isHead: true,
      state: "dispatching" as const,
      resolvedDeliveryMode: "steer" as const,
      deliveryMode: "steer" as const,
      attachmentCount: 0,
      taskCount: 0,
      preview: { text: "Review this" },
      createdAt: "2026-08-07T07:00:00.000Z",
    },
  ];

  const human = { queuedInputId: "q-user", deliveryOperationId: "user-op", text: "Same text" };
  const report = {
    queuedInputId: "q-report", deliveryOperationId: "report-op", text: "Same text", outcome: "completed" as const,
    origin: { kind: "agent_result" as const, callbackId: "callback", sourceThreadId: "agent", sourceThreadLabel: { text: "Reviewer" } },
  };

  it.each([false, true])("protects mixed deliveries regardless of member order (report first %s)", reportFirst => {
    const members = reportFirst ? [report, human] : [human, report];
    const summary = {
      ...queue[0], state: "failed", deliveryMode: undefined, failureReason: "not_sent",
      batchMembers: members.map(member => ({
        queuedInputId: member.queuedInputId, deliveryOperationId: member.deliveryOperationId,
        preview: { text: member.text }, ...("origin" in member ? { origin: member.origin } : {}),
      })),
    };
    expect(queuedInputSummarySchema.parse(summary)).toEqual(summary);
    for (const invalid of [
      { origin: "agent_result" }, { inputOrigin: report.origin }, { nonBlockingFailure: true },
      { attachmentCount: 1 }, { taskCount: 1 }, { deliveryOperationId: human.deliveryOperationId },
    ]) {
      expect(queuedInputSummarySchema.safeParse({ ...summary, ...invalid }).success).toBe(false);
    }
    // The terminal unconfirmed-Steer rule still applies independently of authorship.
    expect(queuedInputSummarySchema.parse({ ...summary, failureReason: undefined, nonBlockingFailure: true }))
      .toMatchObject({ nonBlockingFailure: true });
    const demoted = { ...summary, state: "pending", failureReason: undefined, resolvedDeliveryMode: "queue", queueOnly: true };
    expect(queuedInputSummarySchema.parse(demoted)).toEqual(demoted);
    expect(queuedInputSummarySchema.safeParse({ ...demoted, resolvedDeliveryMode: "steer" }).success).toBe(false);
    const detail = {
      threadId: "51ed1648-34a8-4128-a0f2-e7d453ab0997", threadRevision: 2, queuedInputId: summary.id,
      deliveryOperationId: mutationId, createdAt: summary.createdAt, state: summary.state,
      resolvedDeliveryMode: "steer", origin: "user", content: [], batchMembers: members,
    };
    expect(queuedInputPresentationSchema.parse(detail)).toEqual(detail);
    expect(queuedInputPresentationSchema.safeParse({ ...detail, origin: "agent_result" }).success).toBe(false);
    const retryId = "10000000-0000-4000-8000-000000000002";
    const retry = { kind: "retry_agent_result", queuedInputId: summary.id, mutationId: retryId, expectedThreadRevision: 2 };
    expect(threadApplicationOperationSchema.parse(retry)).toEqual(retry);
    expect(threadApplicationOperationSchema.safeParse({ ...retry, batchMembers: members }).success).toBe(false);
    const receipt = {
      status: "agent_result_retried", queuedInputId: summary.id, mutationId: retryId, threadRevision: 3,
      queuePause: { id: "stop", canResume: true },
      queue: [{ ...summary, id: "retry", deliveryOperationId: retryId, state: "pending",
        failureReason: undefined, resolvedDeliveryMode: "queue" }],
    };
    expect(threadQueueMutationResultSchema.parse(receipt)).toEqual(receipt);
  });

  it("binds selected references to their exact human member and never infers a chip from a link", () => {
    const ref = { threadId: "51ed1648-34a8-4128-a0f2-e7d453ab0997", title: "Review" };
    const text = `[Review](sedes-thread:${ref.threadId})`;
    const selected = { ...human, text, threadReferenceParts: [ref] };
    const literal = { ...report, text };
    const batch = {
      id: "item", turnId: "turn", revision: 0, kind: "user_message", status: "completed",
      deliveryOperationId: "batch", content: [], batchMembers: [literal, selected],
    };
    const expanded = expandDeliveryBatch(userMessageItemSchema.parse(batch));
    expect(expanded.map(item => item.content)).toEqual([
      [{ kind: "text", text: { text } }],
      [{ kind: "thread_reference_body", parts: [ref] }],
    ]);
    for (const batchMembers of [
      [{ ...literal, threadReferenceParts: [ref] }, selected],
      [literal, { ...selected, text: "mismatch" }],
      [selected, { ...selected, deliveryOperationId: "other", queuedInputId: "q-other",
        text: text.repeat(16), threadReferenceParts: Array(16).fill(ref) }],
    ]) {
      expect(userMessageItemSchema.safeParse({ ...batch, batchMembers }).success).toBe(false);
    }
  });

  it("preserves member identities while distinguishing two consumed attempts in history", () => {
    const batch = {
      id: "item", turnId: "turn", revision: 0, kind: "user_message", status: "completed",
      deliveryOperationId: "first", content: [], batchMembers: [report, human],
    };
    const original = expandDeliveryBatch(userMessageItemSchema.parse(batch));
    const resend = expandDeliveryBatch(userMessageItemSchema.parse({ ...batch, id: "item-2", deliveryOperationId: "resend" }));
    expect(new Set([...original, ...resend].map(member => member.id)).size).toBe(4);
    for (const [agent, author] of [original, resend]) {
      expect(agent).toMatchObject({ deliveryOperationId: report.deliveryOperationId, origin: report.origin });
      expect(author?.deliveryOperationId).toBe(human.deliveryOperationId);
      expect(author?.origin).toBeUndefined();
    }
    expect(userMessageItemSchema.safeParse({ ...batch, deliveryOperationId: "x".repeat(129) }).success).toBe(false);
  });

  it("binds Send after Stop to the exact pause and the saved draft, with or without an appended message", () => {
    const resume = { kind: "resume_queue", pauseId: "stop", action: "resume", mutationId,
      expectedThreadRevision: 4, expectedDraftRevision: 2 };
    expect(threadApplicationOperationSchema.parse(resume)).toEqual(resume);
    const append = { ...resume, action: "append" };
    expect(threadApplicationOperationSchema.parse(append)).toEqual(append);
    for (const invalid of [
      { ...resume, pauseId: undefined }, { ...resume, expectedThreadRevision: undefined },
      { ...append, expectedDraftRevision: undefined }, { ...append, text: "Unsaved draft" },
    ]) {
      expect(threadApplicationOperationSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("parses only the closed cancel, Restore, and Steer request shapes", () => {
    expect(
      threadApplicationOperationSchema.parse({
        kind: "cancel_queued_input",
        queuedInputId: "queued-1",
        mutationId,
        expectedThreadRevision: 4,
      }),
    ).toMatchObject({ kind: "cancel_queued_input", queuedInputId: "queued-1" });
    expect(
      threadApplicationOperationSchema.parse({
        kind: "restore_queued_input",
        queuedInputId: "queued-1",
        mutationId,
        expectedThreadRevision: 4,
        expectedDraftRevision: 2,
      }),
    ).toMatchObject({
      kind: "restore_queued_input",
      queuedInputId: "queued-1",
      expectedDraftRevision: 2,
    });
    expect(
      threadApplicationOperationSchema.safeParse({
        kind: "restore_queued_input",
        queuedInputId: "queued-1",
        mutationId,
        expectedThreadRevision: 4,
      }).success,
    ).toBe(false);
    expect(
      threadApplicationOperationSchema.safeParse({
        kind: "restore_queued_input",
        queuedInputId: "queued-1",
        mutationId,
        expectedThreadRevision: 4,
        expectedDraftRevision: 2,
        text: "client reconstruction is forbidden",
      }).success,
    ).toBe(false);
    expect(
      threadApplicationOperationSchema.safeParse({
        kind: "steer_queued_input",
        queuedInputId: "queued-1",
        mutationId,
        expectedThreadRevision: 4,
        backendTurnId: "native-turn",
      }).success,
    ).toBe(false);
  });

  it("limits agent result Retry to an existing queue ID and revision", () => {
    const request = { kind: "retry_agent_result", queuedInputId: "queued-1", mutationId, expectedThreadRevision: 4 };
    expect(threadApplicationOperationSchema.parse(request)).toEqual(request);
    for (const invalid of [
      { ...request, expectedThreadRevision: undefined },
      { ...request, queuedInputId: "" },
      { ...request, mutationId: undefined },
      { ...request, inputOrigin: { kind: "agent_result" } },
      { ...request, text: "Forged agent report" },
    ]) {
      expect(threadApplicationOperationSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("lets unsent agent reports and terminal unconfirmed Steers pass without making other failures nonblocking", () => {
    const report = {
      ...queue[0], origin: "agent_result", state: "failed", deliveryMode: undefined,
      inputOrigin: { kind: "agent_result", callbackId: "callback", sourceThreadId: "review", sourceThreadLabel: { text: "Reviewer" } },
      failureReason: "not_sent", nonBlockingFailure: true,
    };
    const unconfirmed = { ...report, failureReason: undefined };
    for (const valid of [
      report, { ...report, resolvedDeliveryMode: "queue" }, unconfirmed,
      { ...unconfirmed, origin: "user", inputOrigin: undefined },
    ]) {
      expect(queuedInputSummarySchema.parse(valid)).toEqual(valid);
    }
    for (const invalid of [
      { ...report, origin: "user", inputOrigin: undefined },
      { ...report, origin: "automation", inputOrigin: undefined },
      { ...unconfirmed, resolvedDeliveryMode: "queue" },
      { ...unconfirmed, resolvedDeliveryMode: "submit" },
      { ...unconfirmed, origin: "user", inputOrigin: undefined, resolvedDeliveryMode: "queue" },
      { ...report, state: "pending", failureReason: undefined },
      { ...report, state: "retry_wait", failureReason: undefined },
      { ...report, state: "uncertain", failureReason: undefined, deliveryMode: "steer" },
    ]) {
      expect(queuedInputSummarySchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("binds composer Steer delivery to the browser-observed active turn", () => {
    expect(
      threadApplicationOperationSchema.safeParse({
        kind: "deliver",
        mode: "steer",
        mutationId,
        expectedThreadRevision: 4,
        expectedDraftRevision: 2,
      }).success,
    ).toBe(false);
    expect(
      threadApplicationOperationSchema.parse({
        kind: "deliver",
        mode: "steer",
        mutationId,
        expectedThreadRevision: 4,
        expectedDraftRevision: 2,
        steerTarget: { kind: "turn", turnId: "turn-1" },
      }),
    ).toMatchObject({ mode: "steer", steerTarget: { kind: "turn", turnId: "turn-1" } });
    expect(
      threadApplicationOperationSchema.safeParse({
        kind: "deliver",
        mode: "submit",
        mutationId,
        expectedThreadRevision: 4,
        expectedDraftRevision: 2,
        steerTarget: { kind: "turn", turnId: "turn-1" },
      }).success,
    ).toBe(false);
  });

  it("accepts conversation Steer without a turn and rejects mixed or missing target shapes", () => {
    const request = { kind: "deliver", mode: "steer", mutationId, expectedThreadRevision: 4, expectedDraftRevision: 2 };
    expect(threadApplicationOperationSchema.parse({ ...request, steerTarget: { kind: "conversation" } })).toMatchObject({ steerTarget: { kind: "conversation" } });
    for (const steerTarget of [{ kind: "turn" }, { kind: "conversation", turnId: "invented" }, { kind: "unknown" }]) {
      expect(threadApplicationOperationSchema.safeParse({ ...request, steerTarget }).success).toBe(false);
    }
    expect(threadApplicationOperationSchema.safeParse({ ...request, expectedActiveTurnId: "old-shape" }).success).toBe(false);
  });

  it("requires nonblank previews and delivery modes exactly at the delivery boundary", () => {
    expect(queuedInputSummarySchema.parse(queue[0])).toEqual(queue[0]);
    expect(
      queuedInputSummarySchema.safeParse({
        ...queue[0],
        deliveryOperationId: undefined,
      }).success,
    ).toBe(false);
    expect(
      queuedInputSummarySchema.safeParse({
        ...queue[0],
        deliveryMode: undefined,
      }).success,
    ).toBe(false);
    expect(
      queuedInputSummarySchema.safeParse({
        ...queue[0],
        state: "pending",
      }).success,
    ).toBe(false);
    expect(
      queuedInputSummarySchema.safeParse({
        ...queue[0],
        preview: { text: "" },
      }).success,
    ).toBe(false);
    expect(
      queuedInputSummarySchema.safeParse({
        ...queue[0],
        preview: { text: " \n" },
      }).success,
    ).toBe(false);

    const clientId = "10000000-0000-4000-8000-000000000099";
    expect(
      queuedInputSummarySchema.safeParse({
        ...queue[0],
        origin: "principal_client_control",
        initiatingToolClientId: clientId,
      }).success,
    ).toBe(true);
    expect(
      queuedInputSummarySchema.safeParse({
        ...queue[0],
        origin: "agent_control",
        initiatingAgentThreadId: "controller-thread",
        inputOrigin: {
          kind: "agent_message",
          sourceThreadId: "controller-thread",
          sourceThreadLabel: { text: "Main implementation" },
        },
      }).success,
    ).toBe(true);
    for (const invalid of [
      { ...queue[0], origin: "principal_client_control" },
      {
        ...queue[0],
        origin: "principal_client_control",
        initiatingAgentThreadId: "controller-thread",
        initiatingToolClientId: clientId,
      },
      { ...queue[0], origin: "user", initiatingToolClientId: clientId },
      {
        ...queue[0],
        origin: "agent_control",
        initiatingToolClientId: clientId,
      },
    ]) {
      expect(queuedInputSummarySchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("returns strict authoritative queue receipts", () => {
    const restoredDraft = {
      text: "Review this",
      contextExcerpts: [],
      attachments: [],
      taskReferences: [],
      revision: 3,
    };
    expect(
      threadQueueMutationResultSchema.parse({
        status: "queue_restored",
        queuedInputId: "queued-1",
        mutationId,
        threadRevision: 5,
        queue: [],
        draft: restoredDraft,
      }),
    ).toMatchObject({
      status: "queue_restored",
      threadRevision: 5,
      queue: [],
      draft: restoredDraft,
    });
    expect(
      threadQueueMutationResultSchema.safeParse({
        status: "queue_restored",
        queuedInputId: "queued-1",
        mutationId,
        threadRevision: 5,
        queue: [],
        draft: restoredDraft,
        attachmentIds: [],
      }).success,
    ).toBe(false);
    expect(
      threadQueueMutationResultSchema.parse({
        status: "queue_steer_in_progress",
        queuedInputId: "queued-1",
        operationId: mutationId,
        threadRevision: 5,
        queue,
      }),
    ).toMatchObject({
      status: "queue_steer_in_progress",
      threadRevision: 5,
      queue: [{ state: "dispatching", deliveryMode: "steer" }],
    });
    expect(
      threadQueueMutationResultSchema.parse({
        status: "queue_steer_recovery_required",
        queuedInputId: "queued-1",
        operationId: mutationId,
        retryable: false,
        threadRevision: 5,
        queue,
      }),
    ).toMatchObject({
      status: "queue_steer_recovery_required",
      threadRevision: 5,
    });
    expect(
      threadQueueMutationResultSchema.parse({
        status: "queue_steer_restored",
        queuedInputId: "queued-1",
        operationId: mutationId,
        threadRevision: 6,
        queue: [
          {
            ...queue[0],
            state: "pending",
            deliveryMode: undefined,
          },
        ],
      }),
    ).toMatchObject({ status: "queue_steer_restored", threadRevision: 6 });
    expect(
      threadApplicationMutationResultSchema.safeParse({
        status: "queue_cancelled",
        queuedInputId: "queued-1",
        mutationId,
        threadRevision: 5,
      }).success,
    ).toBe(false);
  });
});

const common = {
  id: "item-1",
  turnId: "turn-1",
  status: "completed" as const,
  revision: 1,
};

describe("task protocol", () => {
  it("rejects ill-formed UTF-16 in every persisted task text field", () => {
    const base = {
      mutationId: "10000000-0000-4000-8000-000000000001",
      title: "Valid",
      scope: { kind: "global" as const },
    };
    for (const request of [
      { ...base, title: "bad\ud800title" },
      { ...base, details: "bad\udc00details" },
      { ...base, files: ["/tmp/bad\ud800.txt"] },
    ]) {
      expect(createTaskRequestSchema.safeParse(request).success).toBe(false);
    }
  });

  it("accepts atomic task create content while preserving omitted defaults", () => {
    const base = {
      mutationId: "10000000-0000-4000-8000-000000000001",
      title: "Atomic task",
      scope: { kind: "global" as const },
    };
    expect(createTaskRequestSchema.parse(base)).toEqual(base);
    expect(
      createTaskRequestSchema.parse({
        ...base,
        details: "Initial details",
        pinned: true,
        files: ["/tmp/design.md"],
      }),
    ).toMatchObject({ details: "Initial details", pinned: true });
  });

  it("accepts large task documents up to the shared character limit", () => {
    const request = {
      mutationId: "10000000-0000-4000-8000-000000000001",
      expectedRevision: 0,
      details: "x".repeat(TASK_DETAILS_MAX_CHARACTERS),
    };

    expect(updateTaskRequestSchema.safeParse(request).success).toBe(true);
    expect(
      updateTaskRequestSchema.safeParse({
        ...request,
        details: `${request.details}x`,
      }).success,
    ).toBe(false);
  });

  it("accepts bounded unique absolute task file paths and atomic scope updates", () => {
    const request = {
      mutationId: "10000000-0000-4000-8000-000000000001",
      expectedRevision: 3,
      pinned: true,
      files: ["/workspace/docs/design.md", "/tmp/release.zip"],
      scope: { kind: "global" as const },
    };
    expect(updateTaskRequestSchema.parse(request)).toEqual(request);

    for (const files of [
      ["relative/file.md"],
      ["/same", "/same"],
      Array.from(
        { length: TASK_FILES_MAX_COUNT + 1 },
        (_, index) => `/${index}`,
      ),
      [`/${"é".repeat(TASK_FILE_MAX_PATH_BYTES / 2)}`],
      ["/contains\0nul"],
    ]) {
      expect(
        updateTaskRequestSchema.safeParse({ ...request, files }).success,
      ).toBe(false);
    }
  });
});

describe("thread archive-impact protocol", () => {
  const impact = {
    descendantCount: 1,
    pendingQuestions: { root: 0, descendants: 0 },
    stashedPrompts: { root: 1, descendants: 2 },
    openTasks: {
      familySnapshot: "a".repeat(64),
      root: {
        snapshot: "a".repeat(64),
        items: [
          {
            id: "10000000-0000-4000-8000-000000000001",
            title: "Root task",
            threadId: "10000000-0000-4000-8000-000000000002",
          },
        ],
        total: 2,
        omitted: 1,
      },
      descendants: { snapshot: "a".repeat(64), items: [], total: 0, omitted: 0 },
    },
    executionWorkspace: { kind: "direct" as const },
    archiveOnly: { available: true as const },
    archiveAll: { available: true as const },
  };

  it("requires strict bounded summaries with truthful omission accounting", () => {
    expect(threadArchiveImpactSchema.parse(impact)).toEqual(impact);
    expect(
      threadArchiveImpactSchema.safeParse({
        ...impact,
        openTasks: {
          ...impact.openTasks,
          root: { ...impact.openTasks.root, omitted: 0 },
        },
      }).success,
    ).toBe(false);
    expect(
      threadArchiveImpactSchema.safeParse({
        ...impact,
        openTasks: {
          ...impact.openTasks,
          descendants: {
            snapshot: "a".repeat(64),
            items: Array.from(
              { length: ARCHIVE_IMPACT_TASK_SUMMARY_LIMIT + 1 },
              (_, index) => ({
                id: `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
                title: `Task ${index}`,
                threadId: "10000000-0000-4000-8000-000000000002",
              }),
            ),
            total: ARCHIVE_IMPACT_TASK_SUMMARY_LIMIT + 1,
            omitted: 0,
          },
        },
      }).success,
    ).toBe(false);
  });

  it("requires explicit root and descendant stash counts", () => {
    const { stashedPrompts: _stashedPrompts, ...withoutStashes } = impact;
    expect(threadArchiveImpactSchema.safeParse(withoutStashes).success).toBe(
      false,
    );
  });

  it("rejects the obsolete count-only archive shape", () => {
    expect(
      threadArchiveImpactSchema.safeParse({
        ...impact,
        openTaskCount: 2,
        descendantOpenTaskCount: 0,
      }).success,
    ).toBe(false);
  });
});

describe("inventory transition confirmation protocol", () => {
  const mutationId = "10000000-0000-4000-8000-000000000001";

  it("rejects the removed immediate remind transition", () => {
    expect(
      inventoryTransitionSchema.safeParse({
        action: "remind",
        wakeReminder: "Review this result",
        expectedRevision: 0,
        mutationId,
      }).success,
    ).toBe(false);
    expect(
      inventoryTransitionSchema.parse({
        action: "snooze",
        snoozedUntil: "2026-08-30T12:00:00.000Z",
        wakeReminder: "Review this result",
        expectedRevision: 0,
        mutationId,
      }),
    ).toMatchObject({ wakeReminder: "Review this result" });
  });

  for (const action of ["park", "archive", "archive_family"] as const) {
    it(`requires a confirmed stash count for ${action}`, () => {
      const input = { action, expectedRevision: 0, mutationId };
      expect(inventoryTransitionSchema.safeParse(input).success).toBe(false);
      expect(
        inventoryTransitionSchema.safeParse({
          ...input,
          expectedStashedPromptCount: 0,
          ...(action === "archive" || action === "archive_family"
            ? { expectedPendingQuestionCount: 0, expectedOpenTaskSnapshot: "a".repeat(64), executionWorkspaceDisposition: { kind: "keep" } }
            : {}),
        }).success,
      ).toBe(true);
    });
  }

  for (const action of ["archive", "archive_family"] as const) {
    it(`binds the reviewed questions and tasks to ${action}`, () => {
      const request = { action, expectedRevision: 0, expectedStashedPromptCount: 0, mutationId,
        expectedOpenTaskSnapshot: "a".repeat(64), executionWorkspaceDisposition: { kind: "keep" } };
      expect(inventoryTransitionSchema.safeParse(request).success).toBe(false);
      expect(inventoryTransitionSchema.safeParse({ ...request, expectedPendingQuestionCount: 0 }).success).toBe(true);
    });
    it(`requires an explicit isolated-workspace disposition for ${action}`, () => {
      expect(
        inventoryTransitionSchema.safeParse({
          action,
          expectedRevision: 0,
          expectedStashedPromptCount: 0,
          expectedPendingQuestionCount: 0,
          expectedOpenTaskSnapshot: "a".repeat(64),
          mutationId,
        }).success,
      ).toBe(false);
    });
  }
});

describe("thread force-reset protocol", () => {
  const threadId = "10000000-0000-4000-8000-000000000002";
  const blockerFingerprint = "a".repeat(64);
  const blockers = [
    { kind: "pending_interaction" as const, count: 1 },
    { kind: "conversation_operation" as const, count: 2 },
    { kind: "thread_creation_state" as const, count: 1 },
  ];

  it("accepts only strict bounded impact, request, and result documents", () => {
    expect(
      threadForceResetImpactSchema.parse({
        blockerFingerprint,
        resettable: true,
        blockers,
        affectedThreads: [{ threadId, title: "Thread", runtime: { runState: "running",
          backgroundActivity: { state: "known", agents: 1, commands: 0, other: 0 } } }],
        warnings: [
          {
            code: "provider_side_effects_may_remain",
            message: "Provider effects may remain.",
          },
        ],
      }),
    ).toBeTruthy();
    expect(
      threadForceResetRequestSchema.parse({
        expectedBlockerFingerprint: blockerFingerprint,
        mutationId: "10000000-0000-4000-8000-000000000003",
      }),
    ).toBeTruthy();
    expect(
      threadForceResetResultSchema.parse({
        resetAt: 1,
        blockerFingerprint,
        resetBlockers: blockers,
        affectedThreadIds: [threadId],
      }),
    ).toBeTruthy();
  });

  it("rejects duplicate blocker kinds, unknown warnings, and loose fields", () => {
    const impact = {
      blockerFingerprint,
      resettable: true,
      blockers: [blockers[0], blockers[0]],
      affectedThreads: [{ threadId, title: "Thread" }],
      warnings: [],
    };
    expect(threadForceResetImpactSchema.safeParse(impact).success).toBe(false);
    expect(threadForceResetImpactSchema.safeParse({ ...impact, blockers }).success).toBe(true);
    // Per-thread runtime background inventory is the only background contract.
    expect(threadForceResetImpactSchema.safeParse({ ...impact, blockers,
      backgroundActivity: { agents: 0, commands: 0, other: 0, unknownThreads: 0 } }).success).toBe(false);
    expect(threadForceResetImpactSchema.safeParse({ ...impact, blockers,
      affectedThreads: [{ threadId, title: "Thread", runtime: { runState: "idle",
        backgroundActivity: { state: "known", agents: -1, commands: 0, other: 0 } } }] }).success).toBe(false);
    expect(
      threadForceResetImpactSchema.safeParse({
        ...impact,
        blockers,
        warnings: [{ code: "reconcile_first", message: "No." }],
      }).success,
    ).toBe(false);
    expect(
      threadForceResetRequestSchema.safeParse({
        expectedBlockerFingerprint: blockerFingerprint.toUpperCase(),
        mutationId: "10000000-0000-4000-8000-000000000003",
        force: true,
      }).success,
    ).toBe(false);
  });
});

describe("workspace-file write protocol", () => {
  it("bounds normalized paths by encoded bytes", () => {
    expect(
      workspaceFilePathSchema.safeParse(
        "é".repeat(WORKSPACE_FILE_MAX_PATH_BYTES / 2),
      ).success,
    ).toBe(true);
    expect(
      workspaceFilePathSchema.safeParse(
        "é".repeat(WORKSPACE_FILE_MAX_PATH_BYTES / 2 + 1),
      ).success,
    ).toBe(false);
  });

  it("requires a strict revision-fenced UTF-8 request within the byte limit", () => {
    const request = {
      rootId: "primary",
      path: "src/example.ts",
      content: "export {};\n",
      expectedRevision: "revision-1",
    };
    expect(workspaceFileWriteRequestSchema.parse(request)).toEqual(request);
    for (const invalid of [
      { path: request.path, content: request.content },
      { ...request, overwrite: true },
      {
        ...request,
        content: "é".repeat(WORKSPACE_FILE_MAX_CONTENT_BYTES / 2 + 1),
      },
    ]) {
      expect(workspaceFileWriteRequestSchema.safeParse(invalid).success).toBe(
        false,
      );
    }
  });

  it("keeps successful write results strict", () => {
    const result = {
      availability: "available" as const,
      rootId: "primary",
      path: "src/example.ts",
      sizeBytes: 11,
      revision: "revision-2",
    };
    expect(workspaceFileWriteResultSchema.parse(result)).toEqual(result);
    expect(
      workspaceFileWriteResultSchema.safeParse({ ...result, overwritten: true })
        .success,
    ).toBe(false);
  });
});

describe("normalized conversation protocol", () => {
  it("validates one current agent-tool policy and idle mutation shape", () => {
    const policy = {
      policySet: null,
      runtimeAvailability: { availability: "available" },
      enabled: true,
      groups: [
        {
          id: "threads",
          label: { text: "Threads" },
          description: { text: "Inspect and create threads." },
          order: 20,
          tools: [
            {
              id: "thread.status",
              label: { text: "Sedes thread status" },
              order: 10,
              effects: {
                application: "read",
                modelUsage: "none",
                external: "none",
              },
              enabled: true,
              available: true,
            },
          ],
        },
      ],
      presentation: { surface: "native", mode: "progressive" },
      presentationOptions: [
        { surface: "native", modes: ["progressive", "individual"] },
        { surface: "cli", modes: ["progressive", "individual"] },
      ],
      resourceScope: { allowOtherEnvironments: false, allowOtherProjects: true },
      revision: 2,
    };
    expect(normalizedThreadAgentToolPolicySchema.parse(policy)).toEqual(policy);
    expect(normalizedThreadAgentToolPolicySchema.safeParse({ ...policy, runtimeAvailability: undefined }).success).toBe(false);
    expect(normalizedThreadAgentToolPolicySchema.safeParse({ ...policy, runtimeAvailability: { availability: "unavailable" } }).success).toBe(false);
    expect(normalizedThreadAgentToolPolicySchema.safeParse({ ...policy, runtimeAvailability: {
      availability: "unavailable", reason: { text: "Enable network access." },
    } }).success).toBe(true);
    expect(
      normalizedThreadAgentToolPolicySchema.safeParse({
        ...policy,
        accessBoundary: undefined,
      }).success,
    ).toBe(false);
    expect(
      normalizedThreadAgentToolPolicySchema.safeParse({
        ...policy,
        accessBoundary: "deny",
      }).success,
    ).toBe(false);
    expect(
      normalizedThreadAgentToolPolicySchema.safeParse({
        ...policy,
        tools: policy.groups[0]?.tools,
      }).success,
    ).toBe(false);
    expect(
      normalizedThreadAgentToolPolicySchema.safeParse({
        ...policy,
        groups: [policy.groups[0], policy.groups[0]],
      }).success,
    ).toBe(false);
    expect(
      normalizedThreadAgentToolPolicySchema.safeParse({
        ...policy,
        groups: [
          policy.groups[0],
          { ...policy.groups[0], id: "other", order: 30 },
        ],
      }).success,
    ).toBe(false);
    expect(
      normalizedThreadAgentToolPolicySchema.safeParse({
        ...policy,
        groups: [
          {
            ...policy.groups[0],
            tools: [
              {
                ...policy.groups[0]?.tools[0],
                effects: {
                  application: "network",
                  modelUsage: "none",
                  external: "none",
                },
              },
            ],
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      normalizedThreadAgentToolPolicySchema.safeParse({
        ...policy,
        presentationOptions: [
          { surface: "cli", modes: ["progressive", "individual"] },
        ],
      }).success,
    ).toBe(false);
    expect(
      normalizedThreadAgentToolPolicySchema.safeParse({
        ...policy,
        presentation: { surface: "native", mode: "individual" },
        presentationOptions: [
          { surface: "native", modes: ["progressive"] },
          { surface: "cli", modes: ["progressive", "individual"] },
        ],
      }).success,
    ).toBe(false);
    expect(
      normalizedThreadAgentToolPolicySchema.safeParse({
        ...policy,
        presentationOptions: [
          { surface: "native", modes: ["progressive"] },
          { surface: "native", modes: ["individual"] },
        ],
      }).success,
    ).toBe(false);
    expect(
      normalizedThreadAgentToolPolicySchema.safeParse({
        ...policy,
        presentationOptions: [
          { surface: "native", modes: ["progressive", "progressive"] },
        ],
      }).success,
    ).toBe(false);
    expect(
      threadApplicationOperationSchema.safeParse({
        kind: "set_agent_tool_policy",
        mutationId: "10000000-0000-4000-8000-000000000002",
        expectedPolicyRevision: 2,
        enabled: true,
        enabledToolIds: ["thread.status"],
        presentation: { surface: "native", mode: "progressive" },
        resourceScope: { allowOtherEnvironments: true, allowOtherProjects: true },
      }).success,
    ).toBe(true);
    expect(
      threadApplicationOperationSchema.safeParse({
        kind: "set_agent_tool_policy",
        mutationId: "10000000-0000-4000-8000-000000000002",
        expectedPolicyRevision: 2,
        enabled: true,
        enabledToolIds: ["thread.status"],
        presentation: { surface: "native", mode: "individual" },
      }).success,
    ).toBe(false);
    // The deployed flat mode shape is migration input only, never API input.
    expect(
      threadApplicationOperationSchema.safeParse({
        kind: "set_agent_tool_policy",
        mutationId: "10000000-0000-4000-8000-000000000002",
        expectedPolicyRevision: 2,
        enabled: true,
        enabledToolIds: ["thread.status"],
        presentationMode: "native_progressive",
        resourceScope: { allowOtherEnvironments: true, allowOtherProjects: true },
      }).success,
    ).toBe(false);
    expect(
      threadApplicationOperationSchema.safeParse({
        kind: "set_agent_tool_policy",
        mutationId: "10000000-0000-4000-8000-000000000002",
        expectedPolicyRevision: 2,
        enabled: true,
        enabledToolIds: ["thread.status", "thread.status"],
        presentation: { surface: "native", mode: "progressive" },
        resourceScope: { allowOtherEnvironments: true, allowOtherProjects: true },
      }).success,
    ).toBe(false);
  });

  it("requires an explicit activity projection on every browser transcript request", () => {
    expect(activityDetailModeSchema.options).toEqual(["full", "summary"]);
    expect(
      threadSnapshotQuerySchema.parse({ activityDetail: "summary" }),
    ).toEqual({ activityDetail: "summary" });
    expect(
      threadEventStreamQuerySchema.parse({
        activityDetail: "full",
        replayCursor: "10000000-0000-4000-8000-000000000001.12",
      }),
    ).toEqual({
      activityDetail: "full",
      replayCursor: "10000000-0000-4000-8000-000000000001.12",
    });
    expect(
      seekThreadHistoryRequestSchema.parse({
        activityDetail: "summary",
        turnId: "turn-1",
      }),
    ).toEqual({ activityDetail: "summary", turnId: "turn-1" });

    for (const [schema, request] of [
      [threadSnapshotQuerySchema, {}],
      [threadEventStreamQuerySchema, {}],
      [seekThreadHistoryRequestSchema, { turnId: "turn-1" }],
    ] as const) {
      expect(schema.safeParse(request).success).toBe(false);
    }
  });

  it("accepts only opaque activity summary descriptors and explicit reasoning summaries", () => {
    const item = {
      id: "item-1",
      turnId: "turn-1",
      kind: "activity_summary",
      activityKind: "tool",
      status: "completed",
      revision: 2,
      startedAt: "2026-08-14T15:00:00.000Z",
      completedAt: "2026-08-14T15:00:01.000Z",
    } as const;
    expect(activitySummaryItemSchema.parse(item)).toEqual(item);
    expect(conversationItemSchema.parse(item)).toEqual(item);

    for (const forbidden of [
      { title: "secret title" },
      { arguments: { secret: true } },
      { result: { content: [{ kind: "text", text: "secret result" }] } },
      { markdown: "secret reasoning" },
      { error: { message: "secret error" } },
    ]) {
      expect(
        activitySummaryItemSchema.safeParse({ ...item, ...forbidden }).success,
      ).toBe(false);
    }

    const reasoningSummary = {
      ...item,
      activityKind: "reasoning",
      summaryParts: [{ text: "Inspecting the protocol" }],
    } as const;
    expect(activitySummaryItemSchema.parse(reasoningSummary)).toEqual(
      reasoningSummary,
    );
    expect(
      activitySummaryItemSchema.safeParse({
        ...item,
        summaryParts: [{ text: "must not reach a tool descriptor" }],
      }).success,
    ).toBe(false);
    expect(
      activitySummaryItemSchema.safeParse({
        ...reasoningSummary,
        summaryParts: [],
      }).success,
    ).toBe(false);
  });

  it("keeps canonical reasoning summary parts separate from detailed markdown", () => {
    const summaryParts = [{ text: "Inspecting" }, { text: "Running tests" }];
    const backend = {
      backendItemId: "backend-reasoning-1",
      backendTurnId: "backend-turn-1",
      semanticKind: "reasoning",
      status: "streaming",
      sourceOrder: 2,
      summaryParts,
      markdown: { text: "Detailed private reasoning" },
    } as const;
    expect(backendItemSchema.parse(backend)).toEqual(backend);

    const conversation = {
      id: "reasoning-1",
      turnId: "turn-1",
      kind: "reasoning",
      status: "streaming",
      revision: 3,
      summaryParts,
      markdown: { text: "Detailed private reasoning" },
    } as const;
    expect(conversationItemSchema.parse(conversation)).toEqual(conversation);
    expect(MAXIMUM_REASONING_SUMMARY_PARTS).toBe(1_000);
    expect(
      conversationItemSchema.safeParse({
        ...conversation,
        summaryParts: Array.from(
          { length: MAXIMUM_REASONING_SUMMARY_PARTS },
          () => ({ text: "summary" }),
        ),
      }).success,
    ).toBe(true);
    expect(
      conversationItemSchema.safeParse({
        ...conversation,
        summaryParts: Array.from(
          { length: MAXIMUM_REASONING_SUMMARY_PARTS + 1 },
          () => ({ text: "summary" }),
        ),
      }).success,
    ).toBe(false);
  });

  it("makes compaction summaries optional without admitting an empty summary shape", () => {
    const backend = {
      backendItemId: "backend-compaction-1",
      backendTurnId: "backend-turn-1",
      semanticKind: "compaction",
      status: "completed",
      sourceOrder: 1,
    } as const;
    const conversation = {
      id: "compaction-1",
      turnId: "turn-1",
      kind: "compaction",
      status: "completed",
      revision: 2,
    } as const;

    expect(backendItemSchema.parse(backend)).toEqual(backend);
    expect(conversationItemSchema.parse(conversation)).toEqual(conversation);
    expect(
      backendItemSchema.parse({
        ...backend,
        summary: { text: "The retained context summary" },
      }),
    ).toMatchObject({ summary: { text: "The retained context summary" } });
    expect(
      conversationItemSchema.safeParse({ ...conversation, summary: null })
        .success,
    ).toBe(false);
    for (const summary of [{ text: "" }, { text: "   \n" }]) {
      expect(backendItemSchema.safeParse({ ...backend, summary }).success).toBe(
        false,
      );
      expect(
        conversationItemSchema.safeParse({ ...conversation, summary }).success,
      ).toBe(false);
    }
  });

  it("requires one bounded older-history page size and activity projection", () => {
    for (const limit of [5, 10, 25, 50, 100]) {
      expect(
        loadThreadHistoryRequestSchema.parse({
          activityDetail: "full",
          cursor: "history_cursor",
          limit,
        }),
      ).toEqual({ activityDetail: "full", cursor: "history_cursor", limit });
    }
    for (const request of [
      { activityDetail: "full", cursor: "history_cursor" },
      { activityDetail: "full", cursor: "history_cursor", limit: 1 },
      { activityDetail: "full", cursor: "history_cursor", limit: 500 },
      {
        activityDetail: "full",
        cursor: "history_cursor",
        limit: 10,
        pageSize: 10,
      },
      { cursor: "history_cursor", limit: 10 },
    ]) {
      expect(loadThreadHistoryRequestSchema.safeParse(request).success).toBe(
        false,
      );
    }
  });

  it("limits a targeted history result to one turn with its descriptor and no provider cursor", () => {
    const result = {
      status: "found",
      targetTurnId: "turn-1",
      page: {
        orderedTurnIds: ["turn-1"],
        turnsById: {
          "turn-1": {
            id: "turn-1",
            revision: 1,
            status: "completed",
            endedBy: "agent_settled",
            orderedItemIds: [],
          },
        },
        forkSource: {
          selectedCompletedTurn: { available: true },
          latestProviderSnapshot: {
            available: false,
            unavailableReason: { text: "Provider snapshots are unavailable." },
          },
        },
        summariesByTurnId: {},
        forksByTurnId: {
          "turn-1": {
            sourceTurnId: "turn-1",
            expectedTurnRevision: 1,
            available: true,
          },
        },
        itemsById: {},
        previousCursor: "provider-private-cursor",
      },
    };

    const descriptor = { revision: 1, available: true, origin: "automatic" };
    const page = {
      ...result.page,
      previousCursor: undefined,
      summariesByTurnId: { "turn-1": descriptor },
    };
    expect(historyPageSchema.parse(page)).toEqual(page);
    for (const summariesByTurnId of [
      undefined,
      { other: descriptor },
      { "turn-1": { ...descriptor, revision: 0 } },
      { "turn-1": { ...descriptor, text: "Body belongs on the live event." } },
    ]) {
      expect(historyPageSchema.safeParse({ ...page, summariesByTurnId }).success).toBe(false);
    }
    const upsert = {
      type: "turn_upsert", generation: "stream",
      turn: page.turnsById["turn-1"], fork: page.forksByTurnId["turn-1"],
    };
    for (const summary of [null, descriptor, { revision: 2, available: false, origin: null }]) {
      expect(normalizedThreadEventSchema.parse({ ...upsert, summary })).toEqual({ ...upsert, summary });
    }
    expect(normalizedThreadEventSchema.safeParse(upsert).success).toBe(false);
    const anotherTurn = {
      ...page,
      orderedTurnIds: ["turn-1", "turn-2"],
      turnsById: { ...page.turnsById, "turn-2": { ...page.turnsById["turn-1"], id: "turn-2" } },
      forksByTurnId: { ...page.forksByTurnId, "turn-2": { ...page.forksByTurnId["turn-1"], sourceTurnId: "turn-2" } },
    };
    expect(historyPageSchema.safeParse(anotherTurn).success).toBe(true);
    expect(threadHistorySeekResultSchema.safeParse({ ...result, page: anotherTurn }).success).toBe(false);
    expect(threadHistorySeekResultSchema.safeParse(result).success).toBe(false);
    expect(
      threadHistorySeekResultSchema.safeParse({
        ...result,
        page: { ...result.page, previousCursor: undefined },
      }).success,
    ).toBe(true);
    expect(
      threadHistorySeekResultSchema.safeParse({
        ...result,
        targetTurnId: "different-turn",
        page: { ...result.page, previousCursor: undefined },
      }).success,
    ).toBe(false);
  });

  it("accepts only committed revisioned live summary bodies and clears", () => {
    const event = (summary: unknown) => ({ type: "turn_summary_changed", generation: "stream", summary });
    const published = { turnId: "t", revision: 1, available: true, origin: "automatic", text: "Ready" };
    const cleared = { turnId: "t", revision: 2, available: false, origin: null };
    expect(normalizedThreadEventSchema.parse(event(published))).toEqual(event(published));
    expect(normalizedThreadEventSchema.parse(event(cleared))).toEqual(event(cleared));
    for (const invalid of [
      { ...published, text: undefined }, { ...published, origin: null }, { ...published, revision: 0 },
      { ...cleared, text: "retired" },
    ]) expect(normalizedThreadEventSchema.safeParse(event(invalid)).success).toBe(false);
  });

  it("validates bounded summary body requests and closed per-revision results", () => {
    const turns = Array.from({ length: 12 }, (_, i) => ({ turnId: String(i), revision: 1 }));
    expect(readTurnSummaryBodiesRequestSchema.parse({ turns })).toEqual({ turns });
    for (const invalid of [[], [...turns, { turnId: "13", revision: 1 }], [turns[0], turns[0]], [{ turnId: "t", revision: 0 }]]) {
      expect(readTurnSummaryBodiesRequestSchema.safeParse({ turns: invalid }).success).toBe(false);
    }
    const found = { status: "found", ...turns[0], text: "Ready" };
    const stale = { status: "stale", ...turns[1], current: { available: false, origin: null, revision: 0 } };
    expect(readTurnSummaryBodiesResultSchema.parse({ results: [found, stale] })).toEqual({ results: [found, stale] });
    for (const invalid of [
      [], [found, found], [{ ...stale, text: "retired" }],
      [{ ...stale, current: { revision: 1, available: true, origin: "manual" } }],
      [{ ...stale, current: { revision: 0, available: true, origin: "manual" } }],
    ]) expect(readTurnSummaryBodiesResultSchema.safeParse({ results: invalid }).success).toBe(false);
    const text = '"'.repeat(16_383);
    const results = turns.map(pair => ({ ...pair, status: "found", text }));
    expect(readTurnSummaryBodiesResultSchema.safeParse({ results }).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify({ results }))).toBeLessThan(512 * 1024);
  });

  it("exposes uncertain-operation recovery as a closed no-parameter capability", () => {
    expect(
      threadOperationDescriptorSchema.parse({
        id: "recover_uncertain",
        label: { text: "Recover" },
        destructive: false,
        available: true,
        parameters: { kind: "none" },
      }).id,
    ).toBe("recover_uncertain");
  });

  it.each(["park", "settle", "unsettle"])("exposes %s as a no-parameter capability", (id) => {
    const operation = {
      id,
      label: { text: id },
      destructive: false,
      available: true,
      parameters: { kind: "none" },
    };
    expect(threadOperationDescriptorSchema.parse(operation)).toEqual(operation);
  });

  it("keeps backend brand marks a closed optional presentation enum", () => {
    expect(
      backendPresentationSchema.parse({
        label: { text: "Pi" },
        brand: "pi",
      }),
    ).toEqual({ label: { text: "Pi" }, brand: "pi" });
    expect(
      backendPresentationSchema.parse({
        label: { text: "Claude" },
        brand: "claude",
      }),
    ).toEqual({ label: { text: "Claude" }, brand: "claude" });
    // Absent brand is the fail-closed disposition for backends without a
    // registered mark; unknown marks are rejected at the contract boundary.
    expect(
      backendPresentationSchema.parse({ label: { text: "Custom" } }),
    ).toEqual({ label: { text: "Custom" } });
    expect(
      backendPresentationSchema.safeParse({
        label: { text: "Custom" },
        brand: "custom",
      }).success,
    ).toBe(false);
  });

  it("represents durable queue-failure attention without provider fields", () => {
    expect(
      normalizedThreadAttentionSchema.parse({
        automationContexts: [],
        queueFailure: {
          queuedInputId: "queue-1",
          failedAt: "2026-07-30T12:00:00.000Z",
          diagnostic: { text: "The backend rejected the queued input." },
        },
      }),
    ).toEqual({
      automationContexts: [],
      queueFailure: {
        queuedInputId: "queue-1",
        failedAt: "2026-07-30T12:00:00.000Z",
        diagnostic: { text: "The backend rejected the queued input." },
      },
    });
  });

  it("accepts a semantic command and rejects provider escape hatches", () => {
    const command = {
      ...common,
      kind: "command",
      phase: "completed",
      command: { text: "npm test" },
      cwd: { text: "/workspace" },
      output: { text: "passed" },
      exitCode: 0,
    };

    expect(conversationItemSchema.parse(command)).toEqual(command);
    expect(
      conversationItemSchema.safeParse({
        ...command,
        rawProviderPayload: { type: "pi_tool" },
      }).success,
    ).toBe(false);
  });

  it("shares a retained message part ceiling independent of composer inputs", () => {
    const content = Array.from({ length: 10_000 }, (_, index) => ({
      kind: "text" as const, text: { text: `part ${index}` },
    }));
    const item = { ...common, kind: "user_message", content };
    const backendItem = {
      backendItemId: "native-item", backendTurnId: "native-turn",
      semanticKind: "user_message", status: "completed", sourceOrder: 0, content,
    };
    expect(conversationItemSchema.safeParse(item).success).toBe(true);
    expect(backendItemSchema.safeParse(backendItem).success).toBe(true);
    const excess = [...content, { kind: "text", text: { text: "last part" } }];
    expect(conversationItemSchema.safeParse({ ...item, content: excess }).success).toBe(false);
    expect(backendItemSchema.safeParse({ ...backendItem, content: excess }).success).toBe(false);
  });

  it("keeps exact file replacements bounded, exclusive, and provider-neutral", () => {
    const item = {
      ...common,
      kind: "file_change" as const,
      phase: "completed" as const,
      operation: "edit" as const,
      effect: "applied" as const,
      path: { text: "src/example.ts" },
      replacement: {
        before: { text: "value" },
        after: { text: "value\n" },
      },
      additions: 1,
      deletions: 1,
    };
    expect(conversationItemSchema.parse(item)).toEqual(item);
    expect(
      backendItemSchema.parse({
        backendItemId: "native-item",
        backendTurnId: "native-turn",
        semanticKind: "file_change",
        status: "completed",
        sourceOrder: 0,
        ...Object.fromEntries(
          Object.entries(item).filter(
            ([key]) => !["id", "turnId", "kind", "revision"].includes(key),
          ),
        ),
      }),
    ).toMatchObject({ replacement: item.replacement });

    for (const invalid of [
      { ...item, operation: "write" },
      {
        ...item,
        path: {
          text: "src/example…",
          truncation: {
            truncated: true as const,
            retainedBytes: 13,
            reason: "byte_limit" as const,
          },
        },
      },
      { ...item, path: { text: " src/example.ts" } },
      { ...item, path: { text: "/dev/null" } },
      { ...item, diff: { text: { text: "@@ -1 +1 @@\n-old\n+new\n" } } },
      {
        ...item,
        replacement: {
          before: {
            text: "old…",
            truncation: {
              truncated: true as const,
              retainedBytes: 6,
              reason: "byte_limit" as const,
            },
          },
          after: { text: "new" },
        },
      },
      {
        ...item,
        replacement: {
          before: { text: "same" },
          after: { text: "same" },
        },
      },
    ]) {
      expect(conversationItemSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("uses a closed item kind union", () => {
    expect(
      conversationItemSchema.safeParse({
        ...common,
        kind: "provider_custom",
        payload: {},
      }).success,
    ).toBe(false);
  });

  it("uses one durable artifact reference for normalized images", () => {
    const image = {
      ...common,
      kind: "image" as const,
      origin: { kind: "generated" as const },
      image: {
        representation: "artifact" as const,
        artifactId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        mimeType: "image/png" as const,
        byteSize: 24,
        sha256: "a".repeat(64),
        alt: { text: "Generated chart" },
        fileName: { text: "chart.png" },
      },
    };
    expect(conversationItemSchema.parse(image)).toEqual(image);
    expect(
      conversationItemSchema.safeParse({
        ...image,
        image: { ...image.image, byteSize: MAXIMUM_OUTPUT_IMAGE_BYTES },
      }).success,
    ).toBe(true);
    expect(
      backendItemSchema.parse({
        backendItemId: "native-image",
        backendTurnId: "native-turn",
        semanticKind: "image",
        status: "completed",
        sourceOrder: 0,
        origin: image.origin,
        image: image.image,
      }),
    ).toMatchObject({ image: image.image });
    // Every image states why it exists; a viewed image also states its fidelity.
    expect(conversationItemSchema.parse({ ...image,
      origin: { kind: "viewed", capture: "provider_input" } })).toMatchObject({
      origin: { kind: "viewed", capture: "provider_input" } });
    for (const origin of [undefined, { kind: "viewed" }, { kind: "generated", capture: "file_snapshot" },
      { kind: "attached" }]) {
      expect(conversationItemSchema.safeParse({ ...image, origin }).success).toBe(false);
    }

    for (const invalidImage of [
      {
        representation: "inline",
        mimeType: "image/png",
        dataBase64: "iVBORw==",
        decodedBytes: 4,
      },
      { ...image.image, artifactId: image.image.artifactId.toUpperCase() },
      { ...image.image, sha256: "A".repeat(64) },
      { ...image.image, byteSize: MAXIMUM_OUTPUT_IMAGE_BYTES + 1 },
      { ...image.image, providerPath: "/tmp/generated.png" },
      { ...image.image, providerUrl: "https://provider.invalid/image.png" },
    ]) {
      expect(
        conversationItemSchema.safeParse({ ...image, image: invalidImage })
          .success,
      ).toBe(false);
    }

    expect(
      conversationItemSchema.parse({
        ...image,
        image: {
          representation: "omitted",
          mimeType: "image/png",
          alt: { text: "Generated chart" },
          reason: "unavailable",
        },
      }),
    ).toMatchObject({ image: { reason: "unavailable" } });
  });

  it("validates bounded recursive values without permitting extra keys", () => {
    const value = {
      kind: "object",
      entries: [
        {
          key: { text: "query" },
          value: {
            kind: "array",
            values: [{ text: "one" }, 2, true, null],
          },
        },
        {
          key: { text: "secret" },
          value: { kind: "redacted", reason: "sensitive_key" },
        },
      ],
    };
    expect(boundedValueSchema.parse(value)).toEqual(value);
    expect(
      boundedValueSchema.safeParse({
        kind: "omitted",
        reason: "binary",
        raw: "not allowed",
      }).success,
    ).toBe(false);
  });

  it("validates turn and range invariants", () => {
    expect(
      conversationTurnSchema.parse({
        id: "turn-1",
        revision: 0,
        status: "completed",
        endedBy: "agent_settled",
        orderedItemIds: ["item-1"],
      }).orderedItemIds,
    ).toEqual(["item-1"]);
    expect(
      fileRangeSchema.safeParse({ startLine: 20, endLine: 10 }).success,
    ).toBe(false);
  });

  it("keeps the backend and normalized per-turn item ceilings aligned", () => {
    const backendItemIds = Array.from(
      { length: MAXIMUM_BACKEND_ITEMS_PER_TURN },
      (_, index) => `backend-item-${index}`,
    );
    const itemIds = Array.from(
      { length: MAXIMUM_NORMALIZED_ITEMS_PER_TURN },
      (_, index) => `item-${index}`,
    );

    expect(
      backendTurnSchema.safeParse({
        backendTurnId: "backend-turn",
        status: "completed",
        endedBy: "agent_settled",
        orderedBackendItemIds: backendItemIds,
      }).success,
    ).toBe(true);
    expect(
      backendTurnSchema.safeParse({
        backendTurnId: "backend-turn",
        status: "completed",
        endedBy: "agent_settled",
        orderedBackendItemIds: [...backendItemIds, "one-too-many"],
      }).success,
    ).toBe(false);
    expect(
      conversationTurnSchema.safeParse({
        id: "turn",
        revision: 0,
        status: "completed",
        endedBy: "agent_settled",
        orderedItemIds: itemIds,
      }).success,
    ).toBe(true);
    expect(
      conversationTurnSchema.safeParse({
        id: "turn",
        revision: 0,
        status: "completed",
        endedBy: "agent_settled",
        orderedItemIds: [...itemIds, "one-too-many"],
      }).success,
    ).toBe(false);
  });

  it("keeps backend identities and phases out of browser item shapes", () => {
    const backendItem = {
      backendItemId: "pi-entry-1",
      backendTurnId: "pi-turn-1",
      semanticKind: "command",
      phase: "preflight_or_executing",
      status: "streaming",
      sourceOrder: 2,
      command: { text: "npm test" },
    };
    expect(backendItemSchema.parse(backendItem)).toEqual(backendItem);
    expect(
      backendItemSchema.safeParse({
        ...backendItem,
        id: "browser-id",
      }).success,
    ).toBe(false);
  });

  it("keeps a complete backend snapshot distinct from browser identity", () => {
    const item = {
      backendItemId: "entry-1:0",
      backendTurnId: "entry-1",
      semanticKind: "assistant_message",
      status: "completed",
      sourceOrder: 0,
      markdown: { text: "Done" },
    } as const;
    expect(
      backendConversationSnapshotSchema.parse({
        orderedBackendTurnIds: ["entry-1"],
        turnsById: {
          "entry-1": {
            backendTurnId: "entry-1",
            status: "completed",
            orderedBackendItemIds: ["entry-1:0"],
          },
        },
        itemsById: { "entry-1:0": item },
        runState: "idle",
      }),
    ).toMatchObject({ runState: "idle" });
  });

  it("rejects structurally inconsistent backend timelines at the contract boundary", () => {
    const valid = {
      orderedBackendTurnIds: ["turn-1"],
      turnsById: {
        "turn-1": {
          backendTurnId: "turn-1",
          status: "completed" as const,
          orderedBackendItemIds: ["item-1"],
        },
      },
      itemsById: {
        "item-1": {
          backendItemId: "item-1",
          backendTurnId: "turn-1",
          semanticKind: "assistant_message" as const,
          status: "completed" as const,
          sourceOrder: 0,
          markdown: { text: "Done" },
        },
      },
      runState: "idle" as const,
    };
    const invalid = [
      {
        ...valid,
        orderedBackendTurnIds: ["turn-1", "turn-1"],
      },
      {
        ...valid,
        turnsById: {
          "turn-1": {
            ...valid.turnsById["turn-1"],
            backendTurnId: "another-turn",
          },
        },
      },
      {
        ...valid,
        turnsById: {
          "turn-1": {
            ...valid.turnsById["turn-1"],
            orderedBackendItemIds: ["item-1", "item-1"],
          },
        },
      },
      {
        ...valid,
        turnsById: {
          "turn-1": {
            ...valid.turnsById["turn-1"],
            completionCorrelations: ["operation-1", "operation-1"],
          },
        },
      },
      {
        ...valid,
        itemsById: {
          "item-1": {
            ...valid.itemsById["item-1"],
            backendItemId: "another-item",
          },
        },
      },
      {
        ...valid,
        itemsById: {
          "item-1": {
            ...valid.itemsById["item-1"],
            backendTurnId: "another-turn",
          },
        },
      },
      {
        ...valid,
        itemsById: {
          ...valid.itemsById,
          orphan: {
            ...valid.itemsById["item-1"],
            backendItemId: "orphan",
          },
        },
      },
      {
        ...valid,
        activeBackendTurnId: "missing-turn",
      },
    ];

    for (const candidate of invalid) {
      expect(
        backendConversationSnapshotSchema.safeParse(candidate).success,
      ).toBe(false);
    }
  });

  it("rejects structurally inconsistent normalized snapshots and history pages", () => {
    const timeline = {
      summariesByTurnId: {},
      forkSource: { selectedCompletedTurn: { available: true }, latestProviderSnapshot: { available: true } },
      forksByTurnId: { "turn-1": { sourceTurnId: "turn-1", expectedTurnRevision: 0, available: true } },
      orderedTurnIds: ["turn-1"],
      turnsById: {
        "turn-1": {
          id: "turn-1",
          revision: 0,
          status: "completed" as const,
          orderedItemIds: ["item-1"],
        },
      },
      itemsById: {
        "item-1": {
          id: "item-1",
          turnId: "turn-1",
          kind: "assistant_message" as const,
          status: "completed" as const,
          revision: 0,
          markdown: { text: "Done" },
        },
      },
    };
    expect(historyPageSchema.safeParse(timeline).success).toBe(true);
    const invalid = [
      { ...timeline, orderedTurnIds: ["turn-1", "turn-1"] },
      {
        ...timeline,
        turnsById: {
          "turn-1": { ...timeline.turnsById["turn-1"], id: "wrong" },
        },
      },
      {
        ...timeline,
        turnsById: {
          "turn-1": {
            ...timeline.turnsById["turn-1"],
            orderedItemIds: ["item-1", "item-1"],
          },
        },
      },
      {
        ...timeline,
        itemsById: {
          "item-1": { ...timeline.itemsById["item-1"], id: "wrong" },
        },
      },
      {
        ...timeline,
        itemsById: {
          "item-1": {
            ...timeline.itemsById["item-1"],
            turnId: "wrong",
          },
        },
      },
      {
        ...timeline,
        itemsById: {
          ...timeline.itemsById,
          orphan: {
            ...timeline.itemsById["item-1"],
            id: "orphan",
          },
        },
      },
    ];

    for (const candidate of invalid) {
      expect(historyPageSchema.safeParse(candidate).success).toBe(false);
    }
  });

  it("rejects aggregate backend and normalized pages above their byte caps", () => {
    const text = "x".repeat(65_536);
    const backendItemIds = Array.from(
      {
        length:
          Math.floor(MAXIMUM_BACKEND_SNAPSHOT_OR_PAGE_BYTES / text.length) + 1,
      },
      (_, index) => `backend-item-${index}`,
    );
    const backendItems = Object.fromEntries(
      backendItemIds.map((backendItemId, sourceOrder) => [
        backendItemId,
        {
          backendItemId,
          backendTurnId: "backend-turn",
          semanticKind: "assistant_message",
          status: "completed",
          sourceOrder,
          markdown: { text },
        },
      ]),
    );
    expect(
      backendHistoryPageSchema.safeParse({
        orderedBackendTurnIds: ["backend-turn"],
        turnsById: {
          "backend-turn": {
            backendTurnId: "backend-turn",
            status: "completed",
            orderedBackendItemIds: backendItemIds,
          },
        },
        itemsById: backendItems,
      }).success,
    ).toBe(false);

    const itemIds = Array.from({ length: 512 }, (_, index) => `item-${index}`);
    const items = Object.fromEntries(
      itemIds.map((id) => [
        id,
        {
          id,
          turnId: "turn",
          kind: "assistant_message",
          status: "completed",
          revision: 0,
          markdown: { text },
        },
      ]),
    );
    expect(
      historyPageSchema.safeParse({
        summariesByTurnId: {},
        forkSource: { selectedCompletedTurn: { available: true }, latestProviderSnapshot: { available: true } },
        forksByTurnId: { "turn": { sourceTurnId: "turn", expectedTurnRevision: 0, available: true } },
        orderedTurnIds: ["turn"],
        turnsById: {
          turn: {
            id: "turn",
            status: "completed",
            revision: 0,
            orderedItemIds: itemIds,
          },
        },
        itemsById: items,
      }).success,
    ).toBe(false);
  });

  it("keeps valid maximum-ish non-transcript thread state readable", () => {
    const display = { text: "d".repeat(4_000) };
    const interactions = Array.from({ length: 16 }, (_, interactionIndex) => ({
      id: `interaction-${interactionIndex}`,
      threadId: "thread",
      sourceLabel: { text: "Extension" },
      openedAt: "2026-07-30T12:00:00.000Z",
      secret: false,
      destructive: false,
      cancellable: true,
      kind: "choice" as const,
      title: { text: "Choose" },
      options: Array.from({ length: 60 }, (_, optionIndex) => ({
        id: `option-${optionIndex}`,
        label: display,
        description: display,
      })),
      multiple: false,
    }));
    const snapshot = {
      thread: {
        id: "thread",
        workspaceId: "workspace",
        targetId: "target",
        title: { text: "Large thread" },
        backend: { label: display, brand: "pi" },
        backingState: "bound",
        inventoryState: "active",
        inventoryRevision: 0,
        threadRevision: 0,
        runState: "idle",
        queuedInputCount: 0,
        available: true,
        lastActivityAt: "2026-07-30T12:00:00.000Z",
        stateChangedAt: "2026-07-30T12:00:00.000Z",
        automations: { totalCount: 0, enabledCount: 0, pausedCount: 0, exhaustedCount: 0, inFlightCount: 0, attentionCount: 0, revision: 0 },
      },
      executionWorkspace: { kind: "direct" as const },
      backendSessionId: "provider-native-session-1",
      workspace: {
        id: "workspace",
        environmentId: "environment",
        projectId: "project-1",
        label: { text: "Workspace" },
        displayPath: { text: "/workspace" },
        available: true,
      },
      environment: {
        id: "environment",
        kind: "local",
        label: { text: "Machine" },
        available: true,
        directoryBrowsing: "available",
      },
      draft: {
        text: "x".repeat(262_144),
        contextExcerpts: [],
        attachments: [],
        taskReferences: [],
        revision: 0,
      },
      stashes: Array.from({ length: 50 }, (_, index) => ({
        id: `stash-${index}`,
        text: "s".repeat(262_144),
        contextExcerpts: [],
        attachments: [],
        taskReferences: [],
        createdAt: "2026-07-30T12:00:00.000Z",
      })),
      composerCommands: Array.from({ length: 512 }, (_, index) => ({
        invocation: `/command-${index}`,
        source: "extension" as const,
        description: display,
        argumentHint: display,
      })),
      agentTools: {
        policySet: null,
        runtimeAvailability: { availability: "available" },
        enabled: false,
        groups: [
          {
            id: "context",
            label: display,
            description: display,
            order: 10,
            tools: [
              {
                id: "agent.context",
                label: { text: "Sedes agent context" },
                description: { text: "Returns the source context." },
                order: 10,
                effects: {
                  application: "read",
                  modelUsage: "none",
                  external: "none",
                },
                enabled: false,
                available: true,
              },
            ],
          },
        ],
        presentation: { surface: "native", mode: "progressive" },
        presentationOptions: [
          { surface: "native", modes: ["progressive", "individual"] },
          { surface: "cli", modes: ["progressive", "individual"] },
        ],
        resourceScope: { allowOtherEnvironments: false, allowOtherProjects: true },
        revision: 0,
      },
      orderedTurnIds: [],
      turnsById: {},
      forkSource: {
        selectedCompletedTurn: {
          available: false,
          unavailableReason: { text: "No completed turn is available." },
        },
        latestProviderSnapshot: {
          available: false,
          unavailableReason: { text: "Provider snapshots are unavailable." },
        },
      },
      summariesByTurnId: {},
      forksByTurnId: {},
      itemsById: {},
      history: { hasOlder: false },
      runState: "idle",
      queue: [],
      capabilities: {
        revision: "capabilities",
        backend: { label: { text: "Pi" } },
        interactionMode: "interactive",
        runState: "idle",
        operations: [],
        deliveryModes: [],
        settings: [],
        composerActions: [],
        nonblockingQuestions: false,
        providerOutputArtifacts: { nativeImage: false },
        composerAttachments: {
          fileStaging: {
            availability: "unavailable" as const,
            reason: { text: "Attachment staging is unavailable." },
          },
          nativeImage: {
            availability: "unavailable" as const,
            reason: { text: "Native image input is unavailable." },
          },
          policy: COMPOSER_ATTACHMENT_POLICY,
        },
        interactions: [],
        providerFeatures: [],
        history: { available: true, paginated: true },
        automation: {
          available: true,
          canAttach: true,
          canRunNow: true,
          canCloneOnRun: true,
        },
      },
      settings: { revision: 0, values: [] },
      providerFeatures: [],
      usage: {},
      interactions,
      attention: { automationContexts: [] },
    };

    expect(normalizedThreadSnapshotSchema.safeParse(snapshot).success).toBe(
      true,
    );
    const checkpoint = {
      eventId: "00000000-0000-4000-8000-000000000001.7",
      projectionGeneration: "checkpoint-generation",
      snapshot,
      notices: [],
      capabilityThreadRevision: snapshot.thread.threadRevision,
      capabilityRunState: snapshot.runState,
    };
    expect(threadCheckpointSchema.parse(checkpoint)).toEqual(checkpoint);
    expect(threadEventEnvelopeSchema.safeParse(checkpoint).success).toBe(false);
    expect(threadCheckpointSchema.safeParse({
      ...checkpoint,
      capabilityThreadRevision: snapshot.thread.threadRevision + 1,
    }).success).toBe(false);
    expect(threadCheckpointSchema.safeParse({
      ...checkpoint,
      eventId: "00000000-0000-4000-8000-000000000001.9007199254740992",
    }).success).toBe(false);
    expect(threadCheckpointSchema.safeParse({
      ...checkpoint,
      tenantId: "browser-selected-authority",
    }).success).toBe(false);
    const itemFeature = {
      ref: { featureId: "fixture.item_annotation", schemaVersion: 1 },
      payload: { kind: "object" as const, entries: [] },
    };
    const itemFeatureCapability = {
      ref: itemFeature.ref,
      revision: 1,
      mutationRevision: 1,
      label: { text: "Item annotation" },
      availability: "available" as const,
      operations: [],
      presentationSlots: ["conversation_item" as const],
    };
    const snapshotWithItemFeature = {
      ...snapshot,
      orderedTurnIds: ["turn-1"],
      turnsById: {
        "turn-1": {
          id: "turn-1",
          revision: 1,
          status: "completed" as const,
          endedBy: "agent_settled" as const,
          orderedItemIds: ["item-1"],
        },
      },
      forksByTurnId: {
        "turn-1": {
          sourceTurnId: "turn-1",
          expectedTurnRevision: 1,
          available: true,
        },
      },
      itemsById: {
        "item-1": {
          id: "item-1",
          turnId: "turn-1",
          status: "completed" as const,
          revision: 1,
          kind: "assistant_message" as const,
          markdown: { text: "Choose a path." },
          providerFeatures: [itemFeature],
        },
      },
      capabilities: {
        ...snapshot.capabilities,
        providerFeatures: [itemFeatureCapability],
      },
    };
    expect(
      normalizedThreadSnapshotSchema.safeParse(snapshotWithItemFeature).success,
    ).toBe(true);
    expect(
      normalizedThreadSnapshotSchema.safeParse({
        ...snapshotWithItemFeature,
        capabilities: snapshot.capabilities,
      }).success,
    ).toBe(false);
    expect(
      normalizedThreadSnapshotSchema.safeParse({
        ...snapshotWithItemFeature,
        capabilities: {
          ...snapshot.capabilities,
          providerFeatures: [
            { ...itemFeatureCapability, presentationSlots: ["thread_details"] },
          ],
        },
      }).success,
    ).toBe(false);
    expect(
      normalizedThreadSnapshotSchema.safeParse({
        ...snapshot,
        backendSessionId: "x".repeat(129),
      }).success,
    ).toBe(false);
    const { interactionMode: _interactionMode, ...legacyCapabilities } =
      snapshot.capabilities;
    expect(
      normalizedThreadSnapshotSchema.safeParse({
        ...snapshot,
        capabilities: legacyCapabilities,
      }).success,
    ).toBe(false);
    const {
      providerOutputArtifacts: _providerOutputArtifacts,
      ...missingOutputArtifactCapability
    } = snapshot.capabilities;
    expect(
      normalizedThreadSnapshotSchema.safeParse({
        ...snapshot,
        capabilities: missingOutputArtifactCapability,
      }).success,
    ).toBe(false);
  });

  it("rejects contradictory operation, history, and generation state", () => {
    expect(
      conversationItemSchema.safeParse({
        ...common,
        kind: "command",
        phase: "result_streaming",
        command: { text: "npm test" },
      }).success,
    ).toBe(false);
    expect(
      conversationHistoryWindowSchema.safeParse({
        hasOlder: true,
      }).success,
    ).toBe(false);
    expect(
      threadEventEnvelopeSchema.safeParse({
        eventId: "hub.1",
        projectionGeneration: "generation-a",
        event: {
          type: "run_state",
          generation: "generation-b",
          state: "idle",
        },
      }).success,
    ).toBe(false);
  });

  it("covers backend ancillary events without provider escape hatches", () => {
    expect(
      backendConversationEventSchema.parse({
        type: "turn_updated",
        turn: {
          backendTurnId: "turn-1",
          completionCorrelations: ["operation-1"],
          status: "in_progress",
          orderedBackendItemIds: [],
        },
      }),
    ).toMatchObject({ type: "turn_updated" });
    expect(
      backendConversationEventSchema.parse({
        type: "usage_changed",
        usage: {
          context: { usedTokens: 12, windowTokens: 100, percent: 12 },
        },
      }),
    ).toMatchObject({ type: "usage_changed" });
    expect(
      backendConversationEventSchema.safeParse({
        type: "notice",
        notice: {
          id: "notice-1",
          tone: "warning",
          message: { text: "Bounded notice" },
          createdAt: "2026-01-01T00:00:00.000Z",
          rawPiPayload: {},
        },
      }).success,
    ).toBe(false);
  });
});


describe("application sidebar background-work wire contract", () => {
  const backgroundWork = { agents: 2, commands: 1, other: 0 };
  const backend = { label: { text: "Claude" }, brand: "claude" };
  const thread = {
    id: "thread-1", workspaceId: "workspace-1", targetId: "target-1",
    title: { text: "Thread" }, backend,
    backingState: "bound", inventoryState: "active", inventoryRevision: 0,
    threadRevision: 0, runState: "idle", queuedInputCount: 0, available: true,
    lastActivityAt: "2026-08-04T00:00:00.000Z", stateChangedAt: "2026-08-04T00:00:00.000Z",
    automations: { totalCount: 0, enabledCount: 0, pausedCount: 0, exhaustedCount: 0, inFlightCount: 0, attentionCount: 0, revision: 0 }, pinned: false, pinRevision: 0,
    preferredWorktree: null, preferredWorktreeRevision: 0, bookmarkRevision: 0,
    turnBookmarkCount: 0, nonArchivedWorkpadCount: 0, groupId: null, groupAssignmentRevision: 0,
    stashedPromptCount: 0, pendingQuestionCount: 0,
    terminalSummary: { runningCount: 0, retainedCount: 0 },
    attention: { wake: null, automationContext: null, unseenCompletion: { operationId: "operation-1" }, queueFailure: false },
    backgroundWork,
  };
  const snapshot = {
    environments: [{ id: "environment-1", kind: "local", label: { text: "Local" }, available: true, directoryBrowsing: "available" }],
    projects: [{ id: "project-1", name: "Project", revision: 0 }],
    workspaces: [{ id: "workspace-1", environmentId: "environment-1", projectId: "project-1", label: { text: "Workspace" }, displayPath: { text: "/workspace" }, available: true }],
    executionTargets: [{ backendInstanceId: "backend-1", id: "target-1", environmentId: "environment-1", label: { text: "Claude" }, backend, available: true, workspaceExecution: { kind: "direct_only" } }],
    threads: [thread], groups: [], forkOrigins: [], lineagePlacements: [], lineageFamilies: [],
    advisories: [], accountUsages: [], defaultNewThreadTargetId: "target-1", tasks: [],
  };
  it("rejects removed global totals and count-only events", () => {
    const counts = { active: 1, snoozed: 0, parked: 0, archived: 0 };
    for (const event of [
      { type: "snapshot", generation: "generation-1", snapshot: { ...snapshot, counts } },
      { type: "thread_upsert", generation: "generation-1", thread, counts },
      { type: "thread_remove", generation: "generation-1", threadId: thread.id, counts },
      { type: "inventory_counts_changed", generation: "generation-1", counts },
    ]) expect(normalizedApplicationEventSchema.safeParse(event).success).toBe(false);
    expect(normalizedApplicationEventSchema.safeParse({
      type: "thread_remove", generation: "generation-1", threadId: thread.id,
    }).success).toBe(true);
  });
  it.each(["parked", "settled"])("publishes %s as a distinct inventory state", (inventoryState) => {
    const event = { type: "thread_upsert", generation: "generation-1", thread: { ...thread, inventoryState } };
    expect(normalizedApplicationEventSchema.parse(event)).toMatchObject({ thread: { inventoryState } });
  });
  it("carries the same counts through snapshot and thread-upsert events without changing run state", () => {
    expect(SEDES_CLIENT_PROTOCOL_VERSION).toBe(229);
    expect(normalizedApplicationEventSchema.parse({ type: "snapshot", generation: "generation-1", snapshot }))
      .toMatchObject({ snapshot: { threads: [{ runState: "idle", backgroundWork }] } });
    expect(normalizedApplicationEventSchema.parse({ type: "thread_upsert", generation: "generation-1", thread }))
      .toMatchObject({ thread: { runState: "idle", backgroundWork } });
    const { backgroundWork: _omitted, ...quiet } = thread;
    expect(normalizedApplicationEventSchema.safeParse({ type: "thread_upsert", generation: "generation-1", thread: quiet }).success).toBe(true);
  });
  it.each([{ agents: -1 }, { commands: 0.1 }, { other: 1_000_001 }, { taskId: "native" }, { state: "unknown" }])(
    "rejects malformed or provider-private counts in both event shapes %j", (invalid) => {
      const invalidThread = { ...thread, backgroundWork: { ...backgroundWork, ...invalid } };
      expect(normalizedApplicationEventSchema.safeParse({ type: "snapshot", generation: "generation-1", snapshot: { ...snapshot, threads: [invalidThread] } }).success).toBe(false);
      expect(normalizedApplicationEventSchema.safeParse({ type: "thread_upsert", generation: "generation-1", thread: invalidThread }).success).toBe(false);
    },
  );
});
