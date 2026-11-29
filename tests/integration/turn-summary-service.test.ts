import { DEFAULT_QUEUE_RETRY_POLICY } from "../../src/server/db/repositories/queued-input-repository.js";
import { ConversationCreationRepository } from "../../src/server/db/repositories/conversation-creation-repository.js";
import { ThreadForceResetRepository } from "../../src/server/db/repositories/thread-force-reset-repository.js";
import Database from "better-sqlite3";
import { turnSummariesMigration } from "../../src/server/db/migrations/181-turn-summaries.js";
import { turnSummaryBodySchema } from "../../src/shared/protocol/notification.js";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  TurnSummaryRepository,
  type SummaryDelivery,
} from "../../src/server/db/repositories/turn-summary-repository.js";
import { TurnSummaryService } from "../../src/server/domain/turn-summary-service.js";
import {
  selectedSummarySource,
  summarySourceDigest,
} from "../../src/server/conversations/turn-summary-source.js";
import type { ConversationItem, ConversationTurn } from "../../src/shared/protocol/conversation.js";
import type { TrustedToolInvocationContext } from "../../src/server/agent-tools/contracts/agent-tool-contracts.js";
import { createInMemoryThreadRuntimeHarness } from "../support/in-memory-thread-runtime-harness.js";

const turn: ConversationTurn = {
  id: "turn",
  revision: 0,
  status: "completed",
  orderedItemIds: ["user", "assistant"],
};
const items: Record<string, ConversationItem> = {
  user: {
    id: "user",
    turnId: "turn",
    kind: "user_message",
    revision: 0,
    status: "completed",
    content: [{ kind: "text", text: { text: "What changed?" } }],
  },
  assistant: {
    id: "assistant",
    turnId: "turn",
    kind: "assistant_message",
    revision: 0,
    status: "completed",
    markdown: { text: "Final reply" },
  },
};
const sourceDigest = summarySourceDigest(turn, items)!;

describe("turn summary publication", { timeout: 30_000 }, () => {
  it("selects final and unclassified text while digesting ordered original messages before classification", () => {
    const progress = { responsePhase: "partial" as const, markdown: { text: "p".repeat(20_000) } };
    const fallback = { markdown: { text: "Without a label" } };
    const final = { responsePhase: "final" as const, markdown: { text: "Final reply" } };
    expect(selectedSummarySource(turn, items, [progress, fallback, final])).toMatchObject({
      userText: "What changed?", replyText: "Final reply", sourceDigest,
    });
    expect(selectedSummarySource(turn, items, [progress, fallback, { ...final, markdown: { text: "  " } }])).toMatchObject({
      replyText: "Without a label", replyTruncated: false, sourceDigest,
    });
    expect(selectedSummarySource(turn, items, [{ markdown: { text: " ".repeat(20_000) } }])?.replyText).toBeNull();
    const failed: ConversationTurn = {
      ...turn,
      status: "failed",
      failure: { message: { text: "Transport closed" } },
    };
    expect(
      selectedSummarySource(failed, items, [progress]),
    ).toMatchObject({ failureMessage: "Transport closed", replyText: null, sourceDigest });
    expect(summarySourceDigest(turn, { user: items.user! })).toBeUndefined();
    expect(summarySourceDigest({ ...turn, orderedItemIds: ["assistant", "user"] }, items)).not.toEqual(
      sourceDigest,
    );
  });

  it("revokes unresolved recipient grants without erasing click receipts and cascades source deletion", () => {
    const db = new Database(":memory:");
    try {
      db.pragma("foreign_keys = ON");
      db.exec(`CREATE TABLE thread_principal_state (
        tenant_id TEXT, principal_id TEXT, thread_id TEXT, PRIMARY KEY(tenant_id,principal_id,thread_id));
        INSERT INTO thread_principal_state VALUES ('tenant','principal','source'), ('tenant','principal','recipient')`);
      db.exec(turnSummariesMigration.sql!);
      const scope = { tenantId: "tenant", principalId: "principal" };
      const repository = new TurnSummaryRepository(db, { getInventory: vi.fn() });
      const delivery: SummaryDelivery = {
        deliveryId: "notice",
        operationId: "admission",
        deliveryMode: "queue",
        sourceThreadId: "source",
        sourceTurnId: turn.id,
        recipientThreadId: "recipient",
        sourceDigest,
        origin: "manual",
        dispatchGeneration: null,
        userInputRevision: null,
        sourceOrigin: null,
      };
      db.transaction(() => repository.recordDelivery(scope, delivery))();
      db.prepare("UPDATE turn_summaries SET summary_text='Previous result',revision=1,origin='manual'").run();
      db.prepare("DELETE FROM thread_principal_state WHERE thread_id='recipient'").run();
      expect(repository.existingDelivery(scope, "notice")).toEqual(delivery);
      expect(() =>
        repository.publish(
          scope,
          "recipient",
          { deliveryId: "notice", result: { kind: "use_original" } },
          () => {},
        ),
      ).toThrow("does not authorize");
      expect(repository.readBodies(scope, "source", { turns: [{ turnId: turn.id, revision: 1 }] }).results[0]).toMatchObject({ text: "Previous result", revision: 1 });
      db.prepare("DELETE FROM thread_principal_state WHERE thread_id='source'").run();
      expect(repository.existingDelivery(scope, "notice")).toBeUndefined();
      expect(db.prepare("SELECT 1 FROM turn_summaries").get()).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("restores only the predecessor of an unpersisted first send and rejects force-reset or pre-input recovery grants", async () => {
    const h = await createInMemoryThreadRuntimeHarness();
    try {
      const createThread = async (title: string) =>
        (
          await h.lifecycle.createServerDraft(h.scope, {
            workspaceId: h.workspaceRecord.id,
            connectionProfileId: h.connection.id,
            title,
            initialText: "",
          })
        ).applicationThreadId;
      const source = await createThread("Source");
      const creations = new ConversationCreationRepository(h.database);
      const repository = new TurnSummaryRepository(h.database, h.inventoryRepository);
      const firstSend = async () => {
        const recipient = await createThread("Recipient");
        const id = randomUUID();
        const attemptId = randomUUID();
        const origin = {
          kind: "thread_notification" as const,
          deliveryId: id,
          sourceThreadId: source,
          sourceTurnId: turn.id,
          sourceThreadLabel: { text: "Source" },
          event: "turn.completed" as const,
          automatic: false,
          allowRecipientVoice: false,
        };
        h.database.transaction(() => {
          repository.recordDelivery(h.scope, {
            deliveryId: id,
            operationId: id,
            deliveryMode: "submit",
            sourceThreadId: source,
            sourceTurnId: turn.id,
            recipientThreadId: recipient,
            sourceDigest,
            origin: "manual",
            dispatchGeneration: null,
            userInputRevision: null,
            sourceOrigin: null,
          });
          creations.prepare(h.scope, recipient, {
            attemptId,
            mutationId: id,
            expectedThreadRevision: h.inventoryRepository.getThread(h.scope, recipient).thread.revision,
            creationKind: "first_input",
            sourceKind: "direct_input",
            initialInputText: "Notify",
            initialAttachmentIds: [],
            notificationOrigin: origin,
            backendCreationCorrelation: randomUUID(),
            now: Date.now(),
          });
        })();
        return { recipient, id, attemptId };
      };
      const submit = (attempt: Awaited<ReturnType<typeof firstSend>>) => {
        const { recipient, attemptId } = attempt;
        creations.markExternalCallStarted(h.scope, recipient, attemptId, Date.now());
        creations.recordConversationIdentified(h.scope, recipient, attemptId, {
          backendConversationId: randomUUID(),
          opaqueBindingDetail: "opaque",
          now: Date.now(),
        });
        creations.markFirstSubmissionStarted(h.scope, recipient, attemptId, {
          reconciliationToken: randomUUID(),
          retryAnchor: randomUUID(),
          now: Date.now(),
        });
      };
      const publish = (attempt: Awaited<ReturnType<typeof firstSend>>) =>
        repository.publish(
          h.scope,
          attempt.recipient,
          { deliveryId: attempt.id, result: { kind: "summary", text: "Summary" } },
          () => {},
        );
      const original = await firstSend();
      submit(original);
      const cancelled = await firstSend();
      const nextCancelled = await firstSend();
      creations.abortProvenUnpersisted(h.scope, cancelled.recipient, cancelled.attemptId, {
        expected: "prepared",
        now: Date.now(),
      });
      expect(() => publish(original)).toThrow("superseded");
      creations.abortProvenUnpersisted(h.scope, nextCancelled.recipient, nextCancelled.attemptId, {
        expected: "prepared",
        now: Date.now(),
      });
      expect(repository.existingDelivery(h.scope, cancelled.id)?.firstSendDisposition).toBe("aborted");
      expect(() => publish(nextCancelled)).toThrow("does not authorize");
      expect(publish(original).summary.revision).toBe(1);
      const unknown = await firstSend();
      creations.markExternalCallStarted(h.scope, unknown.recipient, unknown.attemptId, Date.now());
      creations.markRecoveryRequired(h.scope, unknown.recipient, unknown.attemptId, {
        expected: "external_call_started",
        diagnostic: "Creation unknown",
        now: Date.now(),
      });
      expect(() => publish(unknown)).toThrow("does not authorize");
      const reset = await firstSend();
      submit(reset);
      creations.markRecoveryRequired(h.scope, reset.recipient, reset.attemptId, {
        expected: "first_submission_started",
        diagnostic: "Submission unknown",
        now: Date.now(),
      });
      const resets = new ThreadForceResetRepository(h.database);
      resets.forceReset(h.scope, reset.recipient, {
        expectedBlockerFingerprint: resets.impact(h.scope, reset.recipient).blockerFingerprint,
        mutationId: randomUUID(),
        now: Date.now(),
      });
      expect(repository.existingDelivery(h.scope, reset.id)?.firstSendDisposition).toBe("force_reset");
      expect(() => publish(reset)).toThrow("does not authorize");
      expect(repository.readBodies(h.scope, source, { turns: [{ turnId: turn.id, revision: 1 }] }).results[0]).toMatchObject({ revision: 1, text: "Summary" });
    } finally {
      await h.close();
    }
  });

  it("authorizes the assigned recipient, preserves idempotent results and publishes quiet or live changes after commit", async () => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    try {
      const createThread = async (title: string) =>
        (
          await h.lifecycle.createServerDraft(h.scope, {
            workspaceId: h.workspaceRecord.id,
            connectionProfileId: h.connection.id,
            title,
            initialText: "",
          })
        ).applicationThreadId;
      const original = await createThread("Original");
      const recipient = await createThread("Summarizer");
      const repository = new TurnSummaryRepository(h.database, h.inventoryRepository);
      const changed = vi.fn();
      const live = vi.fn();
      let generation = 9;
      let originalChannelEnabled = true;
      let currentTurn = turn.id;
      let authorized = true;
      const canonical = selectedSummarySource(turn, items, [{ markdown: { text: "Final reply" } }])!;
      const readSource = vi.fn(async () => canonical);
      const onError = vi.fn();
      const service = new TurnSummaryService(repository, {
        source: readSource,
        assertPublishEnabled: () => {
          if (!authorized) throw new Error("disabled");
        },
        onChanged: changed,
        onLiveSummary: live,
        dispatchGeneration: () => generation,
        canDeliverOriginalReading: (_scope, _threadId, expected) => originalChannelEnabled && expected === generation,
        summaryVoiceCurrent: async (_scope, _threadId, turnId, revision) => turnId === currentTurn && revision === 1,
        onError,
      });
      const recipientContext = {
        tenantId: h.scope.tenantId,
        principalId: h.scope.principalId,
        subject: { kind: "thread_agent", sourceThreadId: recipient },
        abortSignal: new AbortController().signal,
      } as TrustedToolInvocationContext;
      await h.mutations.admitInput(h.scope, recipient, {
        mutationId: randomUUID(),
        text: "Introduction",
        origin: { clientId: randomUUID() },
        runningPolicy: { mode: "queue" },
      });
      await vi.waitFor(() => expect(h.actors.observeInputRuntime(h.scope, recipient)?.settled).toBe(true));
      await Promise.all(h.completionFollowUps.splice(0));
      const admit = async (
        origin: SummaryDelivery["origin"] = "automatic",
        dispatchGeneration = 9,
        action: "accept" | "cancel" | "retry" = "accept",
      ) => {
        const operationId = randomUUID();
        const delivery: SummaryDelivery = {
          deliveryId: randomUUID(),
          operationId,
          deliveryMode: "queue",
          sourceThreadId: original,
          sourceTurnId: turn.id,
          recipientThreadId: recipient,
          sourceDigest,
          origin,
          dispatchGeneration,
          userInputRevision: 1,
          sourceOrigin: null,
        };
        const { item } = h.database.transaction(() => {
          const admitted = h.queueRepository.enqueue(h.scope, recipient, {
            mutationId: operationId,
            text: "Notification",
            now: Date.now(),
            contextExcerpts: [],
            attachmentIds: [],
            taskReferences: [],
            source: {
              kind: "thread_notification",
              resolvedDeliveryMode: "queue",
              expectedThreadRevision: h.inventoryRepository.getThread(h.scope, recipient).thread.revision,
              inputOrigin: {
                kind: "thread_notification",
                deliveryId: delivery.deliveryId,
                sourceThreadId: original,
                sourceTurnId: turn.id,
                sourceThreadLabel: { text: "Original" },
                event: "turn.completed",
                automatic: origin === "automatic",
                allowRecipientVoice: false,
              },
            },
          });
          service.recordDelivery(h.scope, delivery);
          return admitted;
        })();
        if (action === "cancel") {
          h.queueRepository.cancel(h.scope, recipient, item.id, { now: Date.now() });
        } else {
          expect(h.queueRepository.claimHead(h.scope, recipient, "test-anchor", Date.now())?.id).toBe(item.id);
          let acceptedId = item.id;
          if (action === "retry") {
            h.queueRepository.handleCleanFailure(h.scope, recipient, item.id, {
              expectedState: "dispatching",
              retryable: false,
              retryPolicy: DEFAULT_QUEUE_RETRY_POLICY,
              diagnostic: "Provider refused the input",
              now: Date.now(),
            });
            const request = {
              deliveryId: delivery.deliveryId,
              result: { kind: "summary" as const, text: "Early reply" },
            };
            expect(() => repository.publish(h.scope, recipient, request, () => {})).toThrow(
              "does not authorize",
            );
            const retried = h.queueRepository.retryFailed(h.scope, recipient, item.id, {
              mutationId: randomUUID(),
              now: Date.now(),
            });
            expect(retried.item.mutationId).not.toBe(operationId);
            expect(() => repository.publish(h.scope, recipient, request, () => {})).toThrow(
              "does not authorize",
            );
            expect(h.queueRepository.claimHead(h.scope, recipient, "retry-anchor", Date.now())?.id).toBe(
              retried.item.id,
            );
            acceptedId = retried.item.id;
          }
          h.queueRepository.markAccepted(h.scope, recipient, acceptedId, {
            expectedState: "dispatching",
            acceptedAt: Date.now(),
          });
        }
        return delivery.deliveryId;
      };
      const publish = (id: string, text: string) =>
        service.publish({ deliveryId: id, result: { kind: "summary", text } }, recipientContext);
      const first = await admit();
      await expect(
        service.publish(
          { deliveryId: first, result: { kind: "use_original" } },
          {
            ...recipientContext,
            subject: { kind: "thread_agent", sourceThreadId: original, backendKind: "pi" },
          },
        ),
      ).rejects.toThrow("does not authorize");
      expect(() => service.readBodies({ ...h.scope, principalId: "other" }, original, { turns: [{ turnId: turn.id, revision: 1 }] })).toThrow();
      authorized = false;
      await expect(publish(first, "Test")).rejects.toThrow("disabled");
      authorized = true;
      await expect(publish(first, "Short reply")).resolves.toMatchObject({ revision: 1, available: true });
      await expect(publish(first, "Short reply")).resolves.toMatchObject({ revision: 1 });
      await expect(publish(first, "Conflicting")).rejects.toThrow("different summary decision");
      expect(changed.mock.calls).toEqual([[h.scope, original, { turnId: turn.id, revision: 1, available: true, origin: "automatic", text: "Short reply" }]]);
      expect(live.mock.calls[0]?.[1]).toMatchObject({ decisionKind: "summary", summaryText: "Short reply", voiceCurrent: true });
      const older = await admit();
      const newest = await admit("manual");
      await expect(publish(older, "Too late")).rejects.toThrow("superseded");
      const bodyAt = (revision: number) => service.readBodies(h.scope, original, { turns: [{ turnId: turn.id, revision }] }).results[0];
      expect(bodyAt(1)).toMatchObject({ status: "found", text: "Short reply" });
      await service.publish({ deliveryId: newest, result: { kind: "use_original" } }, recipientContext);
      expect(bodyAt(1)).toMatchObject({ status: "stale", current: { revision: 2, available: false, origin: "manual" } });
      expect(live).toHaveBeenCalledTimes(1);
      currentTurn = "newer-turn";
      await publish(await admit(), "Readable later");
      expect(live.mock.calls.at(-1)?.[1]).toMatchObject({ voiceCurrent: false });
      const pending = await admit();
      const incomplete = service.reconcile(h.scope, original, { turnsById: { turn }, itemsById: { user: items.user! } }, [turn.id]);
      expect(incomplete.clears).toEqual([]);
      expect(bodyAt(3)).toMatchObject({ status: "found", text: "Readable later" });
      const edited = {
        turnsById: { turn },
        itemsById: {
          ...items,
          assistant: {
            ...items.assistant!,
            kind: "assistant_message",
            markdown: { text: "Changed" },
          } as ConversationItem,
        },
      };
      const disconnected = service.reconcile(h.scope, original, { ...edited, runState: "disconnected" }, [turn.id]);
      expect(disconnected.clears).toEqual([]);
      expect(disconnected.summariesByTurnId[turn.id]).toEqual({ revision: 3, available: true, origin: "automatic" });
      const updated = service.reconcile(h.scope, original, edited, [turn.id, "missing"]);
      await expect(publish(pending, "Stale result")).rejects.toThrow("superseded");
      expect(updated.summariesByTurnId).toEqual({ [turn.id]: { revision: 4, available: false, origin: "automatic" } });
      expect(updated.clears).toEqual([{ turnId: turn.id, revision: 4, available: false, origin: "automatic" }]);
      expect(changed).toHaveBeenCalledTimes(3); // The caller sequences the newly committed clear.
      await service.readSource(h.scope, original, turn.id);
      generation = 10;
      await publish(await admit(), "No playback after restart");
      expect(live).toHaveBeenCalledTimes(2);
      await expect(publish(await admit("manual", 10, "cancel"), "Cancelled")).rejects.toThrow(
        "does not authorize",
      );
      await expect(
        publish(await admit("manual", 10, "retry"), "Accepted retried input"),
      ).resolves.toMatchObject({ available: true });
      await expect(publish(randomUUID(), "Wrong delivery")).rejects.toThrow("does not authorize");

      const chooseOriginal = (deliveryId: string) => service.publish({ deliveryId, result: { kind: "use_original" } }, recipientContext);
      const automatic = () => admit("automatic", generation);
      originalChannelEnabled = false;
      readSource.mockClear();
      live.mockClear();
      expect((await chooseOriginal(await automatic())).available).toBe(false);
      expect(readSource).not.toHaveBeenCalled();
      expect(live).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();

      originalChannelEnabled = true;
      readSource.mockImplementationOnce(async () => { originalChannelEnabled = false; return canonical; });
      await chooseOriginal(await automatic());
      expect(live).not.toHaveBeenCalled();
      originalChannelEnabled = true;
      const originalId = await automatic();
      currentTurn = turn.id;
      readSource.mockClear();
      live.mockClear();
      const decision = await chooseOriginal(originalId);
      expect(decision.available).toBe(false);
      expect(bodyAt(decision.revision)).toMatchObject({ status: "stale", current: { revision: decision.revision, available: false } });
      expect(live.mock.calls[0]?.[1]).toMatchObject({ decisionKind: "use_original", summaryText: "Final reply", voiceCurrent: true });
      expect(await chooseOriginal(originalId)).toEqual(decision);
      await chooseOriginal(await admit("manual", generation));
      expect(readSource).toHaveBeenCalledTimes(1);
      expect(live).toHaveBeenCalledTimes(1);

      readSource.mockResolvedValueOnce({ ...canonical, sourceDigest: "different" });
      await chooseOriginal(await automatic());
      readSource.mockResolvedValueOnce({ ...canonical, replyText: "  " });
      await chooseOriginal(await automatic());
      readSource.mockResolvedValueOnce({ ...canonical, replyText: null });
      await chooseOriginal(await automatic());
      const unavailable = new Error("History unavailable");
      readSource.mockRejectedValueOnce(unavailable);
      await chooseOriginal(await automatic());
      expect(onError.mock.calls).toEqual([[unavailable]]);
      // The earlier decision is still the published revision while a newer notification is admitted.
      const superseded = await automatic();
      readSource.mockImplementationOnce(async () => { await automatic(); return canonical; });
      await chooseOriginal(superseded);
      readSource.mockImplementationOnce(async () => { generation += 1; return canonical; });
      await chooseOriginal(await automatic());
      readSource.mockImplementationOnce(async () => {
        repository.invalidate(h.scope, original, turn.id, "a".repeat(64));
        return canonical;
      });
      await chooseOriginal(await automatic());
      await service.readSource(h.scope, original, turn.id);
      expect(live).toHaveBeenCalledTimes(1);

      currentTurn = "later";
      const escaped = "Quoted reply\n" + "\u0001".repeat(8_192) + "late text";
      readSource.mockResolvedValueOnce({ ...canonical, replyText: escaped, replyTruncated: true });
      await chooseOriginal(await automatic());
      expect(live).toHaveBeenCalledTimes(2);
      const bounded = live.mock.calls.at(-1)?.[1];
      expect(bounded.voiceCurrent).toBe(false);
      expect(bounded.summaryText).toMatch(/^Quoted reply\n/);
      expect(bounded.summaryText).toMatch(/…$/);
      expect(turnSummaryBodySchema.safeParse(bounded.summaryText).success).toBe(true);
      expect(bodyAt(1)).toMatchObject({ status: "stale", current: { available: false } });
      expect(onError.mock.calls).toEqual([[unavailable]]);
    } finally {
      await h.close();
    }
  });
});
