import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { applyDatabaseMigrations, backendNormalizedMigrations } from "../../src/server/db/migrate.js";
import { QueuedInputRepository } from "../../src/server/db/repositories/queued-input-repository.js";
import { ConversationOperationRepository } from "../../src/server/db/repositories/conversation-operation-repository.js";
import {
  completionCallbackText,
  ThreadCompletionCallbackRepository,
} from "../../src/server/db/repositories/thread-completion-callback-repository.js";
import { applicationSummaryFixture } from "../support/application-summary-fixture.js";

const target = { kind: "turn", turnId: "active-turn" } as const;
const noRetries = { maximumRetries: 0, baseDelayMilliseconds: 1, maximumDelayMilliseconds: 1 };

function fixture(schemaVersion?: number) {
  const { database, scope, inventory, ids, bindings, completion, queue } = applicationSummaryFixture(2, schemaVersion);
  const [caller, agent] = ids as [string, string];
  for (const id of ids) bindings.bindDiscoveredConversation(scope, id, { backendConversationId: randomUUID(), now: 310 });
  const revision = () => inventory.getThread(scope, caller).thread.revision;
  const callbacks = new ThreadCompletionCallbackRepository(database);
  const operationId = randomUUID(), completionIdentity = randomUUID();
  const { callback } = callbacks.register(scope, {
    callerThreadId: caller, targetThreadId: agent, targetOperationId: operationId, registeredAt: 320,
  });
  const sourceThreadLabel = { text: "Review agent" }, result = { text: "Tested the changes" };
  completion.recordAccepted(scope, agent, { operationId, acceptedAt: 330, backendCorrelation: operationId });
  completion.observeBackendCompletion(scope, agent, {
    backendCorrelation: operationId, applicationTurnId: "turn", completionIdentity, outcome: "completed",
    result, classifiedResult: null, observedAt: 340,
  });
  const text = completionCallbackText(agent, sourceThreadLabel, "completed", result);
  const report = (mode: "queue" | "steer" = "queue") => queue.enqueue(scope, caller, {
    mutationId: randomUUID(), contextExcerpts: [], attachmentIds: [], taskReferences: [], text, now: 350,
    source: {
      kind: "completion_callback", outcome: "completed", callbackId: callback.id, completionIdentity, expectedThreadRevision: revision(),
      sourceThreadLabel, requestedDeliveryMode: mode, resolvedDeliveryMode: mode,
      ...(mode === "steer" ? { requestedSteerTarget: target, resolvedSteerTarget: target } : {}),
    },
  }).item;
  const human = () => queue.enqueue(scope, caller, {
    mutationId: randomUUID(), contextExcerpts: [], attachmentIds: [], taskReferences: [], text: "Follow up", now: 360,
    source: { kind: "direct_input", expectedThreadRevision: revision(), resolvedDeliveryMode: "queue" },
  }).item;
  const request = () => ({ agentResultsOnly: true, expectedThreadRevision: revision(), mutationId: randomUUID(), now: 500 } as const);
  return { database, scope, caller, agent, queue, inventory, revision, callbacks, callbackId: callback.id, completionIdentity,
    sourceThreadLabel, text, report, human, request };
}

describe("explicit Retry of an agent result", () => {
  it("keeps attribution and one callback through two fresh attempts and idempotent replay", () => {
    const { database, scope, caller, queue, callbacks, callbackId, completionIdentity, report, request } = fixture();
    try {
      const original = report("steer");
      expect(queue.failPendingRequestedSteer(scope, caller, original.id, { now: 400, diagnostic: "Refused" }))
        .toMatchObject({ failureReason: "not_sent", nonBlockingFailure: 1 });
      const first = request();
      const retry = queue.retryFailed(scope, caller, original.id, first).item;
      expect(retry).toMatchObject({
        retryOfId: original.id, retryOriginId: callbackId, completionCallbackId: null, inputOrigin: original.inputOrigin,
        mutationId: first.mutationId, state: "pending", text: original.text, isUserInput: 0,
        resolvedDeliveryMode: "queue", resolvedSteerTarget: null, nonBlockingFailure: 0,
      });
      expect(queue.claimHead(scope, caller, "anchor", 510)?.id).toBe(retry.id);
      expect(queue.handleCleanFailure(scope, caller, retry.id, {
        expectedState: "dispatching", retryable: true, retryPolicy: noRetries, now: 520, diagnostic: "Exhausted",
      })).toMatchObject({ failureReason: "not_sent", nonBlockingFailure: 1 });
      const second = queue.retryFailed(scope, caller, retry.id, { ...request(), now: 530 }).item;
      const reopened = new QueuedInputRepository(database);
      expect(reopened.get(scope, caller, second.id)).toMatchObject({
        retryOfId: retry.id, retryOriginId: callbackId, completionCallbackId: null, inputOrigin: original.inputOrigin,
      });
      expect(reopened.retryFailed(scope, caller, original.id, first)).toMatchObject({ replayed: true, item: { id: retry.id } });
      expect(callbacks.reuseTurnDelivery(scope, caller, callbackId, completionIdentity, 540)).toBe(original.id);
      expect(reopened.list(scope, caller)).toHaveLength(3);
      expect(() => reopened.restoreIdempotently(scope, caller, second.id, { ...request(), expectedDraftRevision: 0 }))
        .toThrow(/browser-origin user/);
    } finally { database.close(); }
  });

  it.each(["failure", "withdrawn", "reconciled"] as const)("preserves the Queue barrier for Stop, admits Retry at the tail (%s)", kind => {
    const { database, scope, caller, queue, report, human, request } = fixture();
    try {
      const original = report(), next = human();
      queue.claimHead(scope, caller, "anchor", 400);
      if (kind === "reconciled") queue.markUncertain(scope, caller, original.id, { now: 410, diagnostic: "Unknown" });
      const failed = queue.handleCleanFailure(scope, caller, original.id, {
        expectedState: kind === "reconciled" ? "uncertain" : "dispatching", retryable: false, retryPolicy: noRetries,
        ...(kind === "withdrawn" ? { withdrawn: true } : {}), failureReason: "not_sent", now: 420, diagnostic: "Not sent",
      });
      expect(failed).toMatchObject({ failureReason: "not_sent", dispatchStartedAt: null, nonBlockingFailure: kind === "failure" ? 1 : 0 });
      expect(queue.findDispatchHead(scope, caller)?.id).toBe(kind === "failure" ? next.id : original.id);
      expect(queue.hasSteerBlockingInput(scope, caller)).toBe(kind !== "failure");
      const retry = queue.retryFailed(scope, caller, original.id, request()).item;
      expect(retry.sequence).toBeGreaterThan(next.sequence);
      expect(queue.claimHead(scope, caller, "anchor", 510)?.id).toBe(next.id);
    } finally { database.close(); }
  });

  it("blocks later work on a withdrawn Steer until explicit Retry, including after reopening the repository", () => {
    const { database, scope, caller, queue, report, human, request, revision } = fixture();
    try {
      const original = report("steer"), next = human();
      queue.reserveHeadForSteer(scope, caller, original.id, {
        steerOperationId: original.mutationId, expectedThreadRevision: revision(), now: 400, target,
      });
      expect(queue.failSteerNotSent(scope, caller, original.id, {
        expectedState: "dispatching", steerOperationId: original.mutationId, diagnostic: "Withdrawn", now: 410,
      })).toMatchObject({ failureReason: "not_sent", nonBlockingFailure: 0 });
      const reopened = new QueuedInputRepository(database);
      expect(reopened.claimHead(scope, caller, "anchor", 420)).toBeUndefined();
      expect(reopened.retryFailed(scope, caller, original.id, request()).item).toMatchObject({
        resolvedDeliveryMode: "queue", inputOrigin: original.inputOrigin, retryOfId: original.id,
      });
      expect(reopened.claimHead(scope, caller, "anchor", 510)?.id).toBe(next.id);
    } finally { database.close(); }
  });

  it("allows later work when reconciliation proves a report can be retried but its budget is spent", () => {
    const { database, scope, caller, queue, report, human } = fixture();
    try {
      const original = report(), next = human();
      queue.claimHead(scope, caller, "anchor", 400);
      queue.markUncertain(scope, caller, original.id, { now: 410, diagnostic: "Checking delivery" });
      expect(queue.handleCleanFailure(scope, caller, original.id, {
        expectedState: "uncertain", retryable: true, retryPolicy: noRetries, now: 420, diagnostic: "Proven unsent",
      })).toMatchObject({ state: "failed", failureReason: "not_sent", nonBlockingFailure: 1 });
      expect(queue.claimHead(scope, caller, "anchor", 430)?.id).toBe(next.id);
    } finally { database.close(); }
  });

  it("refuses stale, wrong-scope and concurrent retries and rolls back the acknowledgment if insertion fails", () => {
    const { database, scope, caller, agent, queue, report, human, request } = fixture();
    try {
      const original = report("steer"), stale = request();
      queue.failPendingRequestedSteer(scope, caller, original.id, { now: 400, diagnostic: "Refused" });
      expect(() => queue.retryFailed(scope, caller, original.id, stale)).toThrow(/thread changed/);
      expect(() => queue.retryFailed(scope, caller, original.id, { now: 500, mutationId: randomUUID() })).toThrow(/Retry requires/);
      for (const wrong of [{ ...scope, tenantId: "other" }, { ...scope, principalId: "other" }]) {
        expect(() => queue.retryFailed(wrong, caller, original.id, request())).toThrow(/not found/);
      }
      expect(() => queue.retryFailed(scope, agent, original.id, request())).toThrow(/not found/);
      const next = human(), retry = request();
      expect(() => queue.retryFailed(scope, caller, original.id, { ...retry, id: next.id })).toThrow(/unique/i);
      expect(queue.get(scope, caller, original.id).failureAcknowledgedAt).toBeNull();
      queue.retryFailed(scope, caller, original.id, retry);
      expect(() => queue.retryFailed(scope, caller, original.id, request())).toThrow(/unacknowledged/);
      expect(() => queue.retryFailed(scope, caller, original.id, { ...request(), mutationId: retry.mutationId })).toThrow(/reused/);
      expect(queue.list(scope, caller)).toHaveLength(3);
    } finally { database.close(); }
  });

  it("rechecks uncertainty before acknowledging a failed report or waking a parked thread", () => {
    const { database, scope, caller, queue, inventory, report, request } = fixture();
    try {
      const original = report("steer");
      queue.failPendingRequestedSteer(scope, caller, original.id, { now: 400, diagnostic: "Refused" });
      const parked = inventory.parkThread(scope, caller, {
        mutationId: randomUUID(), expectedRevision: inventory.getInventory(scope, caller).inventoryRevision, now: 410,
      }).state;
      const retry = request();
      const operations = new ConversationOperationRepository(database);
      const operationId = randomUUID();
      operations.prepareInterrupt(scope, caller, { operationId, now: 420 });
      operations.markInterruptStarted(scope, operationId);
      expect(() => queue.retryFailed(scope, caller, original.id, retry))
        .toThrow(expect.objectContaining({ code: "operation_outcome_uncertain" }));
      expect(queue.get(scope, caller, original.id).failureAcknowledgedAt).toBeNull();
      expect(queue.findByMutationId(scope, caller, retry.mutationId)).toBeUndefined();
      expect(inventory.getInventory(scope, caller)).toEqual(parked);
      operations.rejectInterruptProvenNotApplied(scope, operationId);
      expect(queue.retryFailed(scope, caller, original.id, retry)).toMatchObject({ replayed: false });
      expect(inventory.getInventory(scope, caller).inventoryState).toBe("active");
    } finally { database.close(); }
  });

  it.each(["snoozed", "unavailable"] as const)("refuses a fresh Retry while %s but replays the existing receipt", state => {
    const { database, scope, caller, queue, inventory, report, request } = fixture();
    try {
      const original = report("steer");
      queue.failPendingRequestedSteer(scope, caller, original.id, { now: 400, diagnostic: "Refused" });
      const first = request(), retry = queue.retryFailed(scope, caller, original.id, first).item;
      queue.claimHead(scope, caller, "anchor", 510);
      queue.handleCleanFailure(scope, caller, retry.id, {
        expectedState: "dispatching", retryable: false, retryPolicy: noRetries, now: 520, diagnostic: "Refused",
      });
      if (state === "snoozed") {
        inventory.transitionInventory(scope, caller, {
          change: { action: "snooze", snoozedUntil: 1_000 }, now: 530, mutationId: randomUUID(),
          expectedRevision: inventory.getInventory(scope, caller).inventoryRevision,
        });
      } else {
        database.prepare("UPDATE application_threads SET availability = 'missing' WHERE id = ?").run(caller);
      }
      expect(() => queue.retryFailed(scope, caller, retry.id, { ...request(), now: 540 })).toThrow(/current thread state/);
      expect(queue.get(scope, caller, retry.id).failureAcknowledgedAt).toBeNull();
      expect(queue.retryFailed(scope, caller, original.id, first)).toMatchObject({ replayed: true, item: { id: retry.id } });
      expect(queue.list(scope, caller)).toHaveLength(2);
    } finally { database.close(); }
  });

  it("denies Retry for uncertain or unknown delivery, and for a human failure", () => {
    const { database, scope, caller, queue, report, human, request } = fixture();
    try {
      const original = report(), next = human();
      queue.claimHead(scope, caller, "anchor", 400);
      queue.markUncertain(scope, caller, original.id, { now: 410, diagnostic: "Unknown" });
      expect(() => queue.retryFailed(scope, caller, original.id, request())).toThrow(/unacknowledged/);
      expect(queue.failSubmitUnknown(scope, caller, original.id, { now: 420, diagnostic: "Unknown" }))
        .toMatchObject({ failureReason: null, nonBlockingFailure: 0 });
      expect(() => queue.retryFailed(scope, caller, original.id, request())).toThrow(/proof/);
      expect(queue.claimHead(scope, caller, "anchor", 430)).toBeUndefined();
      queue.acknowledgeFailure(scope, caller, original.id, 440);
      queue.claimHead(scope, caller, "anchor", 450);
      queue.handleCleanFailure(scope, caller, next.id, {
        expectedState: "dispatching", retryable: false, retryPolicy: noRetries, failureReason: "not_sent",
        now: 460, diagnostic: "Not sent",
      });
      expect(() => queue.retryFailed(scope, caller, next.id, request())).toThrow(/Retry requires/);
      expect(queue.get(scope, caller, next.id).nonBlockingFailure).toBe(0);
    } finally { database.close(); }
  });

  it("rejects forged callback IDs, content and parent links in SQLite", () => {
    const { database, scope, caller, queue, report, human, callbackId, request } = fixture();
    try {
      const original = report("steer");
      queue.failPendingRequestedSteer(scope, caller, original.id, { now: 400, diagnostic: "Refused" });
      const insert = database.prepare(`INSERT INTO queued_inputs(
        tenant_id, owner_principal_id, application_thread_id, id, mutation_id, sequence, state, created_at,
        retry_of_id, retry_origin_id, retry_thread_revision, text)
        VALUES (?, ?, ?, 'forged', 'forged', 10, 'pending', 500, ?, ?, 1, ?)`);
      const forge = (parent: string, id: string | null, text = original.text) =>
        insert.run(scope.tenantId, scope.principalId, caller, parent, id, text);
      expect(() => forge(original.id, randomUUID())).toThrow(/provenance/);
      expect(() => forge(original.id, null)).toThrow(/provenance/);
      expect(() => forge(original.id, callbackId, "Changed")).toThrow(/provenance/);
      expect(() => forge(human().id, callbackId)).toThrow(/provenance/);
      database.transaction(() => {
        forge(original.id, callbackId);
        queue.acknowledgeFailure(scope, caller, original.id, 410);
      })();
      expect(() => forge(original.id, callbackId)).toThrow(/provenance/);
      expect(() => database.prepare("UPDATE queued_inputs SET retry_origin_id = ? WHERE id = 'forged'").run(randomUUID()))
        .toThrow(/immutable/);
      expect(() => database.prepare("UPDATE queued_inputs SET text = 'Changed' WHERE id = 'forged'").run()).toThrow(/immutable/);
      expect(() => queue.retryFailed(scope, caller, original.id, request())).toThrow(/unacknowledged/);
    } finally { database.close(); }
  });

  it("migrates a legacy not-sent report conservatively without dropping its obligation or blocking explicit Retry", () => {
    const { database, scope, caller, queue, callbacks, callbackId, completionIdentity, sourceThreadLabel, text, request } = fixture(209);
    try {
      database.prepare(`INSERT INTO queued_inputs(tenant_id, owner_principal_id, application_thread_id, id, mutation_id,
        sequence, state, created_at, completion_callback_id, text, resolved_at, diagnostic, failure_reason)
        VALUES (?, ?, ?, 'legacy', 'legacy', 1, 'failed', 350, ?, ?, 400, 'Not sent', 'not_sent')`)
        .run(scope.tenantId, scope.principalId, caller, callbackId, text);
      callbacks.markMaterialized(scope, callbackId, { queuedInputId: "legacy", completionIdentity, sourceThreadLabel, materializedAt: 350 });
      applyDatabaseMigrations(database, backendNormalizedMigrations);
      expect(queue.findDispatchHead(scope, caller)).toMatchObject({ id: "legacy", nonBlockingFailure: 0 });
      expect(() => database.prepare("UPDATE queued_inputs SET non_blocking_failure = 1 WHERE id = 'legacy'").run())
        .toThrow(/immutable/);
      expect(queue.retryFailed(scope, caller, "legacy", request()).item.inputOrigin).toMatchObject({ kind: "agent_result", callbackId });
      expect(database.pragma("foreign_key_check")).toEqual([]);
    } finally { database.close(); }
  });

  it("preserves released v210 report retries, backoff and both linked Steer identities when enabling batches", () => {
    const { database, scope, caller, queue, callbacks, callbackId, completionIdentity, sourceThreadLabel, text } = fixture(210);
    try {
      const owner = [scope.tenantId, scope.principalId, caller];
      const retryId = randomUUID(), originalId = randomUUID(), resendId = randomUUID();
      database.prepare(`INSERT INTO queued_inputs(
        tenant_id, owner_principal_id, application_thread_id, id, mutation_id, sequence, state, created_at,
        completion_callback_id, text, resolved_at, diagnostic, failure_reason, non_blocking_failure, failure_acknowledged_at)
        VALUES (?, ?, ?, 'report-row', 'report-op', 1, 'failed', 350, ?, ?, 400, 'Refused', 'not_sent', 1, 410)`)
        .run(...owner, callbackId, text);
      callbacks.markMaterialized(scope, callbackId, {
        queuedInputId: "report-row", completionIdentity, sourceThreadLabel, materializedAt: 350,
      });
      database.prepare(`INSERT INTO queued_inputs(
        tenant_id, owner_principal_id, application_thread_id, id, mutation_id, sequence, state, created_at,
        retry_of_id, retry_origin_id, retry_thread_revision, text)
        VALUES (?, ?, ?, 'retry-row', ?, 2, 'pending', 410, 'report-row', ?, 17, ?)`)
        .run(...owner, retryId, callbackId, text);
      database.prepare(`INSERT INTO queued_inputs(
        tenant_id, owner_principal_id, application_thread_id, id, mutation_id, sequence, state, created_at, text,
        resolved_delivery_mode, resolved_steer_target_json, steer_acquisition_retry_count, steer_retry_started_at,
        next_attempt_at, retry_count)
        VALUES (?, ?, ?, 'backoff', 'backoff-op', 3, 'retry_wait', 420, 'later', 'steer', ?, 3, 430, 600, 2)`)
        .run(...owner, JSON.stringify(target));
      database.prepare(`INSERT INTO queued_inputs(
        tenant_id, owner_principal_id, application_thread_id, id, mutation_id, sequence, state, created_at, text,
        resolved_delivery_mode, resolved_steer_target_json, delivery_mode, dispatch_started_at, retry_anchor,
        reconciliation_token, steer_original_operation_id, steer_unknown_at, steer_queue_allowed, steer_resend_allowed, steer_resend_id)
        VALUES (?, ?, ?, 'uncertain', ?, 4, 'uncertain', 440, 'correction', 'steer', ?, 'steer', 450, 'anchor',
          ?, ?, 460, 0, 0, ?)`)
        .run(...owner, originalId, JSON.stringify(target), originalId, originalId, resendId);
      const rows = () => database.prepare("SELECT * FROM queued_inputs ORDER BY sequence").all();
      const before = rows();
      const retainedObjects = () => database.prepare(`SELECT name FROM sqlite_schema
        WHERE type IN ('trigger', 'index') AND tbl_name = 'queued_inputs' AND name NOT LIKE 'sqlite_%'`).all();
      const objects = retainedObjects();
      applyDatabaseMigrations(database, backendNormalizedMigrations);
      expect(rows()).toMatchObject(before);
      expect(retainedObjects()).toEqual(expect.arrayContaining(objects));
      expect(database.prepare("SELECT batch_origin_id, admission_source FROM queued_inputs WHERE id = 'retry-row'").get())
        .toEqual({ batch_origin_id: null, admission_source: null });
      expect(queue.retryFailed(scope, caller, "report-row", {
        agentResultsOnly: true, expectedThreadRevision: 17, mutationId: retryId, now: 510,
      })).toMatchObject({ replayed: true, item: {
        id: "retry-row", retryOriginId: callbackId,
        inputOrigin: { kind: "agent_result", callbackId, sourceThreadLabel },
      } });
      expect(queue.originalSteerId(scope, caller, resendId)).toBe(originalId);
      expect(() => database.prepare("UPDATE queued_inputs SET steer_resend_id = ? WHERE id = 'uncertain'").run(randomUUID()))
        .toThrow("Invalid linked Steer attempt");
      expect(database.pragma("foreign_key_check")).toEqual([]);
    } finally { database.close(); }
  });
});
