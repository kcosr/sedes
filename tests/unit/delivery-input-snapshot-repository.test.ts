import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ConversationOperationRepository } from "../../src/server/db/repositories/conversation-operation-repository.js";
import { DeliveryInputSnapshotRepository } from "../../src/server/db/repositories/delivery-input-snapshot-repository.js";
import {
  completionCallbackText,
  ThreadCompletionCallbackRepository,
} from "../../src/server/db/repositories/thread-completion-callback-repository.js";
import { formatInlineThreadReferenceText } from "../../src/shared/thread-references.js";
import { applicationSummaryFixture } from "../support/application-summary-fixture.js";

const target = { kind: "turn", turnId: "active-turn" } as const;
const content = { attachments: [], contextExcerpts: [], taskContexts: [] };

function fixture(mode: "steer" | "queue", mixed = true, storedText?: string) {
  const { database, scope, inventory, ids, bindings, completion, queue } = applicationSummaryFixture(3);
  const [thread, agent, fork] = ids as [string, string, string];
  for (const id of ids) bindings.bindDiscoveredConversation(scope, id, { backendConversationId: randomUUID(), now: 310 });
  const revision = () => inventory.getThread(scope, thread).thread.revision;
  const callbacks = new ThreadCompletionCallbackRepository(database);
  const operations = new ConversationOperationRepository(database);
  const snapshots = new DeliveryInputSnapshotRepository(database);
  const sourceThreadLabel = {
    text: "Reviewer",
    truncation: { truncated: true, reason: "byte_limit", retainedBytes: 8, originalBytes: 13 },
  } as const;
  const result = { text: "Verified" };
  const register = () => {
    const operationId = randomUUID(), completionIdentity = randomUUID();
    const { callback } = callbacks.register(scope, {
      callerThreadId: thread, targetThreadId: agent, targetOperationId: operationId, registeredAt: 320,
    });
    completion.recordAccepted(scope, agent, { operationId, acceptedAt: 330, backendCorrelation: operationId });
    completion.observeBackendCompletion(scope, agent, {
      backendCorrelation: operationId, applicationTurnId: "reply", completionIdentity, outcome: "completed",
      result, classifiedResult: null, observedAt: 340,
    });
    return { callbackId: callback.id, completionIdentity };
  };
  const source = register();
  const text = storedText ?? completionCallbackText(agent, sourceThreadLabel, "completed", result);
  const report = queue.enqueue(scope, thread, {
    mutationId: randomUUID(), contextExcerpts: [], attachmentIds: [], taskReferences: [], text, now: 350,
    source: {
      kind: "completion_callback", outcome: "completed", ...source, expectedThreadRevision: revision(),
      sourceThreadLabel, requestedDeliveryMode: mode, resolvedDeliveryMode: mode,
      ...(mode === "steer" ? { requestedSteerTarget: target, resolvedSteerTarget: target } : {}),
    },
  }).item;
  const members = [];
  members.push({
    queuedInputId: report.id, deliveryOperationId: report.mutationId, text, outcome: "completed",
    origin: { kind: "agent_result", sourceThreadId: agent, sourceThreadLabel, callbackId: source.callbackId },
  });
  if (mixed) {
    const clientId = randomUUID();
    const enqueueHuman = (body: string, now: number) => {
      const draft = inventory.saveDraft(scope, thread, {
        text: body, contextExcerpts: [], taskReferenceIds: [], attachmentIds: [],
        expectedRevision: inventory.getDraft(scope, thread).revision, now,
      });
      return queue.enqueue(scope, thread, {
        mutationId: randomUUID(), origin: { clientId }, text: body, contextExcerpts: [],
        attachmentIds: [], taskReferences: [], now: now + 1,
        source: {
          kind: "composer", expectedThreadRevision: revision(), expectedDraftRevision: draft.revision,
          ...(mode === "steer"
            ? { requestedDeliveryMode: "steer", resolvedDeliveryMode: "steer",
                requestedSteerTarget: target, resolvedSteerTarget: target } as const
            : { requestedDeliveryMode: "queue", resolvedDeliveryMode: "queue" } as const),
        },
      }).item;
    };
    // Identical user text must never acquire a callback origin from its neighbor.
    const human = enqueueHuman(text, 360);
    members.push({ queuedInputId: human.id, deliveryOperationId: human.mutationId, text });
    const threadReferenceParts = ["See ", { threadId: agent, title: "Reviewer", project: "Follow-ups" }, " for details."];
    const linked = enqueueHuman(formatInlineThreadReferenceText(threadReferenceParts), 370);
    members.push({
      queuedInputId: linked.id, deliveryOperationId: linked.mutationId,
      text: `See [Reviewer](sedes-thread:${agent}) for details.`, threadReferenceParts,
    });
  }
  return { database, scope, thread, fork, queue, callbacks, report, source, completion, operations, snapshots, members, revision, register };
}

describe("delivery snapshots across queue recovery", () => {
  it.each(["late acceptance", "unused turn"] as const)("retains authors and inline references for both linked Steers and a fork after %s", outcome => {
    const { database, scope, thread, fork, queue, operations, snapshots, members, report, completion, revision } = fixture("steer");
    try {
      const expectedThreadRevision = revision();
      const { item, priorState } = queue.reserveHeadForSteer(scope, thread, report.id, {
        expectedThreadRevision, steerOperationId: report.mutationId, target, now: 380,
      });
      const { mutationId, id, text } = item;
      operations.prepareQueuedInputSteer(scope, thread, {
        mutationId, queuedInputId: id, text, contextExcerpts: [], attachmentIds: [], taskContexts: [],
        expectedThreadRevision, priorQueueState: priorState, priorNextAttemptAt: null, priorDiagnostic: null, now: 380,
      });
      operations.markSteerSubmissionStarted(scope, mutationId, target);
      const input = { ...content, applicationOperationId: mutationId, text, createdAt: 390 };
      const original = snapshots.prepare(scope, thread, input);
      expect(original.batchMembers).toEqual(members);
      expect(Object.isFrozen(original.batchMembers?.[0]?.origin?.sourceThreadLabel.truncation)).toBe(true);
      const parts = original.batchMembers![2]!.threadReferenceParts!;
      expect(Object.isFrozen(parts)).toBe(true);
      expect(Object.isFrozen(parts[1])).toBe(true);
      queue.markSteerUncertain(scope, thread, id, {
        steerOperationId: mutationId, now: 400, diagnostic: "Lost reply", allowResend: true, allowQueueIfUnused: true,
      });
      const resend = randomUUID();
      expect(queue.reserveSteerResend(scope, thread, id, mutationId, resend)).toBe(true);
      const copy = { ...input, applicationOperationId: resend, createdAt: 30_400 };
      expect(() => snapshots.prepare(scope, thread, { ...copy, text: "different" })).toThrow(/original batch/);
      expect(snapshots.prepare(scope, thread, copy).batchMembers).toEqual(members);
      const ids = [...members.map(member => member.deliveryOperationId), mutationId, resend];
      operations.failSteerUnknown(scope, mutationId, "Unconfirmed", 60_400);
      queue.failSteerUnknown(scope, thread, id, {
        steerOperationId: mutationId, now: 60_400, expectedState: "uncertain", diagnostic: "Unconfirmed",
      });
      expect(operations.listAbandonedOperations(scope, thread, ids)).toEqual([]);
      if (outcome === "late acceptance") {
        operations.acceptSteer(scope, mutationId, 60_500);
        completion.recordAccepted(scope, thread, { operationId: mutationId, backendCorrelation: resend, acceptedAt: 60_500 });
        queue.acceptSteered(scope, thread, id, {
          expectedState: "failed", steerOperationId: mutationId, backendCorrelation: resend, acceptedAt: 60_500,
        });
        expect(queue.readInputProjectionState(scope, thread, id).deliveryOperationId).toBe(mutationId);
        expect(operations.listAbandonedOperations(scope, thread, ids)).toEqual(ids.slice(0, -1));
        expect(operations.listAbandonedOperations({ ...scope, principalId: "other" }, thread, ids)).toEqual([]);
        expect(operations.isOperationAbandoned(scope, thread, report.mutationId)).toBe(false);
      } else {
        expect(queue.queueUnusedSteer(scope, thread, id, mutationId, 60_500)).toBe(true);
        expect(queue.claimHead(scope, thread, "anchor", 60_510)).toMatchObject({ id, mutationId, batchMembers: members });
        expect(snapshots.prepare(scope, thread, { ...input, rootSubmit: true, createdAt: 60_520 })).toEqual(original);
      }
      const reopened = new DeliveryInputSnapshotRepository(database);
      expect(reopened.copyThread(scope, thread, fork)).toBe(2);
      for (const operation of [mutationId, resend]) {
        expect(reopened.find(scope, fork, operation)).toMatchObject({ deliveryOperationId: operation, batchMembers: members });
      }
      expect(queue.list(scope, fork)).toHaveLength(0);
    } finally { database.close(); }
  });

  it("reuses a report queued before headers included the source thread ID", () => {
    const text = "Agent result from Reviewer (completed):\n\nVerified";
    const { database, scope, thread, queue, callbacks, report, register } = fixture("queue", false, text);
    try {
      const sibling = register();
      expect(callbacks.reuseTurnDelivery(scope, thread, sibling.callbackId, sibling.completionIdentity, 600)).toBe(report.id);
      expect(queue.get(scope, thread, report.id).text).toBe(text);
    } finally { database.close(); }
  });

  it.each([false, true])("reuses the latest explicit attempt for a sibling callback (mixed: %s)", mixed => {
    const { database, scope, thread, queue, callbacks, snapshots, members, report, source, revision, register } = fixture("queue", mixed);
    try {
      let latest = report;
      for (const now of [400, 500]) {
        const attempt = queue.claimHead(scope, thread, "anchor", now)!;
        queue.handleCleanFailure(scope, thread, attempt.id, {
          expectedState: "dispatching", retryable: false, withdrawn: true, failureReason: "not_sent",
          retryPolicy: { maximumRetries: 0, baseDelayMilliseconds: 1, maximumDelayMilliseconds: 1 },
          now: now + 10, diagnostic: "Withdrawn",
        });
        latest = queue.retryFailed(scope, thread, attempt.id, {
          agentResultsOnly: true, mutationId: randomUUID(), expectedThreadRevision: revision(), now: now + 20,
        }).item;
        if (mixed) {
          expect(snapshots.prepare(scope, thread, {
            ...content, applicationOperationId: latest.mutationId, createdAt: now + 30, text: latest.text,
          }).batchMembers).toEqual(members);
        }
      }
      const sibling = register();
      expect(callbacks.reuseTurnDelivery(scope, thread, sibling.callbackId, sibling.completionIdentity, 600)).toBe(latest.id);
      expect(callbacks.reuseTurnDelivery(scope, thread, source.callbackId, source.completionIdentity, 600)).toBe(report.id);
      expect(callbacks.listReadyForMaterialization(scope)).toEqual([]);
    } finally { database.close(); }
  });
});
