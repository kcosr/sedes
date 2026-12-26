import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { DatabaseApplicationThreadSummaryReader } from "../../src/server/application/database-application-summary-reader.js";
import { ConversationOperationRepository } from "../../src/server/db/repositories/conversation-operation-repository.js";
import { QueuePauseRepository } from "../../src/server/db/repositories/queue-pause-repository.js";
import { DEFAULT_QUEUE_RETRY_POLICY } from "../../src/server/db/repositories/queued-input-repository.js";
import { ThreadAttentionService } from "../../src/server/domain/thread-attention-service.js";
import { ThreadForceResetRepository } from "../../src/server/db/repositories/thread-force-reset-repository.js";
import { MAXIMUM_ACTIVE_QUEUED_INPUTS } from "../../src/shared/queued-input-order.js";
import { dismissQueueFailureResultSchema, threadApplicationMutationResultSchema, threadApplicationOperationSchema } from "../../src/shared/protocol/api.js";
import { createInMemoryThreadRuntimeHarness } from "../support/in-memory-thread-runtime-harness.js";

type Harness = Awaited<ReturnType<typeof createInMemoryThreadRuntimeHarness>>;

async function running(h: Harness, stopId: string = randomUUID()) {
  const { scope } = h;
  const pause = new QueuePauseRepository(h.database);
  const origin = { clientId: randomUUID() };
  const { applicationThreadId: threadId } = await h.lifecycle.createServerDraft(scope, {
    workspaceId: h.workspaceRecord.id, connectionProfileId: h.connection.id,
    title: "Stop and Send", initialText: "",
  });
  // Keep the first turn active until the real control interrupts it.
  const submits = vi.spyOn(h.driver, "scheduleScriptedResponse").mockImplementationOnce(() => undefined);
  const first = await h.mutations.admitInput(scope, threadId, {
    mutationId: randomUUID(), text: "First turn", origin, runningPolicy: { mode: "queue" },
  });
  await vi.waitFor(() => expect(h.actors.observeInputRuntime(scope, threadId)?.runState).toBe("running"));
  const thread = () => h.inventoryRepository.getThread(scope, threadId);
  const revisions = () => ({
    expectedThreadRevision: thread().thread.revision,
    expectedDraftRevision: thread().draft.revision,
  });
  const write = (text: string) => h.inventoryRepository.saveDraft(scope, threadId, {
    text, contextExcerpts: [], taskReferenceIds: [], attachmentIds: [],
    expectedRevision: thread().draft.revision, now: Date.now(),
  });
  const queue = async (text: string) => {
    write(text);
    const result = await h.mutations.mutate(scope, threadId, {
      kind: "deliver", mutationId: randomUUID(), mode: "queue", origin, ...revisions(),
    });
    if (result.status !== "delivery_queued") throw new Error("expected_queue");
    return result.queuedInputId;
  };
  const unconfirmed = (messages: string[]) => {
    const target = { kind: "turn", turnId: "current" } as const;
    const [first] = messages.map(text => {
      write(text);
      return h.queueRepository.enqueue(scope, threadId, {
        mutationId: randomUUID(), text, contextExcerpts: [], attachmentIds: [], taskReferences: [], now: Date.now(), origin,
        source: {
          kind: "composer", ...revisions(), requestedDeliveryMode: "steer", requestedSteerTarget: target,
          resolvedDeliveryMode: "steer", resolvedSteerTarget: target,
        },
      }).item;
    });
    const { item } = h.queueRepository.reserveHeadForSteer(scope, threadId, first!.id, {
      steerOperationId: first!.mutationId, target, expectedThreadRevision: revisions().expectedThreadRevision, now: Date.now(),
    });
    return h.queueRepository.failSteerUnknown(scope, threadId, item.id, {
      expectedState: "dispatching", steerOperationId: item.mutationId, diagnostic: "Unknown", now: Date.now(),
    });
  };
  const stop = { kind: "interrupt", operationId: stopId } as const;
  const interrupt = async () => {
    expect(await h.mutations.mutate(scope, threadId, stop)).toMatchObject({ status: "accepted" });
    await vi.waitFor(() => expect(h.actors.observeInputRuntime(scope, threadId)?.settled).toBe(true));
    await h.queueDispatcher.onAuthoritativeSettled(scope, threadId);
    // The durable completion observer also advances the thread revision.
    // Wait for it before capturing a version for the user's next action.
    await vi.waitFor(() => expect(h.completion.get(scope, threadId, first.operationId).lastCompletionIdentity).not.toBeNull());
    await Promise.all(h.completionFollowUps.splice(0));
  };
  const resume = (action: "resume" | "append") => ({
    kind: "resume_queue" as const, action, pauseId: stop.operationId,
    origin, mutationId: randomUUID(), ...revisions(),
  });
  return { threadId, pause, thread, revisions, write, queue, unconfirmed, interrupt, resume, submits, stop };
}

describe("user Stop and paused composer Send", { timeout: 30_000 }, () => {
  it.each(["resume", "append"] as const)("retains the queue across Stop and commits %s exactly once", async action => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000, persistDeliveryInputSnapshots: true });
    try {
      const { scope } = h;
      const { threadId, pause, thread, queue, write, interrupt, resume, submits, stop } = await running(h);
      await queue("Fix sidebar");
      await queue("Keep colors");
      await interrupt();
      const summary = { id: stop.operationId, canResume: true };
      expect(pause.summary(scope, threadId)).toEqual(summary);
      expect((await h.threads.snapshot(scope, threadId)).thread.queuePause).toEqual(summary);
      const summaries = new DatabaseApplicationThreadSummaryReader({
        inventory: h.inventoryRepository, queue: h.queueRepository, completion: h.completion,
      });
      expect(summaries.list(scope, thread().thread.environmentId).find(row => row.id === threadId)?.queuePause).toEqual(summary);
      await h.queueDispatcher.dispatchAdmitted(scope, threadId);
      expect(submits).toHaveBeenCalledTimes(1);
      const draft = write(action === "append" ? "Check mobile" : "  ");
      const request = resume(action);
      expect(threadApplicationOperationSchema.parse(request)).toEqual(request);
      const [sent, repeated] = await Promise.all([
        h.mutations.mutate(scope, threadId, request),
        h.mutations.mutate(scope, threadId, request),
      ]);
      expect(repeated).toEqual(sent);
      expect(threadApplicationMutationResultSchema.parse(sent).status)
        .toBe(action === "append" ? "delivery_queued" : "queue_resumed");
      expect(thread().draft.text).toBe(action === "append" ? "" : draft.text);
      expect(thread().draft.revision).toBe(draft.revision + Number(action === "append"));
      await vi.waitFor(() => expect(submits).toHaveBeenCalledTimes(2));
      const body = submits.mock.calls[1]![2];
      expect(body).toBe(action === "append" ? "Fix sidebar\n\nKeep colors\n\nCheck mobile" : "Fix sidebar\n\nKeep colors");
      expect(pause.isHeld(scope, threadId)).toBe(false);
      write("Do not overwrite");
      await expect(h.mutations.mutate(scope, threadId, stop)).resolves.toMatchObject({ status: "accepted" });
      await expect(h.mutations.mutate(scope, threadId, request)).resolves.toEqual(sent);
      expect(thread().draft.text).toBe("Do not overwrite");
      expect(pause.isHeld(scope, threadId)).toBe(false);
      expect(submits).toHaveBeenCalledTimes(2);
    } finally { await h.close(); }
  });

  it("preserves the draft and hold on stale, wrong-scope, conflicting and rolled-back sends", async () => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    try {
      const { threadId, pause, thread, queue, write, interrupt, resume, submits } = await running(h);
      const id = await queue("Pending");
      await interrupt();
      const { scope } = h;
      const stale = resume("resume");
      write("New draft");
      const append = resume("append");
      await expect(h.mutations.mutate(scope, threadId, stale)).rejects.toMatchObject({ code: "draft_revision_conflict" });
      await expect(h.mutations.mutate(scope, threadId, resume("resume"))).rejects.toMatchObject({ code: "draft_revision_conflict" });
      await expect(h.mutations.mutate(scope, threadId, { ...append, pauseId: randomUUID() })).rejects.toMatchObject({ code: "conflict" });
      await expect(h.mutations.mutate(scope, threadId, { ...append, expectedThreadRevision: 0 })).rejects.toMatchObject({ code: "conflict" });
      for (const foreign of [{ ...scope, tenantId: "other" }, { ...scope, principalId: "other" }]) {
        expect(pause.summary(foreign, threadId)).toBeUndefined();
        await expect(h.mutations.mutate(foreign, threadId, append)).rejects.toThrow();
      }
      h.database.exec(`CREATE TEMP TRIGGER reject_resume BEFORE INSERT ON mutation_receipts
        WHEN NEW.operation_kind = 'resume_queue' BEGIN SELECT RAISE(ABORT,'injected_failure'); END`);
      await expect(h.mutations.mutate(scope, threadId, append)).rejects.toThrow("injected_failure");
      expect(thread().draft.text).toBe("New draft");
      expect(pause.summary(scope, threadId)?.canResume).toBe(true);
      expect(h.queueRepository.listActive(scope, threadId).map(item => item.id)).toEqual([id]);
      await h.mutations.mutate(scope, threadId, {
        kind: "cancel_queued_input", queuedInputId: id, expectedThreadRevision: append.expectedThreadRevision,
        mutationId: randomUUID(),
      });
      expect(pause.isHeld(scope, threadId)).toBe(false);
      expect(submits).toHaveBeenCalledTimes(1);
    } finally { await h.close(); }
  });

  it("replays an older Send without releasing a later Stop or touching new edits", async () => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    try {
      const { scope } = h;
      const { threadId, pause, thread, queue, write, interrupt, resume, submits, stop } = await running(h);
      await queue("First correction");
      await interrupt();
      write("Second correction");
      submits.mockImplementationOnce(() => undefined);
      const original = resume("append");
      const sent = await h.mutations.mutate(scope, threadId, original);
      await vi.waitFor(() => expect(h.actors.observeInputRuntime(scope, threadId)?.runState).toBe("running"));
      const waiting = await queue("Next turn");
      const nextStop = { ...stop, operationId: randomUUID() };
      await h.mutations.mutate(scope, threadId, nextStop);
      await vi.waitFor(() => expect(pause.summary(scope, threadId)?.canResume).toBe(true));
      write("Still editing");
      await expect(h.mutations.mutate(scope, threadId, original)).resolves.toEqual(sent);
      await expect(h.mutations.mutate(scope, threadId, {
        ...original, pauseId: nextStop.operationId,
      })).rejects.toMatchObject({ code: "conflict" });
      expect(pause.summary(scope, threadId)).toEqual({ id: nextStop.operationId, canResume: true });
      expect(thread().draft.text).toBe("Still editing");
      expect(h.queueRepository.listActive(scope, threadId).map(item => item.id)).toEqual([waiting]);
      expect(submits).toHaveBeenCalledTimes(2);
    } finally { await h.close(); }
  });

  it("rejects appending to a full queue but permits an empty Send", async () => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    try {
      const { scope, queueRepository } = h;
      const { threadId, pause, thread, write, interrupt, resume, submits } = await running(h);
      h.database.transaction(() => {
        for (let i = 0; i < MAXIMUM_ACTIVE_QUEUED_INPUTS; i++) {
          queueRepository.enqueue(scope, threadId, {
            mutationId: randomUUID(), text: `Pending ${i}`, contextExcerpts: [], attachmentIds: [], taskReferences: [],
            now: Date.now(), source: {
              kind: "direct_input", resolvedDeliveryMode: "queue",
              expectedThreadRevision: queueRepository.getThreadRevision(scope, threadId),
            },
          });
        }
      })();
      await interrupt();
      write("More work");
      await expect(h.mutations.mutate(scope, threadId, resume("append"))).rejects.toThrow("active-item limit");
      expect(thread().draft.text).toBe("More work");
      expect(pause.summary(scope, threadId)?.canResume).toBe(true);
      write("");
      submits.mockImplementationOnce(() => undefined);
      await expect(h.mutations.mutate(scope, threadId, resume("resume"))).resolves.toMatchObject({ status: "queue_resumed" });
      await vi.waitFor(() => expect(submits).toHaveBeenCalledTimes(2));
      expect(submits.mock.calls[1]![2]).toBe("Pending 0");
      expect(pause.isHeld(scope, threadId)).toBe(false);
    } finally { await h.close(); }
  });

  it("requires the newest Stop even with a fresh revision and restores its identity after rejection", async () => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    try {
      const { scope } = h;
      const older = "10000000-0000-4000-8000-000000000001";
      const unresolved = "20000000-0000-4000-8000-000000000003";
      const newer = "f0000000-0000-4000-8000-000000000002";
      const rejected = "00000000-0000-4000-8000-000000000003";
      const { threadId, queue, pause, interrupt, resume, submits, thread } = await running(h, older);
      await queue("Still waiting");
      await interrupt();
      const firstRevision = thread().thread.revision;
      const ops = new ConversationOperationRepository(h.database);
      const now = Date.now();
      const prepare = (id: string) => h.database.transaction(() => {
        ops.prepareInterrupt(scope, threadId, { operationId: id, now });
        pause.hold(scope, threadId, id);
        ops.markInterruptStarted(scope, id);
      })();
      prepare(unresolved);
      prepare(newer);
      expect(pause.summary(scope, threadId)).toEqual({ id: newer, canResume: false });
      ops.acceptInterrupt(scope, newer);
      expect(pause.onSettled(scope, threadId)).toBe(true);
      expect(pause.summary(scope, threadId)).toEqual({ id: newer, canResume: false });
      ops.rejectInterruptProvenNotApplied(scope, unresolved);
      expect(pause.summary(scope, threadId)).toEqual({ id: newer, canResume: true });
      const stale = resume("resume");
      expect(stale.expectedThreadRevision).toBeGreaterThan(firstRevision);
      expect(stale.pauseId).toBe(older);
      await expect(h.mutations.mutate(scope, threadId, stale)).rejects.toMatchObject({ code: "conflict" });
      prepare(rejected);
      expect(pause.summary(scope, threadId)).toEqual({ id: rejected, canResume: false });
      ops.rejectInterruptProvenNotApplied(scope, rejected);
      expect((await h.threads.snapshot(scope, threadId)).thread.queuePause).toEqual({ id: newer, canResume: true });
      expect(submits).toHaveBeenCalledTimes(1);
      await expect(h.mutations.mutate(scope, threadId, { ...stale, pauseId: newer }))
        .resolves.toMatchObject({ status: "queue_resumed" });
    } finally { await h.close(); }
  });

  it("drops an empty hold, releases proven rejections and retains an unknown Stop until Send", async () => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    try {
      const { threadId, pause, queue, interrupt } = await running(h);
      const { scope } = h;
      const ops = new ConversationOperationRepository(h.database);
      const prepare = (id: string) => h.database.transaction(() => {
        ops.prepareInterrupt(scope, threadId, { operationId: id, now: 500 });
        pause.hold(scope, threadId, id);
      })();
      prepare("prepared");
      expect(pause.isHeld(scope, threadId)).toBe(true);
      expect(pause.summary(scope, threadId)).toBeUndefined();
      expect(pause.recover(scope)).toEqual([threadId]);
      expect(pause.isHeld(scope, threadId)).toBe(false);
      prepare("rejected");
      ops.rejectInterruptProvenNotApplied(scope, "rejected");
      expect(pause.isHeld(scope, threadId)).toBe(false);
      // Even an empty queue must not start an arrival during the gap
      // between native acknowledgement and actual settlement.
      prepare("waiting_for_idle");
      ops.markInterruptStarted(scope, "waiting_for_idle");
      ops.acceptInterrupt(scope, "waiting_for_idle");
      expect(pause.isHeld(scope, threadId)).toBe(true);
      expect(pause.summary(scope, threadId)).toBeUndefined();
      await queue("Keep me");
      expect(pause.summary(scope, threadId)).toEqual({ id: "waiting_for_idle", canResume: false });
      prepare("uncertain");
      prepare("second stop");
      ops.markInterruptStarted(scope, "uncertain");
      ops.rejectInterruptProvenNotApplied(scope, "second stop");
      expect(pause.isHeld(scope, threadId)).toBe(true);
      expect(pause.onSettled(scope, threadId)).toBe(true);
      expect(pause.summary(scope, threadId)?.canResume).toBe(false);
      expect(pause.onSettled(scope, threadId)).toBe(false);
      ops.expireInterrupts(scope, 31_000);
      expect(pause.summary(scope, threadId)).toEqual({ id: "uncertain", canResume: false });
      await interrupt();
      expect(pause.summary(scope, threadId)?.canResume).toBe(true);
      expect(pause.recover(scope)).toEqual([]);
      expect(pause.isHeld(scope, threadId)).toBe(true);
    } finally { await h.close(); }
  });

  it("returns the current pause on Dismiss and Delete and clears it when the final input is restored", async () => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    try {
      const { scope, queueRepository } = h;
      const { threadId, queue, interrupt, stop, revisions, pause } = await running(h);
      const failed = await queue("Failed input");
      expect(queueRepository.claimHead(scope, threadId, "test-retry", Date.now())?.id).toBe(failed);
      queueRepository.handleCleanFailure(scope, threadId, failed, {
        expectedState: "dispatching", retryable: false, diagnostic: "Rejected",
        retryPolicy: DEFAULT_QUEUE_RETRY_POLICY, now: Date.now(),
      });
      const remove = await queue("Remove this");
      const restore = await queue("Edit this");
      await interrupt();
      expect(pause.summary(scope, threadId)).toEqual({ id: stop.operationId, canResume: false });
      const attention = new ThreadAttentionService({
        inventory: h.inventoryRepository, queue: h.queueDispatcher, completions: h.completion,
        acknowledgeAutomationRun: () => undefined, publish: () => undefined,
      });
      const dismissed = dismissQueueFailureResultSchema.parse(await attention.dismiss(scope, threadId, {
        kind: "queue_failure", queuedInputId: failed, mutationId: randomUUID(),
      }));
      const ready = { id: stop.operationId, canResume: true };
      expect(dismissed).toMatchObject({ queuePause: ready, queue: [{ id: remove }, { id: restore }] });
      const deleted = threadApplicationMutationResultSchema.parse(await h.mutations.mutate(scope, threadId, {
        kind: "cancel_queued_input", mutationId: randomUUID(), queuedInputId: remove,
        expectedThreadRevision: dismissed.threadRevision,
      }));
      expect(deleted).toMatchObject({ status: "queue_cancelled", queuePause: ready, queue: [{ id: restore }] });
      const restored = threadApplicationMutationResultSchema.parse(await h.mutations.mutate(scope, threadId, {
        kind: "restore_queued_input", mutationId: randomUUID(), queuedInputId: restore, ...revisions(),
      }));
      expect(restored).toMatchObject({ status: "queue_restored", queue: [], draft: { text: "Edit this" } });
      expect(restored.status === "queue_restored" && restored.queuePause).toBeUndefined();
    } finally { await h.close(); }
  });

  it.each(["alone", "resume", "delete"])("ignores an unconfirmed Steer note when pausing and flushing (%s)", async action => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000, persistDeliveryInputSnapshots: true });
    try {
      const { scope, queueRepository } = h;
      const { threadId, queue, interrupt, pause, unconfirmed, revisions, stop, resume, submits } = await running(h);
      if (action === "resume") await queue("First pending");
      const note = unconfirmed(["Unconfirmed"]);
      const pending = action === "alone" ? undefined : await queue("Last pending");
      await interrupt();
      if (pending) {
        expect(pause.summary(scope, threadId)).toEqual({ id: stop.operationId, canResume: true });
        if (action === "resume") {
          await h.mutations.mutate(scope, threadId, resume("resume"));
          await vi.waitFor(() => expect(submits).toHaveBeenCalledTimes(2));
          expect(submits.mock.calls[1]![2]).toBe("First pending\n\nLast pending");
        } else {
          await h.mutations.mutate(scope, threadId, {
            kind: "cancel_queued_input", mutationId: randomUUID(), queuedInputId: pending,
            expectedThreadRevision: revisions().expectedThreadRevision,
          });
        }
      }
      expect(pause.isHeld(scope, threadId)).toBe(false);
      expect(queueRepository.get(scope, threadId, note.id)).toMatchObject({
        state: "failed", nonBlockingFailure: 1, failureAcknowledgedAt: null,
      });
    } finally { await h.close(); }
  });

  it.each(["restore", "delete"])("allows %s of an unconfirmed human group without releasing other work", async action => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    try {
      const { scope } = h;
      const { threadId, queue, interrupt, pause, unconfirmed, revisions, stop, thread } = await running(h);
      const note = unconfirmed(["First", "Second"]);
      expect(note.batchMembers).toHaveLength(2);
      const pending = await queue("Pending");
      await interrupt();
      const mutationId = randomUUID();
      await h.mutations.mutate(scope, threadId, action === "restore" ? {
        kind: "restore_queued_input", mutationId, queuedInputId: note.id, ...revisions(),
      } : {
        kind: "cancel_queued_input", mutationId, queuedInputId: note.id, expectedThreadRevision: revisions().expectedThreadRevision,
      });
      expect(thread().draft.text).toBe(action === "restore" ? "First\n\nSecond" : "");
      expect(pause.summary(scope, threadId)).toEqual({ id: stop.operationId, canResume: true });
      expect(h.queueRepository.listActive(scope, threadId).map(row => row.id)).toEqual([pending]);
    } finally { await h.close(); }
  });

  it("returns to the ordinary composer when there is no waiting input", async () => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    try {
      const { pause, threadId, interrupt } = await running(h);
      await interrupt();
      expect(pause.isHeld(h.scope, threadId)).toBe(false);
      expect((await h.threads.snapshot(h.scope, threadId)).thread.queuePause).toBeUndefined();
    } finally { await h.close(); }
  });

  it("clears holds on force reset even after Stop acknowledgement and before settlement", async () => {
    const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
    try {
      const { scope } = h;
      const { pause, threadId, queue, stop } = await running(h);
      await queue("Work to abandon");
      const ops = new ConversationOperationRepository(h.database);
      h.database.transaction(() => {
        ops.prepareInterrupt(scope, threadId, { operationId: stop.operationId, now: Date.now() });
        pause.hold(scope, threadId, stop.operationId);
        ops.markInterruptStarted(scope, stop.operationId);
        ops.acceptInterrupt(scope, stop.operationId);
      })();
      expect(pause.summary(scope, threadId)).toEqual({ id: stop.operationId, canResume: false });
      const resets = new ThreadForceResetRepository(h.database);
      resets.forceReset(scope, threadId, {
        expectedBlockerFingerprint: resets.impact(scope, threadId).blockerFingerprint,
        mutationId: randomUUID(), now: Date.now(),
      });
      expect(pause.isHeld(scope, threadId)).toBe(false);
      expect(pause.onSettled(scope, threadId)).toBe(false);
    } finally { await h.close(); }
  });
});
