import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type {
  PublishTurnSummaryRequest,
  TurnSummaryState,
  TurnSummaryText,
} from "../../../shared/protocol/turn-summaries.js";
import type { ClientOrigin } from "../../../shared/protocol/thread-input.js";
import { DomainError } from "../../domain/errors.js";
import type { RequestScope } from "../../identity/identity-provider.js";
import type { InventoryRepository } from "./inventory-repository.js";

export interface SummaryDelivery {
  readonly deliveryId: string;
  readonly operationId: string;
  readonly deliveryMode: "submit" | "steer" | "queue";
  readonly sourceThreadId: string;
  readonly sourceTurnId: string;
  readonly recipientThreadId: string;
  readonly sourceDigest: string;
  readonly origin: "automatic" | "manual";
  readonly dispatchGeneration: number | null;
  readonly userInputRevision: number | null;
  readonly sourceOrigin: ClientOrigin | null;
}

type FirstSendDisposition = "aborted" | "force_reset";

type StoredDelivery = Omit<SummaryDelivery, "sourceOrigin"> & {
  sourceClientId: string | null;
  firstSendDisposition: FirstSendDisposition | null;
  revoked: number;
  decisionHash: string | null;
  decisionRevision: number | null;
};
type OverlayRow = { turnId: string; revision: number; origin: TurnSummaryState["origin"]; available: number };
const stateFields = "turn_id AS turnId, revision, origin, summary_text IS NOT NULL AS available";
const keyFields = "tenant_id = ? AND principal_id = ? AND thread_id = ?";
function state(row: OverlayRow | undefined, turnId: string): TurnSummaryState {
  return row
    ? { turnId: row.turnId, revision: row.revision, origin: row.origin, available: Boolean(row.available) }
    : { turnId, revision: 0, origin: null, available: false };
}
const denied = () => new DomainError("not_found", "This delivery does not authorize a turn summary.");

export class TurnSummaryRepository {
  constructor(
    private readonly db: Database.Database,
    private readonly inventory: Pick<InventoryRepository, "getInventory">,
  ) {}

  list(scope: RequestScope, threadId: string, turnIds: readonly string[]) {
    this.inventory.getInventory(scope, threadId);
    if (!turnIds.length) return { summaries: [] };
    const rows = this.db
      .prepare(
        `SELECT ${stateFields} FROM turn_summaries WHERE ${keyFields}
      AND turn_id IN (${turnIds.map(() => "?").join(",")})`,
      )
      .all(scope.tenantId, scope.principalId, threadId, ...turnIds) as OverlayRow[];
    const byId = new Map(rows.map((row) => [row.turnId, row]));
    return { summaries: turnIds.map((id) => state(byId.get(id), id)) };
  }

  read(scope: RequestScope, threadId: string, turnId: string): TurnSummaryText {
    this.inventory.getInventory(scope, threadId);
    const row = this.db
      .prepare(
        `SELECT ${stateFields}, summary_text AS text FROM turn_summaries WHERE ${keyFields} AND turn_id = ?`,
      )
      .get(scope.tenantId, scope.principalId, threadId, turnId) as
      | (OverlayRow & { text: string | null })
      | undefined;
    return { ...state(row, turnId), text: row?.text ?? null };
  }

  isPublished(scope: RequestScope, delivery: SummaryDelivery, revision: number): boolean {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM turn_summaries WHERE ${keyFields} AND turn_id = ?
      AND published_delivery_id = latest_delivery_id AND published_delivery_id = ? AND source_digest = ? AND revision = ?`,
        )
        .get(
          scope.tenantId,
          scope.principalId,
          delivery.sourceThreadId,
          delivery.sourceTurnId,
          delivery.deliveryId,
          delivery.sourceDigest,
          revision,
        ),
    );
  }

  private receipt(scope: RequestScope, deliveryId: string): StoredDelivery | undefined {
    return this.db
      .prepare(
        `SELECT delivery_id AS deliveryId, operation_id AS operationId, delivery_mode AS deliveryMode, source_thread_id AS sourceThreadId,
      source_turn_id AS sourceTurnId, recipient_thread_id AS recipientThreadId, source_digest AS sourceDigest, origin,
      dispatch_generation AS dispatchGeneration, user_input_revision AS userInputRevision, source_client_id AS sourceClientId,
      revoked, first_send_disposition AS firstSendDisposition, decision_hash AS decisionHash, decision_revision AS decisionRevision FROM summary_delivery_receipts
      WHERE tenant_id = ? AND principal_id = ? AND delivery_id = ?`,
      )
      .get(scope.tenantId, scope.principalId, deliveryId) as StoredDelivery | undefined;
  }

  existingDelivery(
    scope: RequestScope,
    deliveryId: string,
  ): (SummaryDelivery & { firstSendDisposition?: FirstSendDisposition }) | undefined {
    const receipt = this.receipt(scope, deliveryId);
    if (!receipt) return undefined;
    const {
      sourceClientId,
      firstSendDisposition,
      decisionHash: _hash,
      decisionRevision: _revision,
      revoked: _revoked,
      ...delivery
    } = receipt;
    return {
      ...delivery,
      sourceOrigin: sourceClientId ? { clientId: sourceClientId } : null,
      ...(firstSendDisposition ? { firstSendDisposition } : {}),
    };
  }

  recordDelivery(scope: RequestScope, delivery: SummaryDelivery): void {
    if (!this.db.inTransaction) throw new Error("summary_delivery_outside_input_admission");
    const { tenantId, principalId } = scope;
    const { deliveryId, sourceThreadId, sourceTurnId, recipientThreadId, operationId, sourceDigest, origin } =
      delivery;
    this.inventory.getInventory(scope, sourceThreadId);
    this.inventory.getInventory(scope, recipientThreadId);
    if (sourceThreadId === recipientThreadId)
      throw new DomainError("bad_request", "A thread cannot notify itself.");
    this.db
      .prepare(
        `INSERT INTO summary_delivery_receipts (tenant_id, principal_id, delivery_id, source_thread_id,
      source_turn_id, recipient_thread_id, operation_id, delivery_mode, source_digest, origin, dispatch_generation, user_input_revision, source_client_id, previous_delivery_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT latest_delivery_id FROM turn_summaries WHERE ${keyFields} AND turn_id = ?))`,
      )
      .run(
        tenantId,
        principalId,
        deliveryId,
        sourceThreadId,
        sourceTurnId,
        recipientThreadId,
        operationId,
        delivery.deliveryMode,
        sourceDigest,
        origin,
        delivery.dispatchGeneration,
        delivery.userInputRevision,
        delivery.sourceOrigin?.clientId ?? null,
        tenantId,
        principalId,
        sourceThreadId,
        sourceTurnId,
      );
    const updated = this.db
      .prepare(
        `INSERT INTO turn_summaries(tenant_id,principal_id,thread_id,turn_id,latest_delivery_id,source_digest)
      VALUES(?,?,?,?,?,?) ON CONFLICT(tenant_id,principal_id,thread_id,turn_id) DO UPDATE SET latest_delivery_id=excluded.latest_delivery_id
      WHERE turn_summaries.source_digest=excluded.source_digest`,
      )
      .run(tenantId, principalId, sourceThreadId, sourceTurnId, deliveryId, sourceDigest);
    if (!updated.changes)
      throw new DomainError("conflict", "The source reply changed during notification admission.");
  }

  tracked(
    scope: RequestScope,
    threadId: string,
    turnIds: readonly string[],
  ): readonly { turnId: string; sourceDigest: string }[] {
    if (!turnIds.length) return [];
    return this.db
      .prepare(
        `SELECT turn_id AS turnId, source_digest AS sourceDigest FROM turn_summaries WHERE ${keyFields}
      AND turn_id IN (${turnIds.map(() => "?").join(",")})`,
      )
      .all(scope.tenantId, scope.principalId, threadId, ...turnIds) as {
      turnId: string;
      sourceDigest: string;
    }[];
  }

  invalidate(
    scope: RequestScope,
    threadId: string,
    turnId: string,
    digest: string,
  ): TurnSummaryState | undefined {
    const row = this.db
      .prepare(
        `UPDATE turn_summaries SET source_digest=?,latest_delivery_id=NULL,published_delivery_id=NULL,summary_text=NULL,revision=revision+1
      WHERE ${keyFields} AND turn_id=? AND source_digest<>? RETURNING ${stateFields}`,
      )
      .get(digest, scope.tenantId, scope.principalId, threadId, turnId, digest) as OverlayRow | undefined;
    return row && state(row, turnId);
  }

  publish(
    scope: RequestScope,
    recipientThreadId: string,
    request: PublishTurnSummaryRequest,
    authorize: () => void,
  ) {
    return this.db.transaction(() => {
      authorize();
      const { result, deliveryId } = request;
      const receipt = this.receipt(scope, deliveryId);
      if (!receipt || receipt.revoked || receipt.recipientThreadId !== recipientThreadId) throw denied();
      const decisionHash = createHash("sha256").update(JSON.stringify(result)).digest("hex");
      const { sourceTurnId: turnId, sourceThreadId, origin } = receipt;
      if (receipt.decisionHash !== null) {
        if (receipt.decisionHash !== decisionHash)
          throw new DomainError("conflict", "This delivery already has a different summary decision.");
        return {
          summary: {
            turnId,
            available: result.kind === "summary",
            origin,
            revision: receipt.decisionRevision!,
          },
          replayed: true,
        };
      }
      // Explicit queue retries are new mutations in the original delivery's
      // scoped retry lineage. No other input in this thread can grant this result.
      const admitted = this.db
        .prepare(
          `
        WITH RECURSIVE delivery_inputs(id, state) AS (
          SELECT id, state FROM queued_inputs
            WHERE tenant_id=@tenant AND owner_principal_id=@principal AND application_thread_id=@recipient
            AND mutation_id=@operation AND retry_of_id IS NULL
            AND json_extract(input_origin_json,'$.kind')='thread_notification'
            AND json_extract(input_origin_json,'$.deliveryId')=@delivery
          UNION ALL
          SELECT child.id, child.state FROM delivery_inputs parent JOIN queued_inputs child ON child.retry_of_id=parent.id
            WHERE child.tenant_id=@tenant AND child.owner_principal_id=@principal AND child.application_thread_id=@recipient
            AND json_extract(child.input_origin_json,'$.kind')='thread_notification'
            AND json_extract(child.input_origin_json,'$.deliveryId')=@delivery
        )
        SELECT 1 FROM delivery_inputs WHERE state IN ('dispatching','uncertain','accepted')
        UNION ALL
        SELECT 1 FROM conversation_creation_attempts
          WHERE tenant_id=@tenant AND owner_principal_id=@principal AND application_thread_id=@recipient
          AND mutation_id=@operation AND force_reset_at IS NULL AND creation_kind='first_input' AND source_kind='direct_input'
          AND json_extract(notification_origin_json,'$.kind')='thread_notification'
          AND json_extract(notification_origin_json,'$.deliveryId')=@delivery
          AND (phase IN ('first_submission_started','accepted_unpersisted','bound') OR
               (phase='recovery_required' AND (retry_anchor IS NOT NULL OR accepted_at IS NOT NULL)))
        LIMIT 1
      `,
        )
        .get({
          tenant: scope.tenantId,
          principal: scope.principalId,
          recipient: recipientThreadId,
          operation: receipt.operationId,
          delivery: deliveryId,
        });
      if (!admitted) throw denied();
      const row = this.db
        .prepare(
          `UPDATE turn_summaries SET summary_text=?,origin=?,published_delivery_id=?,revision=revision+1
        WHERE ${keyFields} AND turn_id=? AND latest_delivery_id=? AND source_digest=? RETURNING ${stateFields}`,
        )
        .get(
          result.kind === "summary" ? result.text : null,
          origin,
          deliveryId,
          scope.tenantId,
          scope.principalId,
          sourceThreadId,
          turnId,
          deliveryId,
          receipt.sourceDigest,
        ) as OverlayRow | undefined;
      if (!row)
        throw new DomainError("conflict", "A newer notification or source revision superseded this delivery.");
      this.db
        .prepare(
          `UPDATE summary_delivery_receipts SET decision_hash=?,decision_revision=?
        WHERE tenant_id=? AND principal_id=? AND delivery_id=?`,
        )
        .run(decisionHash, row.revision, scope.tenantId, scope.principalId, deliveryId);
      return { summary: state(row, turnId), replayed: false };
    })();
  }
}
