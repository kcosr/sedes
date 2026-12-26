import { randomUUID } from "node:crypto";
import { toUSVString } from "node:util";
import type Database from "better-sqlite3";
import {
  batchMemberReferenceCount, deliveryBatchSeparator, editableBatchText, renderBatchText,
} from "../../../shared/delivery-batch.js";
import {
  deliveryBatchMembersSchema,
  type DeliveryBatchMember,
} from "../../../shared/protocol/conversation.js";
import { MAXIMUM_THREAD_INPUT_BYTES } from "../../../shared/protocol/context-excerpts.js";
import { boundedDisplayTextSchema } from "../../../shared/protocol/payload.js";
import { MAXIMUM_ACTIVE_QUEUED_INPUTS } from "../../../shared/queued-input-order.js";
import {
  MAXIMUM_THREAD_REFERENCES, splitThreadReferenceText, threadReferenceMessagePart, threadReferenceProviderParts,
} from "../../../shared/thread-references.js";
import { DomainError } from "../../domain/errors.js";
import type { RequestScope } from "../../identity/identity-provider.js";
import { prepareCached } from "../prepared-statements.js";
import { DirectInputRepository } from "./direct-input-repository.js";

type MemberRow = {
  readonly id: string;
  readonly mutationId: string;
  readonly text: string;
  readonly hasThreadReferenceBody: number;
  readonly callbackId: string | null;
  readonly sourceThreadId: string | null;
  readonly labelJson: string | null;
  readonly outcome: NonNullable<DeliveryBatchMember["outcome"]> | null;
};

type Candidate = MemberRow & {
  readonly sequence: number;
  readonly mode: "submit" | "queue" | "steer";
  readonly targetJson: string | null;
  readonly clientId: string | null;
  readonly eligible: number;
};

const memberColumns = `
  q.id, q.mutation_id AS mutationId, q.text, q.completion_callback_id AS callbackId,
  cb.target_thread_id AS sourceThreadId, cb.source_thread_label_json AS labelJson,
  q.callback_outcome AS outcome, q.has_thread_reference_body AS hasThreadReferenceBody
`;

const callbackJoin = `
  LEFT JOIN thread_completion_callbacks cb
    ON cb.tenant_id = q.tenant_id AND cb.owner_principal_id = q.owner_principal_id
      AND cb.id = q.completion_callback_id AND cb.caller_thread_id = q.application_thread_id
      AND cb.state = 'materialized'
`;

function member(row: MemberRow): DeliveryBatchMember {
  const input = { queuedInputId: row.id, deliveryOperationId: row.mutationId, text: row.text };
  if (row.hasThreadReferenceBody) {
    const body = threadReferenceMessagePart(row.text);
    if (row.callbackId || body.kind !== "thread_reference_body") {
      throw new DomainError("conflict", "A batched message has invalid thread references.");
    }
    return { ...input, text: threadReferenceProviderParts(body.parts), threadReferenceParts: body.parts };
  }
  if (!row.callbackId) return input;
  if (!row.sourceThreadId || !row.labelJson || !row.outcome) {
    throw new DomainError("conflict", "A batched report is missing its source.");
  }
  return {
    ...input,
    outcome: row.outcome,
    origin: {
      kind: "agent_result",
      sourceThreadId: row.sourceThreadId,
      sourceThreadLabel: boundedDisplayTextSchema.parse(JSON.parse(row.labelJson)),
      callbackId: row.callbackId,
    },
  };
}

/** A fresh delivery (including an explicit retry) uses its immutable originals. */
export function readQueueBatchMembers(
  database: Database.Database,
  scope: RequestScope,
  threadId: string,
  operationId: string,
): DeliveryBatchMember[] | undefined {
  // Either Steer operation can materialize. A fresh explicit Retry also
  // points to the original group, including on a retry of a retry.
  const matches = prepareCached(database, `
    SELECT coalesce(parent.batch_origin_id, parent.id) AS sourceId, parent.batch_size AS size
    FROM queued_inputs parent
    WHERE parent.tenant_id = ? AND parent.owner_principal_id = ?
      AND parent.application_thread_id = ? AND (parent.mutation_id = ? OR parent.steer_resend_id = ?)
  `).all(scope.tenantId, scope.principalId, threadId, operationId, operationId) as
    { sourceId: string; size: number }[];
  if (matches.length > 1) throw new DomainError("conflict", "Queue delivery identity is ambiguous.");
  const batch = matches[0];
  if (!batch || batch.size === 1) return undefined;
  const rows = prepareCached(database, `
    SELECT ${memberColumns} FROM queued_inputs q
    ${callbackJoin}
    WHERE q.tenant_id = ? AND q.owner_principal_id = ? AND q.application_thread_id = ?
      AND q.combined_into_id = ? AND q.state = 'combined'
    ORDER BY q.sequence
  `).all(scope.tenantId, scope.principalId, threadId, batch.sourceId) as MemberRow[];
  if (rows.length !== batch.size) throw new DomainError("conflict", "Queue batch membership is incomplete.");
  return deliveryBatchMembersSchema.parse(rows.map(member));
}

/** Called inside a claim transaction, after the normal dispatch priority,
 * target, pause and revision checks. Inspect *all* intervening active rows,
 * stopping at the first incompatible row, including an in-flight Steer.
 * Stream the bounded prefix so a large backlog never has to be hydrated. */
export function combineQueuedInputs(
  database: Database.Database,
  scope: RequestScope,
  threadId: string,
  headId: string,
  now: number,
): { id: string; mutationId: string } | undefined {
  if (!database.inTransaction) throw new Error("queue_batch_requires_claim_transaction");
  const rows = prepareCached(database, `
    SELECT ${memberColumns}, q.sequence, q.resolved_delivery_mode AS mode,
      q.resolved_steer_target_json AS targetJson, client.client_id AS clientId,
      (q.state = 'pending' AND q.trigger_kind = 'user'
        AND q.batch_size = 1 AND q.immediate_submit_only = 0
        AND q.prior_claim IS NULL AND q.steer_original_operation_id IS NULL AND q.steer_retry_started_at IS NULL
        AND q.retry_of_id IS NULL AND q.retry_count = 0 AND q.invalid_state_requeues = 0
        AND q.delivery_mode IS NULL AND q.dispatch_started_at IS NULL
        AND q.reconciliation_token IS NULL AND q.retry_anchor IS NULL
        AND q.initiating_agent_thread_id IS NULL AND q.initiating_tool_client_id IS NULL
        AND q.selected_skill_id IS NULL
        AND q.input_origin_json IS NULL AND q.context_excerpts_json = '[]' AND q.task_contexts_json = '[]'
        AND NOT EXISTS (
          SELECT 1 FROM queued_input_composer_attachments a
          WHERE a.tenant_id = q.tenant_id AND a.owner_principal_id = q.owner_principal_id
            AND a.application_thread_id = q.application_thread_id AND a.queued_input_id = q.id
        )
        AND (
          (q.admission_source = 'composer' AND q.is_user_input = 1
           AND q.completion_callback_id IS NULL AND client.client_id IS NOT NULL
           AND q.resolved_delivery_mode IN ('queue', 'steer'))
          OR (q.admission_source = 'completion_callback' AND q.is_user_input = 0
           AND cb.id IS NOT NULL AND q.callback_outcome IS NOT NULL)
        )) AS eligible
    FROM queued_inputs q INDEXED BY queued_inputs_application_summary
    ${callbackJoin}
    LEFT JOIN input_client_origins client ON client.tenant_id = q.tenant_id
      AND client.owner_principal_id = q.owner_principal_id
      AND client.application_thread_id = q.application_thread_id AND client.operation_id = q.mutation_id
    WHERE q.tenant_id = @tenant AND q.owner_principal_id = @principal AND q.application_thread_id = @thread
      AND q.combined_into_id IS NULL AND q.non_blocking_failure = 0 AND q.sequence >= (
        SELECT sequence FROM queued_inputs
        WHERE tenant_id = @tenant AND owner_principal_id = @principal AND application_thread_id = @thread AND id = @head
      )
      AND EXISTS (
        SELECT 1 FROM thread_principal_state inventory
        WHERE inventory.tenant_id = @tenant AND inventory.principal_id = @principal
          AND inventory.thread_id = @thread AND inventory.inventory_state <> 'archived'
      )
      AND (q.state IN ('pending','retry_wait','dispatching','uncertain')
        OR (q.state = 'failed' AND q.failure_acknowledged_at IS NULL))
    ORDER BY q.sequence LIMIT @maximum
  `).iterate({
    tenant: scope.tenantId, principal: scope.principalId, thread: threadId,
    head: headId, maximum: MAXIMUM_ACTIVE_QUEUED_INPUTS,
  }) as IterableIterator<Candidate>;
  let first: Candidate | undefined;
  let firstHuman: Candidate | undefined;
  let bytes = 0;
  let references = 0;
  const selected: DeliveryBatchMember[] = [];
  for (const row of rows) {
    if (!row.eligible) break;
    first ??= row;
    if (first.id !== headId || row.mode !== first.mode || row.targetJson !== first.targetJson ||
        (!row.callbackId && firstHuman && row.clientId !== firstHuman.clientId)) break;
    // A historical leading list retains its own draft and delivery format.
    if (!row.callbackId && !row.hasThreadReferenceBody && splitThreadReferenceText(row.text).references.length) break;
    const input = member(row);
    // The JSON envelope can preserve an unpaired surrogate that the plain
    // SQLite parent cannot. Leave that original intact for single delivery.
    if (input.threadReferenceParts && toUSVString(input.text) !== input.text) break;
    if (input.text.trimStart().startsWith("/")) break;
    references += batchMemberReferenceCount(input);
    if (references > MAXIMUM_THREAD_REFERENCES) break;
    bytes += Buffer.byteLength(input.text) + Buffer.byteLength(deliveryBatchSeparator(selected.at(-1), input));
    if (bytes > MAXIMUM_THREAD_INPUT_BYTES) break;
    if (!row.callbackId) firstHuman ??= row;
    selected.push(input);
  }
  if (!first || selected.length < 2) return undefined;
  // Restoring a human batch must fit the composer too. The editable body
  // includes chip metadata and JSON escapes. Only search smaller prefixes
  // when the full group would overflow, to avoid serializing every prefix.
  if (!selected.some(input => input.origin) && Buffer.byteLength(editableBatchText(selected)) > MAXIMUM_THREAD_INPUT_BYTES) {
    let low = 1;
    let high = selected.length;
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2);
      if (Buffer.byteLength(editableBatchText(selected.slice(0, mid))) <= MAXIMUM_THREAD_INPUT_BYTES) low = mid;
      else high = mid;
    }
    if (low < 2) return undefined;
    selected.length = low;
  }
  const text = renderBatchText(deliveryBatchMembersSchema.parse(selected));
  const id = randomUUID();
  const mutationId = randomUUID();
  const combine = prepareCached(database, `
    UPDATE queued_inputs
    SET state = 'combined', combined_into_id = ?, resolved_at = ?
    WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ?
      AND id = ? AND state = 'pending'
  `);
  for (const input of selected) {
    if (combine.run(id, now, scope.tenantId, scope.principalId, threadId, input.queuedInputId).changes !== 1) {
      throw new DomainError("conflict", "The queue changed before the batch could be claimed.");
    }
  }
  prepareCached(database, `
    INSERT INTO queued_inputs (
      tenant_id, owner_principal_id, application_thread_id, id, sequence, mutation_id,
      text, state, created_at, resolved_delivery_mode, resolved_steer_target_json,
      is_user_input, admission_source, batch_size
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, 'batch', ?)
  `).run(scope.tenantId, scope.principalId, threadId, id, first.sequence, mutationId,
    text, now, first.mode, first.targetJson, firstHuman ? 1 : 0, selected.length);
  new DirectInputRepository(database).copyOrigin(scope, threadId, (firstHuman ?? first).mutationId, mutationId);
  return { id, mutationId };
}
