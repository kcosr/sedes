import { createHash } from "node:crypto";
import { prepareCached } from "../prepared-statements.js";
import type Database from "better-sqlite3";
import {
  clientOriginSchema,
  directInputReceiptSchema,
  type ClientOrigin,
  type DirectInputReceipt,
  type DirectInputReceiptLookup,
  type DirectInputRequest,
} from "../../../shared/protocol/thread-input.js";
import type { RealtimeVoiceInputOrigin } from "../../../shared/protocol/conversation.js";
import type { RequestScope } from "../../identity/identity-provider.js";
import { DomainError } from "../../domain/errors.js";

export type DirectInputRecord = {
  readonly mutationId: string;
  readonly threadId: string;
  readonly requestFingerprint: string;
  readonly admittedMode: "submit" | "queue" | "steer";
  readonly queuedInputId: string | null;
  readonly creationAttemptId: string | null;
  readonly createdAt: number;
};

/** Server-only delivery policy. It is never accepted at the direct-input route. */
export type ImmediateDirectInputRequest = Omit<DirectInputRequest, "runningPolicy" | "pageResponse"> & {
  readonly runningPolicy: { readonly mode: "immediate" };
  readonly pageResponse?: never;
  readonly inputOrigin?: RealtimeVoiceInputOrigin;
};

type DirectInputIdentity = (DirectInputRequest | ImmediateDirectInputRequest) & {
  readonly inputOrigin?: RealtimeVoiceInputOrigin;
};

function fingerprint(threadId: string, request: DirectInputIdentity): string {
  return createHash("sha256").update(JSON.stringify([
    threadId,
    request.text,
    request.origin.clientId,
    request.runningPolicy.mode,
    request.runningPolicy.mode === "steer" ? request.runningPolicy.target.kind : null,
    request.runningPolicy.mode === "steer" && request.runningPolicy.target.kind === "turn"
      ? request.runningPolicy.target.turnId : null,
    ...(request.pageResponse === undefined ? [] : [request.pageResponse.pageId, request.pageResponse.revision]),
    ...(request.inputOrigin === undefined ? [] : [request.inputOrigin.kind, request.inputOrigin.requestId]),
  ])).digest("hex");
}

const MAX_RECEIPT_DIAGNOSTIC_UNITS = 500;

/**
 * Stored diagnostics are bounded in code points; the receipt wire contract (and
 * its Java/TypeScript validators) counts UTF-16 units. Never split a surrogate pair.
 */
function boundDiagnostic(text: string): string | undefined {
  if (text.length <= MAX_RECEIPT_DIAGNOSTIC_UNITS) return text;
  let end = MAX_RECEIPT_DIAGNOSTIC_UNITS;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end) || undefined;
}

/** Principal-wide idempotency is independent of thread/queue retention. */
export class DirectInputRepository {
  constructor(readonly database: Database.Database) {}

  find(scope: RequestScope, mutationId: string): DirectInputRecord | undefined {
    return prepareCached(this.database, `SELECT mutation_id AS mutationId,
      application_thread_id AS threadId, request_fingerprint AS requestFingerprint,
      admitted_mode AS admittedMode, queued_input_id AS queuedInputId,
      creation_attempt_id AS creationAttemptId, created_at AS createdAt
      FROM direct_input_receipts WHERE tenant_id = ? AND owner_principal_id = ? AND mutation_id = ?
    `).get(scope.tenantId, scope.principalId, mutationId) as DirectInputRecord | undefined;
  }

  replay(scope: RequestScope, threadId: string, request: DirectInputIdentity): DirectInputRecord | undefined {
    const record = this.find(scope, request.mutationId);
    if (record && record.requestFingerprint !== fingerprint(threadId, request)) {
      throw new DomainError("conflict", "The input mutation ID was reused with different input.");
    }
    return record;
  }

  /** Call inside the same transaction that prepares first send or inserts the queue row. */
  record(scope: RequestScope, threadId: string, request: DirectInputIdentity, input: {
    readonly admittedMode: DirectInputRecord["admittedMode"];
    readonly queuedInputId?: string;
    readonly creationAttemptId?: string;
    readonly now: number;
  }): DirectInputRecord {
    if (!this.database.inTransaction) throw new Error("direct_input_receipt_requires_admission_transaction");
    const replay = this.replay(scope, threadId, request);
    if (replay) return replay;
    prepareCached(this.database, `INSERT INTO direct_input_receipts (
      tenant_id, owner_principal_id, mutation_id, application_thread_id,
      request_fingerprint, admitted_mode, queued_input_id, creation_attempt_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      scope.tenantId, scope.principalId, request.mutationId, threadId,
      fingerprint(threadId, request), input.admittedMode,
      input.queuedInputId ?? null, input.creationAttemptId ?? null, input.now,
    );
    return this.find(scope, request.mutationId)!;
  }

  lookup(scope: RequestScope, mutationId: string): DirectInputReceiptLookup {
    const record = this.find(scope, mutationId);
    return record ? { status: "found", receipt: this.present(scope, record) } : { status: "notObserved" };
  }

  present(scope: RequestScope, record: DirectInputRecord): DirectInputReceipt {
    let status: DirectInputReceipt["status"] = "failed";
    let currentMode = record.admittedMode;
    let diagnostic: string | undefined = "The admitted input is no longer retained.";
    if (record.queuedInputId !== null) {
      // An explicit retry carries the same admitted content forward in a new
      // row; the receipt keeps its immutable queue identity and reports the latest.
      const queued = prepareCached(this.database, `WITH RECURSIVE chain(id, depth) AS (
          SELECT id, 0 FROM queued_inputs WHERE tenant_id = ? AND owner_principal_id = ?
            AND application_thread_id = ? AND id = ? AND mutation_id = ?
          UNION ALL
          SELECT retry.id, chain.depth + 1 FROM chain JOIN queued_inputs retry
            ON retry.tenant_id = ? AND retry.owner_principal_id = ? AND retry.application_thread_id = ?
            AND retry.retry_of_id = chain.id
          WHERE chain.depth < 64)
        SELECT q.state, q.resolved_delivery_mode AS mode, q.delivery_mode AS deliveryMode, q.diagnostic FROM chain JOIN queued_inputs q
          ON q.tenant_id = ? AND q.owner_principal_id = ? AND q.application_thread_id = ? AND q.id = chain.id
        ORDER BY chain.depth DESC LIMIT 1
      `).get(
        scope.tenantId, scope.principalId, record.threadId, record.queuedInputId, record.mutationId,
        scope.tenantId, scope.principalId, record.threadId,
        scope.tenantId, scope.principalId, record.threadId,
      ) as { state: string; mode: DirectInputReceipt["currentMode"]; deliveryMode: string | null; diagnostic: string | null } | undefined;
      if (queued) {
        currentMode = queued.mode;
        status = queued.state === "pending" || queued.state === "retry_wait" ? "queued"
          : queued.state === "dispatching" || (queued.state === "uncertain" && queued.deliveryMode === "steer") ? "submitting"
          : queued.state === "uncertain" ? "recovery_required"
          : queued.state === "accepted" ? "accepted"
          : queued.state === "cancelled" ? "cancelled" : "failed";
        diagnostic = queued.diagnostic ?? undefined;
      }
    } else {
      const attempt = prepareCached(this.database, `SELECT phase, diagnostic, force_reset_at AS forceResetAt
        FROM conversation_creation_attempts
        WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ?
          AND attempt_id = ? AND mutation_id = ?
      `).get(scope.tenantId, scope.principalId, record.threadId, record.creationAttemptId, record.mutationId) as
        { phase: string; diagnostic: string | null; forceResetAt: number | null } | undefined;
      if (attempt) {
        // A force reset abandons an unresolved creation exactly like a force-reset queue row.
        status = attempt.phase === "bound" || attempt.phase === "accepted_unpersisted" ? "accepted"
          : attempt.phase === "aborted_unpersisted" || attempt.forceResetAt !== null ? "failed"
          : attempt.phase === "recovery_required" ? "recovery_required" : "submitting";
        diagnostic = attempt.diagnostic ?? undefined;
      }
    }
    diagnostic = diagnostic === undefined ? undefined : boundDiagnostic(diagnostic);
    const receipt = directInputReceiptSchema.safeParse({
      mutationId: record.mutationId, threadId: record.threadId, operationId: record.mutationId,
      admittedMode: record.admittedMode, currentMode, status,
      ...(record.queuedInputId === null ? {} : { queuedInputId: record.queuedInputId }),
      ...(diagnostic ? { diagnostic } : {}),
    });
    // Stored state that cannot be presented is a server fault, never a client
    // 400 that a caller could mistake for a definitive admission rejection.
    if (!receipt.success) throw new Error("direct_input_receipt_unpresentable", { cause: receipt.error });
    return receipt.data;
  }

  /** Retries resend the same content, so they inherit the original advisory origin. */
  copyOrigin(scope: RequestScope, threadId: string, fromOperationId: string, toOperationId: string): void {
    const source = prepareCached(this.database, `SELECT client_id AS clientId FROM input_client_origins
      WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ? AND operation_id = ?
    `).get(scope.tenantId, scope.principalId, threadId, fromOperationId) as { clientId: string | null } | undefined;
    this.recordOrigin(scope, threadId, toOperationId, source?.clientId ? { clientId: source.clientId } : undefined);
  }

  recordOrigin(scope: RequestScope, threadId: string, operationId: string, origin?: ClientOrigin): void {
    const clientId = origin ? clientOriginSchema.parse(origin).clientId : null;
    const existing = prepareCached(this.database, `SELECT client_id AS clientId FROM input_client_origins
      WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ? AND operation_id = ?
    `).get(scope.tenantId, scope.principalId, threadId, operationId) as { clientId: string | null } | undefined;
    if (existing) {
      if (existing.clientId !== clientId) throw new DomainError("conflict", "The input origin differs from its admission.");
      return;
    }
    prepareCached(this.database, `INSERT INTO input_client_origins
      (tenant_id, owner_principal_id, application_thread_id, operation_id, client_id) VALUES (?, ?, ?, ?, ?)
    `).run(scope.tenantId, scope.principalId, threadId, operationId, clientId);
  }

  /** A turn is attributed by its first normalized user item, never a later completion callback. */
  turnOrigin(scope: RequestScope, threadId: string, turnId: string, firstInput?: {
    readonly operationId?: string;
  }): ClientOrigin | undefined {
    const read = () => prepareCached(this.database, `SELECT client_id AS clientId FROM thread_turn_origins
      WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ? AND application_turn_id = ?
    `).get(scope.tenantId, scope.principalId, threadId, turnId) as { clientId: string | null } | undefined;
    let row = read();
    if (!row && firstInput) {
      const input = firstInput.operationId === undefined ? undefined : prepareCached(this.database, `
        SELECT client_id AS clientId FROM input_client_origins WHERE tenant_id = ? AND owner_principal_id = ?
          AND application_thread_id = ? AND operation_id = ?
      `).get(scope.tenantId, scope.principalId, threadId, firstInput.operationId) as { clientId: string | null } | undefined;
      // A Sedes operation can materialize while its acceptance callback is pending;
      // origins were already committed with admission, so missing provenance is not guessed.
      if (firstInput.operationId !== undefined && !input) return undefined;
      prepareCached(this.database, `INSERT OR IGNORE INTO thread_turn_origins
        (tenant_id, owner_principal_id, application_thread_id, application_turn_id, operation_id, client_id)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(scope.tenantId, scope.principalId, threadId, turnId, firstInput.operationId ?? null, input?.clientId ?? null);
      row = read();
    }
    return row?.clientId ? { clientId: row.clientId } : undefined;
  }
}
