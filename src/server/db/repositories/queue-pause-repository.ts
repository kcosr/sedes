import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import {
  threadApplicationMutationResultSchema,
  type ThreadApplicationMutationResult,
  type ThreadApplicationOperation,
} from "../../../shared/protocol/api.js";
import type { QueuePause } from "../../../shared/protocol/conversation.js";
import { DomainError } from "../../domain/errors.js";
import type { RequestScope } from "../../identity/identity-provider.js";
import { prepareCached } from "../prepared-statements.js";

type ResumeRequest = Extract<ThreadApplicationOperation, { kind: "resume_queue" }>;
type ResumeResult = Extract<ThreadApplicationMutationResult, { status: "queue_resumed" | "delivery_queued" }>;

function fingerprint(threadId: string, operation: ResumeRequest): string {
  return createHash("sha256").update(JSON.stringify([
    operation.kind, threadId, operation.pauseId, operation.action,
    operation.expectedThreadRevision, operation.expectedDraftRevision,
  ])).digest("hex");
}

/**
 * Correlated against the scoped application_threads AS thread row. Consult
 * the bounded queue only for held threads. A failed ordinary or withdrawn
 * automated input blocks its position and later work. A failed correction
 * and an unresolved write block the whole queue. The latest outstanding
 * Stop names the pause. All overlapping Stops must settle before Send.
 */
export const queuePauseSql = `(
  SELECT (
    SELECT json_array(hold.id, hold.settled AND
      max(q.state IN ('dispatching', 'uncertain') OR
        (q.state = 'failed' AND q.resolved_delivery_mode = 'steer'
          AND (q.is_user_input = 1 OR q.failure_reason IS NOT 'not_sent'))) = 0
      AND min(q.sequence) = min(CASE WHEN q.state IN ('pending', 'retry_wait') THEN q.sequence END))
    FROM queued_inputs AS q INDEXED BY queued_inputs_application_summary
    WHERE q.tenant_id = thread.tenant_id AND q.owner_principal_id = thread.owner_principal_id
      AND q.application_thread_id = thread.id
      AND q.non_blocking_failure = 0
      AND (q.state IN ('pending', 'retry_wait', 'dispatching', 'uncertain')
        OR (q.state = 'failed' AND q.failure_acknowledged_at IS NULL))
    HAVING count(*) > 0
  )
  FROM (
    SELECT p.stop_id AS id, min(p.settled) OVER () AS settled
    FROM thread_queue_pauses AS p
    WHERE p.tenant_id = thread.tenant_id AND p.owner_principal_id = thread.owner_principal_id
      AND p.application_thread_id = thread.id
    ORDER BY p.hold_sequence DESC LIMIT 1
  ) AS hold
)`;

export function queuePauseFromSql(value: string | null): QueuePause | undefined {
  if (value === null) return undefined;
  const [id, ready] = JSON.parse(value) as [string, number | null];
  return { id, canResume: ready === 1 };
}

const scopePredicate = "tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ?";

export class QueuePauseRepository {
  constructor(readonly database: Database.Database) {}

  /** Called in the same transaction as the new Stop receipt, never on replay. */
  hold(scope: RequestScope, threadId: string, stopId: string): void {
    if (!this.database.inTransaction) throw new Error("queue_pause_requires_stop_transaction");
    prepareCached(this.database, `INSERT INTO thread_queue_pauses
      (tenant_id, owner_principal_id, application_thread_id, stop_id)
      VALUES (?, ?, ?, ?)`).run(scope.tenantId, scope.principalId, threadId, stopId);
  }

  releaseTimerOnlyStop(scope: RequestScope, threadId: string, stopId: string): void {
    prepareCached(this.database, `DELETE FROM thread_queue_pauses WHERE ${scopePredicate} AND stop_id = ?`)
      .run(scope.tenantId, scope.principalId, threadId, stopId);
  }

  isHeld(scope: RequestScope, threadId: string): boolean {
    return prepareCached(this.database, `SELECT 1 FROM thread_queue_pauses WHERE ${scopePredicate} LIMIT 1`)
      .get(scope.tenantId, scope.principalId, threadId) !== undefined;
  }

  isStopping(scope: RequestScope, threadId: string): boolean {
    return prepareCached(this.database, `SELECT 1 FROM thread_queue_pauses
      WHERE ${scopePredicate} AND settled = 0 LIMIT 1`)
      .get(scope.tenantId, scope.principalId, threadId) !== undefined;
  }

  summary(scope: RequestScope, threadId: string): QueuePause | undefined {
    const row = prepareCached(this.database, `SELECT ${queuePauseSql} AS pause
      FROM application_threads AS thread
      WHERE thread.tenant_id = ? AND thread.owner_principal_id = ? AND thread.id = ?`
    ).get(scope.tenantId, scope.principalId, threadId) as { pause: string | null } | undefined;
    return row && queuePauseFromSql(row.pause);
  }

  /** A Stop which never entered the provider fence cannot be dispatched after restart. */
  recover(scope: RequestScope): string[] {
    return this.database.transaction(() => {
      const affected = prepareCached(this.database, `SELECT DISTINCT application_thread_id AS threadId
        FROM thread_queue_pauses WHERE tenant_id = ? AND owner_principal_id = ? AND settled = 0`)
        .all(scope.tenantId, scope.principalId) as { threadId: string }[];
      prepareCached(this.database, `DELETE FROM mutation_receipts
        WHERE tenant_id = ? AND principal_id = ? AND operation_kind = 'conversation_interrupt'
          AND result_code = 'prepared' AND mutation_id IN (
            SELECT stop_id FROM thread_queue_pauses WHERE tenant_id = ? AND owner_principal_id = ?
          )`).run(scope.tenantId, scope.principalId, scope.tenantId, scope.principalId);
      return affected.map(row => row.threadId);
    })();
  }

  /** The dispatcher has confirmed idle and reconciled earlier input. A
   * still-running interrupt keeps its own hold until it too has a result. */
  onSettled(scope: RequestScope, threadId: string, admitReady?: () => void): boolean {
    return this.database.transaction(() => {
      const updated = prepareCached(this.database, `UPDATE thread_queue_pauses SET settled = 1
        WHERE ${scopePredicate} AND settled = 0 AND EXISTS (
          SELECT 1 FROM mutation_receipts AS receipt
          WHERE receipt.tenant_id = thread_queue_pauses.tenant_id
            AND receipt.principal_id = thread_queue_pauses.owner_principal_id
            AND receipt.mutation_id = thread_queue_pauses.stop_id
            AND receipt.thread_id = thread_queue_pauses.application_thread_id
            AND receipt.operation_kind = 'conversation_interrupt'
            AND receipt.result_code IN ('accepted', 'failed_unknown')
        )`).run(scope.tenantId, scope.principalId, threadId);
      if (!updated.changes) return false;
      // Include reports already complete in SQLite, even before the normal
      // callback wake. A rejected interrupt never gets here. One settled
      // Stop is enough to retain the work if a second interrupt is rejected.
      // The summary still gates Send until every interrupt has settled.
      admitReady?.();
      if (!this.summary(scope, threadId)) {
        // Keep fencing arrivals between ACK and authoritative idle, even
        // when the queue was empty as Stop was issued.
        prepareCached(this.database, `DELETE FROM thread_queue_pauses WHERE ${scopePredicate} AND settled = 1`)
          .run(scope.tenantId, scope.principalId, threadId);
        return false;
      }
      this.#advanceRevision(scope, threadId);
      return true;
    })();
  }

  replay(scope: RequestScope, threadId: string, operation: ResumeRequest): ResumeResult | undefined {
    const row = prepareCached(this.database, `SELECT operation_kind AS kind,
      thread_id AS threadId, request_fingerprint AS fingerprint, result_json AS result
      FROM mutation_receipts WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?`)
      .get(scope.tenantId, scope.principalId, operation.mutationId) as
        { kind: string; threadId: string; fingerprint: string; result: string } | undefined;
    if (!row) return undefined;
    if (row.kind !== operation.kind || row.threadId !== threadId || row.fingerprint !== fingerprint(threadId, operation)) {
      throw new DomainError("conflict", "The Send operation ID was reused for different work.");
    }
    const replay = threadApplicationMutationResultSchema.parse(JSON.parse(row.result));
    if (replay.status !== "delivery_queued" && replay.status !== "queue_resumed") {
      throw new Error("invalid_queue_resume_receipt");
    }
    return replay;
  }

  /** The caller has checked the captured runtime, draft and thread revision.
   * The optional append advances the thread and clears just that draft. */
  resume(
    scope: RequestScope,
    threadId: string,
    operation: ResumeRequest,
    now: number,
    append: () => Extract<ResumeResult, { status: "delivery_queued" }>,
  ): ResumeResult {
    if (!this.database.inTransaction) throw new Error("queue_resume_requires_transaction");
    const hold = this.summary(scope, threadId);
    if (!hold?.canResume || hold.id !== operation.pauseId) {
      throw new DomainError("conflict", "The paused queue changed. Review the waiting messages.");
    }
    const result: ResumeResult = operation.action === "append"
      ? append()
      : { status: "queue_resumed", mutationId: operation.mutationId, threadRevision: this.#advanceRevision(scope, threadId) };
    prepareCached(this.database, `DELETE FROM thread_queue_pauses WHERE ${scopePredicate}`)
      .run(scope.tenantId, scope.principalId, threadId);
    prepareCached(this.database, `INSERT INTO mutation_receipts(
      tenant_id, principal_id, thread_id, mutation_id, operation_kind, request_fingerprint,
      result_code, result_json, replayable, created_at
    ) VALUES (?, ?, ?, ?, 'resume_queue', ?, 'accepted', ?, 1, ?)`)
      .run(scope.tenantId, scope.principalId, threadId, operation.mutationId,
        fingerprint(threadId, operation), JSON.stringify(result), now);
    return result;
  }

  #advanceRevision(scope: RequestScope, threadId: string): number {
    const row = prepareCached(this.database, `UPDATE application_threads SET revision = revision + 1
      WHERE tenant_id = ? AND owner_principal_id = ? AND id = ? RETURNING revision`)
      .get(scope.tenantId, scope.principalId, threadId) as { revision: number };
    return row.revision;
  }
}
