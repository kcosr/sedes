import { formatInlineThreadReferenceText, hasInlineThreadReferenceBody } from "../../../shared/thread-references.js";
import { editableBatchText } from "../../../shared/delivery-batch.js";
import { assertAutomationDispatchClaim } from "./automation-dispatch-claim.js";
import { z } from "zod";
import { AutomationDeferredError } from "../../domain/automation-deferred.js";
import { steerTargetSchema, type QueuePause, type SteerTarget } from "../../../shared/protocol/conversation.js";
import {
  blocksSteerAdmission,
  failedInputPausesAll,
  isSteerRow,
  MAXIMUM_ACTIVE_QUEUED_INPUTS,
} from "../../../shared/queued-input-order.js";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { UserInputRevisionRepository } from "./user-input-revision-repository.js";
import { resetModelFailureRetryOnAcceptance } from "./model-failure-retry-state.js";
import type Database from "better-sqlite3";
import type { ConversationSubmissionSource } from "../../backends/contracts.js";
import { prepareCached } from "../prepared-statements.js";
import { DomainError } from "../../domain/errors.js";
import type { RequestScope } from "../../identity/identity-provider.js";
import { composerInputUtf8Bytes, MAXIMUM_THREAD_INPUT_BYTES, type ContextExcerpt } from "../../../shared/protocol/context-excerpts.js";
import { PAGE_RESPONSE_MAX_BYTES, pageResponseOriginSchema } from "../../../shared/protocol/pages.js";
import type { ComposerAttachmentDescriptor } from "../../../shared/protocol/composer-attachments.js";
import {
  parseStoredContextExcerpts,
  sameContextExcerpts,
  serializeContextExcerpts,
} from "../context-excerpts-json.js";
import { SubmissionCompletionRepository } from "./submission-completion-repository.js";
import { ConversationOperationRepository } from "./conversation-operation-repository.js";
import {
  deliveryInputOriginSchema,
  hasDeliverableComposerInput,
} from "../../../shared/protocol/conversation.js";
import {
  ComposerAttachmentRepository,
  queueAttachmentOwnerKey,
} from "./composer-attachment-repository.js";
import type { ComposerTaskReference } from "../../../shared/protocol/tasks.js";
import type { MaterializedTaskContext } from "../../domain/materialized-task-contexts.js";
import {
  materializeTaskReferences,
  assertMaterializedComposerBytes,
  parseStoredTaskReferences,
  parseStoredTaskContexts,
  serializeTaskContexts,
  serializeTaskReferences,
  taskReferencesFromContexts,
} from "../composer-tasks-json.js";
import { activateParkedOrSettledThread, supersedeTurnAction } from "./parked-or-settled-thread-activation.js";
import type { DeliveryBatchMember, DeliveryInputOrigin, RealtimeVoiceInputOrigin } from "../../../shared/protocol/conversation.js";
import type { BoundedDisplayText } from "../../../shared/protocol/payload.js";
import { ThreadCompletionCallbackRepository } from "./thread-completion-callback-repository.js";
import { boundDisplayText } from "../../conversations/payload-policy.js";
import type { ClientOrigin } from "../../../shared/protocol/thread-input.js";
import { DirectInputRepository } from "./direct-input-repository.js";
import { combineQueuedInputs, readQueueBatchMembers } from "./queued-input-batches.js";
import { QueuePauseRepository } from "./queue-pause-repository.js";
import type { ConversationCreationAttemptRecord } from "./conversation-creation-repository.js";

export type QueuedInputState =
  | "pending"
  | "retry_wait"
  | "dispatching"
  | "accepted"
  | "uncertain"
  | "failed"
  | "combined"
  | "cancelled";

export type QueuedInputRecord = {
  readonly tenantId: string;
  readonly ownerPrincipalId: string;
  readonly id: string;
  readonly applicationThreadId: string;
  readonly sequence: number;
  readonly isUserInput: 0 | 1;
  readonly mutationId: string;
  readonly text: string;
  readonly selectedSkillId: string | null;
  readonly contextExcerpts: ContextExcerpt[];
  readonly attachments: ComposerAttachmentDescriptor[];
  readonly taskContexts: MaterializedTaskContext[];
  readonly requestedDeliveryMode: "submit" | "queue" | "steer" | null;
  readonly requestedSteerTarget: SteerTarget | null;
  readonly steerFallbackAt: number | null;
  readonly resolvedDeliveryMode: "submit" | "queue" | "steer";
  /** A scoped, already-claimed Submit whose clean failure must not be retried automatically. */
  readonly immediateSubmitOnly?: true;
  readonly resolvedSteerTarget: SteerTarget | null;
  readonly requestedThreadRevision: number | null;
  readonly hasThreadReferenceBody?: 0 | 1;
  readonly requestedDraftRevision: number | null;
  readonly triggerKind: "user" | "automation";
  readonly sourceAutomationId: string | null;
  readonly sourceAutomationRunId: string | null;
  /** Trusted application thread whose canonical tool initiated this input. */
  readonly initiatingAgentThreadId: string | null;
  /** Principal-scoped durable client whose canonical tool initiated this input. */
  readonly initiatingToolClientId: string | null;
  readonly completionCallbackId: string | null;
  readonly inputOrigin: DeliveryInputOrigin | null;
  /** Present on a delivery parent, including any new explicit retry. */
  readonly batchMembers?: DeliveryBatchMember[];
  /** The first batch owns membership through every explicit retry. */
  readonly batchOriginId?: string;
  /** A combined admission still has its own immutable mutation ID. */
  readonly parentDeliveryOperationId?: string;
  /** Server-only completion identity; never part of normalized input provenance. */
  readonly sourceFailureIdentity?: string;
  readonly sourceThreadRevision?: number;
  /** Keeps the failed run's backend execution restrictions on its follow-up. */
  readonly automaticRetryExecutionSource?: ConversationSubmissionSource;
  readonly automaticRetryRoutedPolicy?: { readonly quiet: boolean };
  readonly state: QueuedInputState;
  readonly deliveryMode: "submit" | "steer" | null;
  readonly retryOfId: string | null;
  /** Original completion callback on a user-requested retry of an agent report. */
  readonly retryOriginId: string | null;
  readonly retryThreadRevision: number | null;
  readonly createdAt: number;
  readonly dispatchStartedAt: number | null;
  readonly acceptedAt: number | null;
  readonly resolvedAt: number | null;
  readonly reconciliationToken: string | null;
  /** The one receipt and completion owner for a Steer with a lost reply. */
  readonly steerOriginalOperationId: string | null;
  readonly retryAnchor: string | null;
  readonly backendCorrelation: string | null;
  readonly retryCount: number;
  readonly steerAcquisitionRetryCount: number;
  readonly invalidStateRequeues: 0 | 1;
  readonly nextAttemptAt: number | null;
  readonly diagnostic: string | null;
  /** Normalized reason recorded with a failure; `not_sent` is a proven-unused input. */
  readonly failureReason: "not_sent" | null;
  /** Unsent agent report or retired unconfirmed Steer. Never a Stop withdrawal. */
  readonly nonBlockingFailure: 0 | 1;
  readonly failureAcknowledgedAt: number | null;
  readonly cancellationMutationId: string | null;
  readonly cancellationRequestFingerprint: string | null;
};

export function queuedSendDisposition(item: QueuedInputRecord): "admitted" | "unconfirmed" | "aborted" {
  if (item.state === "cancelled") return "aborted";
  if (item.state === "failed") {
    // Dismissal closes the operation. An unacknowledged failed dispatch without proof
    // of nonacceptance can still have reached the provider, including historical rows.
    return item.failureAcknowledgedAt !== null || item.failureReason === "not_sent" || item.dispatchStartedAt === null
      ? "aborted" : "unconfirmed";
  }
  return item.state === "uncertain" ? "unconfirmed" : "admitted";
}

export type QueueRetryPolicy = {
  readonly maximumRetries: number;
  readonly baseDelayMilliseconds: number;
  readonly maximumDelayMilliseconds: number;
};

export const DEFAULT_QUEUE_RETRY_POLICY: QueueRetryPolicy = {
  maximumRetries: 5,
  baseDelayMilliseconds: 1_000,
  maximumDelayMilliseconds: 60_000,
};

function retryDelay(policy: QueueRetryPolicy, retryCount: number, jitter = 0): number {
  const base = policy.baseDelayMilliseconds * 2 ** Math.min(retryCount, 30);
  return Math.min(policy.maximumDelayMilliseconds, Math.floor(base * (1 + jitter)));
}

export { MAXIMUM_ACTIVE_QUEUED_INPUTS };

const storedAutomaticRetryOriginSchema = z.strictObject({
  kind: z.literal("automatic_retry"),
  routedPolicy: z.strictObject({ quiet: z.boolean() }).optional(),
  sourceFailureIdentity: z.string().min(1).max(1024),
  expectedThreadRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  executionSource: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("user") }),
    z.strictObject({ kind: z.literal("automation"),
      automationId: z.string().min(1).max(160), automationRunId: z.string().min(1).max(160) }),
  ]),
});

export function isResolvedSteer(
  item: Pick<QueuedInputRecord, "resolvedDeliveryMode">,
): boolean {
  return item.resolvedDeliveryMode === "steer";
}

/** The trigger kind alone also covers callbacks and other application input. */
function hasManualUserInput(item: QueuedInputRecord): boolean {
  return item.isUserInput === 1 && item.triggerKind === "user" &&
    item.initiatingAgentThreadId === null && item.initiatingToolClientId === null;
}

/** A human member keeps the whole input subject to human delivery barriers. */
export function isAgentResultInput(item: QueuedInputRecord): boolean {
  return item.inputOrigin?.kind === "agent_result" ||
    item.batchMembers?.every(member => member.origin?.kind === "agent_result") === true;
}

/** A report must keep its provenance even in a group with human messages. */
export function hasAgentResult(item: QueuedInputRecord): boolean {
  return item.inputOrigin?.kind === "agent_result" ||
    item.batchMembers?.some(member => member.origin?.kind === "agent_result") === true;
}

/** The Steer was refused before dispatch because another input has priority. */
export class SteerBlockedByEarlierInputError extends DomainError {
  constructor(message: string) {
    super("invalid_transition", message);
  }
}

type QueueOrderRow = Pick<QueuedInputRecord,
  "id" | "state" | "resolvedDeliveryMode" | "deliveryMode" | "isUserInput" | "failureReason" | "nextAttemptAt"
> & {
  readonly originKind: string | null;
  readonly claimed: 0 | 1;
  readonly awaitingMaterialization: 0 | 1;
};

function blocksNewSteer(row: QueueOrderRow): boolean {
  return (row.state === "pending" && row.claimed === 1) || blocksSteerAdmission({
    ...row, inputOrigin: row.originKind === null ? null : { kind: row.originKind },
  });
}

export type QueueFailureAttention = {
  readonly queuedInputId: string;
  readonly failedAt: number;
  readonly diagnostic: string;
};

const columns = `
  tenant_id AS tenantId,
  owner_principal_id AS ownerPrincipalId,
  id,
  application_thread_id AS applicationThreadId,
  sequence,
  combined_into_id AS combinedIntoId,
  batch_origin_id AS batchOriginId,
  batch_size AS batchSize,
  is_user_input AS isUserInput,
  mutation_id AS mutationId,
  text,
  selected_skill_id AS selectedSkillId,
  context_excerpts_json AS contextExcerptsJson,
  task_contexts_json AS taskContextsJson,
  CASE
    WHEN requested_steer_target_json IS NOT NULL THEN 'steer'
    ELSE requested_delivery_mode
  END AS requestedDeliveryMode,
  requested_steer_target_json AS requestedSteerTargetJson,
  steer_fallback_at AS steerFallbackAt,
  resolved_delivery_mode AS resolvedDeliveryMode,
  immediate_submit_only AS immediateSubmitOnly,
  resolved_steer_target_json AS resolvedSteerTargetJson,
  requested_thread_revision AS requestedThreadRevision,
  has_thread_reference_body AS hasThreadReferenceBody,
  requested_draft_revision AS requestedDraftRevision,
  trigger_kind AS triggerKind,
  source_automation_id AS sourceAutomationId,
  source_automation_run_id AS sourceAutomationRunId,
  initiating_agent_thread_id AS initiatingAgentThreadId,
  initiating_tool_client_id AS initiatingToolClientId,
  completion_callback_id AS completionCallbackId,
  input_origin_json AS inputOriginJson,
  state,
  delivery_mode AS deliveryMode,
  retry_of_id AS retryOfId,
  retry_origin_id AS retryOriginId,
  retry_thread_revision AS retryThreadRevision,
  created_at AS createdAt,
  dispatch_started_at AS dispatchStartedAt,
  accepted_at AS acceptedAt,
  resolved_at AS resolvedAt,
  reconciliation_token AS reconciliationToken,
  steer_original_operation_id AS steerOriginalOperationId,
  retry_anchor AS retryAnchor,
  backend_correlation AS backendCorrelation,
  retry_count AS retryCount,
  steer_acquisition_retry_count AS steerAcquisitionRetryCount,
  invalid_state_requeues AS invalidStateRequeues,
  next_attempt_at AS nextAttemptAt,
  diagnostic,
  failure_reason AS failureReason,
  non_blocking_failure AS nonBlockingFailure,
  failure_acknowledged_at AS failureAcknowledgedAt,
  cancellation_mutation_id AS cancellationMutationId,
  cancellation_request_fingerprint AS cancellationRequestFingerprint
`;

const qualifiedColumns = `
  q.tenant_id AS tenantId,
  q.owner_principal_id AS ownerPrincipalId,
  q.id,
  q.application_thread_id AS applicationThreadId,
  q.sequence,
  q.combined_into_id AS combinedIntoId,
  q.batch_origin_id AS batchOriginId,
  q.batch_size AS batchSize,
  q.is_user_input AS isUserInput,
  q.mutation_id AS mutationId,
  q.text,
  q.selected_skill_id AS selectedSkillId,
  q.context_excerpts_json AS contextExcerptsJson,
  q.task_contexts_json AS taskContextsJson,
  CASE
    WHEN q.requested_steer_target_json IS NOT NULL THEN 'steer'
    ELSE q.requested_delivery_mode
  END AS requestedDeliveryMode,
  q.requested_steer_target_json AS requestedSteerTargetJson,
  q.steer_fallback_at AS steerFallbackAt,
  q.resolved_delivery_mode AS resolvedDeliveryMode,
  q.immediate_submit_only AS immediateSubmitOnly,
  q.resolved_steer_target_json AS resolvedSteerTargetJson,
  q.requested_thread_revision AS requestedThreadRevision,
  q.has_thread_reference_body AS hasThreadReferenceBody,
  q.requested_draft_revision AS requestedDraftRevision,
  q.trigger_kind AS triggerKind,
  q.source_automation_id AS sourceAutomationId,
  q.source_automation_run_id AS sourceAutomationRunId,
  q.initiating_agent_thread_id AS initiatingAgentThreadId,
  q.initiating_tool_client_id AS initiatingToolClientId,
  q.completion_callback_id AS completionCallbackId,
  q.input_origin_json AS inputOriginJson,
  q.state,
  q.delivery_mode AS deliveryMode,
  q.retry_of_id AS retryOfId,
  q.retry_origin_id AS retryOriginId,
  q.retry_thread_revision AS retryThreadRevision,
  q.created_at AS createdAt,
  q.dispatch_started_at AS dispatchStartedAt,
  q.accepted_at AS acceptedAt,
  q.resolved_at AS resolvedAt,
  q.reconciliation_token AS reconciliationToken,
  q.steer_original_operation_id AS steerOriginalOperationId,
  q.retry_anchor AS retryAnchor,
  q.backend_correlation AS backendCorrelation,
  q.retry_count AS retryCount,
  q.steer_acquisition_retry_count AS steerAcquisitionRetryCount,
  q.invalid_state_requeues AS invalidStateRequeues,
  q.next_attempt_at AS nextAttemptAt,
  q.diagnostic,
  q.failure_reason AS failureReason,
  q.non_blocking_failure AS nonBlockingFailure,
  q.failure_acknowledged_at AS failureAcknowledgedAt,
  q.cancellation_mutation_id AS cancellationMutationId,
  q.cancellation_request_fingerprint AS cancellationRequestFingerprint
`;

export type QueueSteerReservation = {
  readonly item: QueuedInputRecord;
  readonly priorState: "pending" | "retry_wait";
  readonly priorNextAttemptAt: number | null;
  readonly priorDiagnostic: string | null;
};

function cancellationFingerprint(
  applicationThreadId: string,
  queuedInputId: string,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "cancel_queued_input",
        applicationThreadId,
        queuedInputId,
      ]),
    )
    .digest("hex");
}

function restorationFingerprint(
  applicationThreadId: string,
  queuedInputId: string,
  expectedThreadRevision: number,
  expectedDraftRevision: number,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "restore_queued_input",
        applicationThreadId,
        queuedInputId,
        expectedThreadRevision,
        expectedDraftRevision,
      ]),
    )
    .digest("hex");
}

type RestoredDraft = {
  readonly text: string;
  readonly selectedSkillId: string | null;
  readonly contextExcerpts: ContextExcerpt[];
  readonly attachments: ComposerAttachmentDescriptor[];
  readonly taskReferences: ComposerTaskReference[];
  readonly revision: number;
  readonly updatedAt: number;
};

type QueuedInputRow = Omit<
  QueuedInputRecord,
  "contextExcerpts" | "attachments" | "taskContexts" | "inputOrigin" | "requestedSteerTarget" | "resolvedSteerTarget" | "immediateSubmitOnly" | "batchOriginId"
> & {
  readonly immediateSubmitOnly: 0 | 1;
  readonly combinedIntoId: string | null;
  readonly batchOriginId: string | null;
  readonly batchSize: number;
  readonly requestedSteerTargetJson: string | null;
  readonly resolvedSteerTargetJson: string | null;
  readonly inputOriginJson: string | null;
  readonly contextExcerptsJson: string;
  readonly taskContextsJson: string;
};

function hydrateQueuedInput(
  row: QueuedInputRow,
  attachments: ComposerAttachmentDescriptor[],
  inputOrigin: DeliveryInputOrigin | null,
): QueuedInputRecord {
  const { immediateSubmitOnly, combinedIntoId, batchOriginId, batchSize, ...stored } = row;
  return {
    ...stored,
    ...(batchOriginId !== null ? { batchOriginId } : {}),
    ...(immediateSubmitOnly ? { immediateSubmitOnly: true as const } : {}),
    requestedSteerTarget: row.requestedSteerTargetJson === null ? null : steerTargetSchema.parse(JSON.parse(row.requestedSteerTargetJson)),
    resolvedSteerTarget: row.resolvedSteerTargetJson === null ? null : steerTargetSchema.parse(JSON.parse(row.resolvedSteerTargetJson)),
    contextExcerpts: parseStoredContextExcerpts(row.contextExcerptsJson),
    taskContexts: parseStoredTaskContexts(row.taskContextsJson),
    attachments,
    inputOrigin,
  };
}

export class QueuedInputRepository {
  readonly #completion: SubmissionCompletionRepository;
  readonly #attachments: ComposerAttachmentRepository;
  readonly #callbacks: ThreadCompletionCallbackRepository;

  constructor(readonly database: Database.Database) {
    this.#completion = new SubmissionCompletionRepository(database);
    this.#attachments = new ComposerAttachmentRepository(database);
    this.#callbacks = new ThreadCompletionCallbackRepository(database);
  }

  /** Admission can stack Steer intents while provider dispatch is still blocked. */
  hasSteerBlockingInput(scope: RequestScope, applicationThreadId: string): boolean {
    return this.#dispatchOrder(scope, applicationThreadId).blocksAdmission;
  }

  /**
   * Read only ordering facts for the bounded active queue. Sequence remains
   * admission order, including for a Steer that later falls back to Queue.
   */
  #dispatchOrder(scope: RequestScope, applicationThreadId: string) {
    const rows = prepareCached(this.database, `
      SELECT q.id, q.state, q.resolved_delivery_mode AS resolvedDeliveryMode,
        q.delivery_mode AS deliveryMode, q.is_user_input AS isUserInput,
        q.failure_reason AS failureReason, q.next_attempt_at AS nextAttemptAt,
        json_extract(q.input_origin_json, '$.kind') AS originKind,
        (q.immediate_submit_only = 1 OR q.dispatch_started_at IS NOT NULL
          OR q.delivery_mode IS NOT NULL OR q.retry_anchor IS NOT NULL
          OR q.reconciliation_token IS NOT NULL) AS claimed,
        CASE WHEN q.state = 'dispatching' AND q.delivery_mode = 'steer' THEN EXISTS (
          SELECT 1 FROM mutation_receipts AS receipt
          WHERE receipt.tenant_id = q.tenant_id AND receipt.principal_id = q.owner_principal_id
            AND receipt.thread_id = q.application_thread_id AND receipt.mutation_id = q.reconciliation_token
            AND receipt.operation_kind = 'conversation_steer' AND receipt.result_code = 'pending_materialization'
            AND json_extract(receipt.result_json, '$.source') = 'queued_input'
            AND json_extract(receipt.result_json, '$.queuedInputId') = q.id
            AND json_extract(receipt.result_json, '$.applicationOperationId') = q.reconciliation_token
            AND json_extract(receipt.result_json, '$.reconciliationToken') = q.reconciliation_token
        ) ELSE 0 END AS awaitingMaterialization
      FROM queued_inputs AS q INDEXED BY queued_inputs_application_summary
      WHERE q.tenant_id = ? AND q.owner_principal_id = ? AND q.application_thread_id = ?
        AND q.non_blocking_failure = 0
        AND (q.state IN ('pending', 'retry_wait', 'dispatching', 'uncertain')
          OR (q.state = 'failed' AND q.failure_acknowledged_at IS NULL))
      ORDER BY q.sequence
    `).all(scope.tenantId, scope.principalId, applicationThreadId) as QueueOrderRow[];

    // Unresolved writes and failed corrections pause the whole queue, even
    // when they follow the oldest waiting Submit.
    const blocked = rows.find(row => row.state === "uncertain" ||
      (row.state === "dispatching" && !row.awaitingMaterialization)) ??
      rows.find(row => failedInputPausesAll(row, row.isUserInput === 1));
    // A withdrawn automated Steer blocks only itself and later rows. Search
    // for priority work up to the first failure, retry or outstanding claim.
    const frontier = rows.find(row => !row.awaitingMaterialization &&
      (isSteerRow(row) || blocksNewSteer(row)));
    const steer = (frontier?.state === "pending" || frontier?.state === "retry_wait") &&
      isResolvedSteer(frontier) ? frontier : undefined;
    // Only another Steer can pass one already awaiting materialization.
    const head = blocked ?? steer ?? rows.find(row => row.awaitingMaterialization) ?? rows[0];
    return {
      head,
      blocksAdmission: rows.some(blocksNewSteer),
      hasSteer: rows.some(isSteerRow),
    };
  }

  /** Transfer the existing admission, including its frozen task contexts.
   * Never expose the row as pending, even briefly, or consume another draft. */
  retainUnsentFirstInput(scope: RequestScope, attempt: ConversationCreationAttemptRecord): void {
    if (!this.database.inTransaction || attempt.tenantId !== scope.tenantId ||
        attempt.ownerPrincipalId !== scope.principalId || attempt.sourceKind !== "composer" ||
        attempt.phase !== "aborted_unpersisted" || attempt.acceptedAt !== null) {
      throw new Error("invalid_unsent_first_input");
    }
    const threadId = attempt.applicationThreadId;
    const id = randomUUID();
    this.#attachments.replaceOwnerLinks(scope, { kind: "queue", threadId, queuedInputId: id },
      attempt.initialAttachments.map(({ id }) => id));
    // The first input owns the first sequence in a newly bound thread.
    prepareCached(this.database, `
      INSERT INTO queued_inputs(
        tenant_id, owner_principal_id, id, application_thread_id, sequence, mutation_id,
        text, selected_skill_id, context_excerpts_json, task_contexts_json, has_thread_reference_body,
        is_user_input, resolved_delivery_mode, state, failure_reason, diagnostic, created_at, resolved_at
      ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 1, 'submit', 'failed', 'not_sent', ?, ?, ?)
    `).run(scope.tenantId, scope.principalId, id, threadId, attempt.mutationId,
      attempt.initialInputText, attempt.initialSkillId, serializeContextExcerpts(attempt.initialContextExcerpts),
      serializeTaskContexts(attempt.initialTaskContexts), attempt.hasThreadReferenceBody ?? 0,
      attempt.diagnostic, attempt.preparedAt, attempt.reconciledAt);
  }

  enqueue(
    scope: RequestScope,
    applicationThreadId: string,
    input: {
      readonly id?: string;
      readonly mutationId: string;
      readonly text: string;
      readonly origin?: ClientOrigin;
      readonly selectedSkillId?: string;
      readonly contextExcerpts: readonly ContextExcerpt[];
      readonly attachmentIds: readonly string[];
      readonly taskReferences: readonly ComposerTaskReference[];
      readonly source:
        | ({
            readonly kind: "composer";
            readonly voiceRecording?: true;
            readonly expectedDeliveryPreferenceRevision?: number;
            readonly expectedThreadRevision: number;
            readonly expectedDraftRevision: number;
          } & (
            | {
                readonly requestedDeliveryMode: "submit" | "queue";
                readonly resolvedDeliveryMode: "submit" | "queue";
              }
            | {
                readonly requestedDeliveryMode: "submit" | "steer";
                readonly requestedSteerTarget?: SteerTarget;
                readonly resolvedDeliveryMode: "steer";
                readonly resolvedSteerTarget: SteerTarget;
              }
            | {
                readonly requestedDeliveryMode: "steer";
                readonly requestedSteerTarget: SteerTarget;
                readonly resolvedDeliveryMode: "submit" | "queue";
              }
          ))
        | {
            readonly kind: "direct_input";
            readonly inputOrigin?: RealtimeVoiceInputOrigin;
            readonly resolvedDeliveryMode: "submit" | "queue" | "steer";
            readonly resolvedSteerTarget?: SteerTarget;
            readonly expectedThreadRevision: number;
          }
        | {
            /** Ordinary user input admitted independently of the composer. */
            readonly kind: "question_response";
            // Question replies have server-resolved delivery intent but no
            // composer mutation or draft revision to consume.
            readonly inputOrigin: Extract<
              DeliveryInputOrigin,
              { kind: "question_response" }
            >;
            readonly resolvedDeliveryMode: "submit" | "queue" | "steer";
            readonly resolvedSteerTarget?: SteerTarget;
            readonly expectedThreadRevision: number;
          }
        | {
            /** Reviewed page text with immutable, server-authorized provenance. */
            readonly kind: "page_response";
            readonly inputOrigin: Extract<DeliveryInputOrigin, { kind: "page_response" }>;
            readonly resolvedDeliveryMode: "submit" | "queue";
            readonly expectedThreadRevision: number;
          }
        | {
            readonly kind: "thread_notification";
            readonly inputOrigin: Extract<DeliveryInputOrigin, { kind: "thread_notification" }>;
            readonly expectedThreadRevision: number;
            readonly resolvedDeliveryMode: "submit" | "queue" | "steer";
            readonly resolvedSteerTarget?: SteerTarget;
          }
        | {
            /** A new ordinary Send after one confirmed failed model run. */
            readonly kind: "automatic_retry";
            readonly routedPolicy?: { readonly quiet: boolean };
            readonly expectedThreadRevision: number;
            readonly sourceFailureIdentity: string;
            readonly executionSource: ConversationSubmissionSource;
          }
        | {
            readonly kind: "automation";
            readonly claimToken: string;
            readonly automationId: string;
            readonly automationRunId: string;
          }
        | {
            readonly kind: "agent_control";
            readonly resolvedDeliveryMode: "submit" | "queue" | "steer";
            readonly resolvedSteerTarget?: SteerTarget;
            readonly expectedThreadRevision: number;
            readonly initiatingAgentThreadId: string;
            readonly inputOrigin?: Extract<DeliveryInputOrigin, {
              kind: "agent_request" | "agent_question_response";
            }>;
            readonly completionCallback?: {
              readonly id: string;
              readonly callerThreadId: string;
            };
          }
        | {
            readonly kind: "principal_client_control";
            readonly resolvedDeliveryMode: "submit" | "queue" | "steer";
            readonly resolvedSteerTarget?: SteerTarget;
            readonly expectedThreadRevision: number;
            readonly initiatingToolClientId: string;
          }
        | {
            readonly kind: "completion_callback";
            readonly outcome: "completed" | "interrupted" | "failed";
            readonly expectedThreadRevision: number;
            readonly callbackId: string;
            readonly completionIdentity: string;
            readonly sourceThreadLabel: BoundedDisplayText;
            readonly requestedDeliveryMode: "submit" | "queue" | "steer";
            readonly requestedSteerTarget?: SteerTarget;
            readonly resolvedDeliveryMode: "submit" | "queue" | "steer";
            readonly resolvedSteerTarget?: SteerTarget;
          };
      readonly now: number;
    },
  ): { readonly item: QueuedInputRecord; readonly replayed: boolean } {
    if (input.source.kind === "automatic_retry") {
      const validOrigin = storedAutomaticRetryOriginSchema.safeParse({
        kind: input.source.kind, sourceFailureIdentity: input.source.sourceFailureIdentity,
        expectedThreadRevision: input.source.expectedThreadRevision,
        executionSource: input.source.executionSource, routedPolicy: input.source.routedPolicy,
      }).success;
      if (!validOrigin || input.selectedSkillId != null) {
        throw new DomainError("invalid_transition", "The automatic retry source is invalid.");
      }
    }
    const maximumTextBytes = input.source.kind === "composer" || input.source.kind === "direct_input"
      ? MAXIMUM_THREAD_INPUT_BYTES
      : input.source.kind === "page_response" ? PAGE_RESPONSE_MAX_BYTES : 65_536;
    if (Buffer.byteLength(input.text, "utf8") > maximumTextBytes) {
      throw new DomainError("bad_request", "Queued input exceeds the text byte limit.");
    }
    if (
      input.source.kind === "page_response" &&
      (!pageResponseOriginSchema.safeParse(input.source.inputOrigin).success || input.selectedSkillId != null)
    ) {
      throw new DomainError("bad_request", "Page responses require page provenance and cannot invoke a selected skill.");
    }
    const inputOrigin = input.source.kind === "automatic_retry"
      ? { kind: "automatic_retry" as const }
      : "inputOrigin" in input.source && input.source.inputOrigin
        ? deliveryInputOriginSchema.parse(input.source.inputOrigin)
        : null;
    if (
      (inputOrigin?.kind === "agent_request" || inputOrigin?.kind === "agent_question_response") &&
      (input.source.kind !== "agent_control" ||
        input.source.initiatingAgentThreadId !== inputOrigin.sourceThreadId ||
        inputOrigin.sourceThreadId === applicationThreadId ||
        input.selectedSkillId != null ||
        (inputOrigin.kind === "agent_question_response") !== !!input.source.completionCallback)
    ) {
      throw new DomainError("invalid_transition", "Delegated input requires a matching source and callback policy.");
    }
    if (inputOrigin?.kind === "realtime_voice" && inputOrigin.requestId !== input.mutationId) {
      throw new DomainError("bad_request", "Realtime voice provenance must match the input operation.");
    }
    if (
      input.source.kind !== "composer" &&
      (input.contextExcerpts.length > 0 ||
        input.attachmentIds.length > 0 ||
        input.taskReferences.length > 0)
    ) {
      throw new DomainError(
        "invalid_transition",
        input.source.kind === "automation"
          ? "Automation queue inputs cannot contain interactive composer context."
          : "Non-composer queue inputs cannot contain interactive composer context.",
      );
    }
    if (
      !hasDeliverableComposerInput({
        ...input,
        attachments: input.attachmentIds,
        taskReferences: input.taskReferences,
      })
    ) {
      throw new DomainError("invalid_transition", "Queued input is empty.");
    }
    const source = input.source.kind === "composer" && input.source.voiceRecording
      ? "voice_recording" : input.source.kind;
    const outcome = input.source.kind === "completion_callback" ? input.source.outcome : null;
    return this.database.transaction(() => {
      const replay = this.findByMutationId(
        scope,
        applicationThreadId,
        input.mutationId,
      );
      if (replay) {
        const registeredCallback = this.#callbacks.findForTargetOperation(
          scope,
          applicationThreadId,
          input.mutationId,
        );
        if (
          !this.#matchesAdmission(scope, applicationThreadId, replay.id, source, outcome) ||
          replay.text !== input.text ||
          JSON.stringify(
            replay.inputOrigin?.kind === "agent_message" || replay.inputOrigin?.kind === "agent_result"
              ? null : replay.inputOrigin,
          ) !== JSON.stringify(inputOrigin) ||
          replay.sourceFailureIdentity !== (input.source.kind === "automatic_retry" ? input.source.sourceFailureIdentity : undefined) ||
          replay.sourceThreadRevision !== (input.source.kind === "automatic_retry" ? input.source.expectedThreadRevision : undefined) ||
          replay.automaticRetryRoutedPolicy?.quiet !== (input.source.kind === "automatic_retry" ? input.source.routedPolicy?.quiet : undefined) ||
          JSON.stringify(replay.automaticRetryExecutionSource) !== JSON.stringify(input.source.kind === "automatic_retry"
            ? storedAutomaticRetryOriginSchema.shape.executionSource.parse(input.source.executionSource) : undefined) ||
          replay.selectedSkillId !== (input.selectedSkillId ?? null) ||
          !sameContextExcerpts(replay.contextExcerpts, input.contextExcerpts) ||
          replay.attachments.map(({ id }) => id).join("\0") !==
            input.attachmentIds.join("\0") ||
          replay.taskContexts.map(({ id }) => id).join("\0") !==
            input.taskReferences.map(({ taskId }) => taskId).join("\0") ||
          replay.retryOfId !== null ||
          replay.triggerKind !==
            (input.source.kind === "automation" ? "automation" : "user") ||
          replay.sourceAutomationId !==
            (input.source.kind === "automation"
              ? input.source.automationId
              : null) ||
          replay.sourceAutomationRunId !==
            (input.source.kind === "automation"
              ? input.source.automationRunId
              : null) ||
          replay.initiatingAgentThreadId !==
            (input.source.kind === "agent_control"
              ? input.source.initiatingAgentThreadId
              : null) ||
          replay.initiatingToolClientId !==
            (input.source.kind === "principal_client_control"
              ? input.source.initiatingToolClientId
              : null) ||
          replay.completionCallbackId !==
            (input.source.kind === "completion_callback"
              ? input.source.callbackId
              : null) ||
          replay.requestedDeliveryMode !==
            (input.source.kind === "composer" ||
            input.source.kind === "completion_callback"
              ? input.source.requestedDeliveryMode
              : null) ||
          JSON.stringify(replay.requestedSteerTarget) !== JSON.stringify(
            ((input.source.kind === "composer" ||
              input.source.kind === "completion_callback") &&
            input.source.requestedDeliveryMode === "steer"
              ? (input.source.requestedSteerTarget ?? null)
              : null)) ||
          replay.requestedThreadRevision !==
            (input.source.kind === "composer"
              ? input.source.expectedThreadRevision
              : null) ||
          replay.requestedDraftRevision !==
            (input.source.kind === "composer"
              ? input.source.expectedDraftRevision
              : null) ||
          (input.source.kind === "automatic_retry" &&
            (replay.resolvedDeliveryMode !== "submit" || replay.isUserInput !== 0)) ||
          (input.source.kind === "agent_control" &&
          input.source.completionCallback !== undefined
            ? registeredCallback?.id !== input.source.completionCallback.id ||
              registeredCallback.callerThreadId !==
                input.source.completionCallback.callerThreadId
            : registeredCallback !== undefined) ||
          (input.source.kind === "completion_callback" &&
            (JSON.stringify(
              replay.inputOrigin?.kind === "agent_result"
                ? replay.inputOrigin.sourceThreadLabel
                : undefined,
            ) !== JSON.stringify(input.source.sourceThreadLabel) ||
              this.#callbacks.get(scope, input.source.callbackId)
                .completionIdentity !== input.source.completionIdentity))
        ) {
          throw new DomainError(
            "conflict",
            "The queue mutation ID was reused with different input.",
          );
        }
        new DirectInputRepository(this.database).recordOrigin(scope, applicationThreadId, input.mutationId, input.origin);
        return { item: replay, replayed: true };
      }
      if (input.source.kind === "automation") {
        assertAutomationDispatchClaim(this.database, scope, {
          ...input.source, mutationId: input.mutationId, targetThreadId: applicationThreadId,
        });
      }
      if (input.source.kind === "completion_callback") {
        const existing = this.#callbacks.reuseTurnDelivery(scope, applicationThreadId, input.source.callbackId,
          input.source.completionIdentity, input.now);
        if (existing !== undefined) return { item: this.get(scope, applicationThreadId, existing), replayed: true };
      }
      const threadRevision = this.#boundThreadRevision(
        scope,
        applicationThreadId,
      );
      if (input.source.kind !== "automation" && threadRevision !== input.source.expectedThreadRevision) {
        throw new DomainError(
          "conflict",
          "The thread changed before the input could be queued.",
        );
      }
      if (
        input.source.kind === "agent_control" &&
        input.source.completionCallback !== undefined
      ) {
        if (
          input.source.completionCallback.callerThreadId !==
          input.source.initiatingAgentThreadId
        ) {
          throw new DomainError(
            "conflict",
            "The callback caller does not match the initiating agent thread.",
          );
        }
        this.#callbacks.register(scope, {
          id: input.source.completionCallback.id,
          callerThreadId: input.source.completionCallback.callerThreadId,
          targetThreadId: applicationThreadId,
          targetOperationId: input.mutationId,
          registeredAt: input.now,
        });
      }
      if (input.source.kind === "completion_callback") {
        const callback = this.#callbacks.get(scope, input.source.callbackId);
        if (
          callback.state !== "registered" ||
          callback.callerThreadId !== applicationThreadId ||
          callback.completionIdentity !== null
        ) {
          throw new DomainError(
            "invalid_transition",
            "The completion callback is not available for queue materialization.",
          );
        }
      }
      if (input.source.kind === "composer") {
        if (input.source.expectedDeliveryPreferenceRevision !== undefined) {
          const preference = prepareCached(this.database, `
            SELECT delivery_mode_revision AS revision FROM thread_principal_state
            WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
          `).get(scope.tenantId, scope.principalId, applicationThreadId) as {revision: number} | undefined;
          if (preference?.revision !== input.source.expectedDeliveryPreferenceRevision) {
            throw new DomainError("conflict", "The thread delivery preference changed before admission.");
          }
        }
        const draft = prepareCached(this.database,
            `
              SELECT text, selected_skill_id AS selectedSkillId,
                context_excerpts_json AS contextExcerptsJson,
                task_references_json AS taskReferencesJson, revision
              FROM thread_drafts
              WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
            `,
          )
          .get(scope.tenantId, scope.principalId, applicationThreadId) as
          | {
              text: string;
              selectedSkillId: string | null;
              contextExcerptsJson: string;
              taskReferencesJson: string;
              revision: number;
            }
          | undefined;
        if (
          !draft ||
          draft.revision !== input.source.expectedDraftRevision ||
          draft.text !== input.text ||
          draft.selectedSkillId !== (input.selectedSkillId ?? null) ||
          !sameContextExcerpts(
            parseStoredContextExcerpts(draft.contextExcerptsJson),
            input.contextExcerpts,
          ) ||
          draft.taskReferencesJson !==
            serializeTaskReferences(input.taskReferences) ||
          this.#attachments
            .descriptorsForOwner(scope, {
              kind: "draft",
              threadId: applicationThreadId,
            })
            .map(({ id }) => id)
            .join("\0") !== input.attachmentIds.join("\0")
        ) {
          throw new DomainError(
            "draft_revision_conflict",
            "The composer draft changed before it could be queued.",
          );
        }
      }
      const taskContexts = materializeTaskReferences(
        this.database,
        scope,
        input.taskReferences,
      );
      assertMaterializedComposerBytes({
        text: input.text,
        contextExcerpts: input.contextExcerpts,
        taskContexts,
      });
      this.#assertActiveCapacity(scope, applicationThreadId, input.source.kind === "automation");
      if ("resolvedDeliveryMode" in input.source && input.source.resolvedDeliveryMode === "steer") {
        if (this.hasSteerBlockingInput(scope, applicationThreadId)) {
          throw new SteerBlockedByEarlierInputError(
            "Wait for the pending delivery or resolve the failed input before steering.",
          );
        }
      }
      const sequence = this.#nextSequence(scope, applicationThreadId);
      const id = input.id ?? randomUUID();
      const isUserInput = input.source.kind === "composer" || input.source.kind === "direct_input" ||
        input.source.kind === "question_response" || input.source.kind === "page_response";
      this.#attachments.replaceOwnerLinks(
        scope,
        { kind: "queue", threadId: applicationThreadId, queuedInputId: id },
        input.attachmentIds,
      );
      prepareCached(this.database,
          `
            INSERT INTO queued_inputs(
              tenant_id, owner_principal_id, id, application_thread_id,
              sequence, mutation_id, text, selected_skill_id,
              context_excerpts_json, task_contexts_json, trigger_kind,
              source_automation_id, source_automation_run_id,
              initiating_agent_thread_id, initiating_tool_client_id,
              completion_callback_id, input_origin_json,
              requested_delivery_mode,
              requested_steer_target_json,
              resolved_delivery_mode, resolved_steer_target_json,
              requested_thread_revision, requested_draft_revision,
              state, created_at
              , is_user_input, has_thread_reference_body, admission_source, callback_outcome
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)
          `,
        )
        .run(
          scope.tenantId,
          scope.principalId,
          id,
          applicationThreadId,
          sequence,
          input.mutationId,
          input.text,
          input.selectedSkillId ?? null,
          serializeContextExcerpts(input.contextExcerpts),
          serializeTaskContexts(taskContexts),
          input.source.kind === "automation" ? "automation" : "user",
          input.source.kind === "automation" ? input.source.automationId : null,
          input.source.kind === "automation"
            ? input.source.automationRunId
            : null,
          input.source.kind === "agent_control"
            ? input.source.initiatingAgentThreadId
            : null,
          input.source.kind === "principal_client_control"
            ? input.source.initiatingToolClientId
            : null,
          input.source.kind === "completion_callback"
            ? input.source.callbackId
            : null,
          input.source.kind === "automatic_retry"
            ? JSON.stringify(storedAutomaticRetryOriginSchema.parse({ kind: "automatic_retry",
              sourceFailureIdentity: input.source.sourceFailureIdentity, expectedThreadRevision: input.source.expectedThreadRevision,
              executionSource: input.source.executionSource, routedPolicy: input.source.routedPolicy }))
            : inputOrigin ? JSON.stringify(inputOrigin) : null,
          input.source.kind === "composer" ||
            input.source.kind === "completion_callback"
            ? input.source.requestedDeliveryMode === "steer"
              ? "queue"
              : input.source.requestedDeliveryMode
            : null,
          (input.source.kind === "composer" ||
            input.source.kind === "completion_callback") &&
            input.source.requestedDeliveryMode === "steer"
            ? JSON.stringify(steerTargetSchema.parse(input.source.requestedSteerTarget))
            : null,
          "resolvedDeliveryMode" in input.source
            ? input.source.resolvedDeliveryMode
            : input.source.kind === "automatic_retry" ? "submit" : "queue",
          "resolvedSteerTarget" in input.source && input.source.resolvedDeliveryMode === "steer"
            ? JSON.stringify(steerTargetSchema.parse(input.source.resolvedSteerTarget))
            : null,
          input.source.kind === "composer"
            ? input.source.expectedThreadRevision
            : null,
          input.source.kind === "composer"
            ? input.source.expectedDraftRevision
            : null,
          input.now,
          isUserInput ? 1 : 0,
          input.source.kind === "composer" && hasInlineThreadReferenceBody(input.text) ? 1 : 0,
          source,
          outcome,
        );
      if (isUserInput) new UserInputRevisionRepository(this.database).advance(scope, applicationThreadId);
      new DirectInputRepository(this.database).recordOrigin(scope, applicationThreadId, input.mutationId, input.origin);
      if (input.source.kind === "completion_callback") {
        this.#callbacks.markMaterialized(scope, input.source.callbackId, {
          queuedInputId: id,
          completionIdentity: input.source.completionIdentity,
          sourceThreadLabel: input.source.sourceThreadLabel,
          materializedAt: input.now,
        });
      }
      const advanced = prepareCached(this.database,
          `
            UPDATE application_threads
            SET revision = revision + 1, last_activity_at = ?, updated_at = ?
            WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
              AND backing_state = 'bound' AND revision = ?
          `,
        )
        .run(
          input.now,
          input.now,
          scope.tenantId,
          scope.principalId,
          applicationThreadId,
          threadRevision,
        );
      if (advanced.changes !== 1) {
        throw new DomainError(
          "conflict",
          "The thread changed while the input was being queued.",
        );
      }
      if (input.source.kind === "composer") {
        this.#attachments.replaceOwnerLinks(
          scope,
          { kind: "draft", threadId: applicationThreadId },
          [],
        );
        const cleared = prepareCached(this.database,
            `
              UPDATE thread_drafts
              SET text = '', selected_skill_id = NULL,
                context_excerpts_json = '[]', task_references_json = '[]',
                updated_at = ?,
                revision = revision + 1
              WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
                AND revision = ? AND text = ? AND selected_skill_id IS ?
                AND context_excerpts_json = ? AND task_references_json = ?
            `,
          )
          .run(
            input.now,
            scope.tenantId,
            scope.principalId,
            applicationThreadId,
            input.source.expectedDraftRevision,
            input.text,
            input.selectedSkillId ?? null,
            serializeContextExcerpts(input.contextExcerpts),
            serializeTaskReferences(input.taskReferences),
          );
        if (cleared.changes !== 1) {
          throw new DomainError(
            "draft_revision_conflict",
            "The composer draft changed while the input was being queued.",
          );
        }
      }
      if (!("resolvedDeliveryMode" in input.source) || input.source.resolvedDeliveryMode !== "steer") {
        supersedeTurnAction(this.database, scope, applicationThreadId, "new input");
      }
      activateParkedOrSettledThread(
        this.database,
        scope,
        applicationThreadId,
        input.now,
      );
      return {
        item: this.get(scope, applicationThreadId, id),
        replayed: false,
      };
    })();
  }

  claimHead(
    scope: RequestScope,
    applicationThreadId: string,
    retryAnchor: string,
    now: number,
    immediateInputId?: string,
  ): QueuedInputRecord | undefined {
    if (immediateInputId !== undefined && !this.database.inTransaction) {
      throw new Error("immediate_submit_requires_admission_transaction");
    }
    return this.database.transaction(() => {
      if (new QueuePauseRepository(this.database).isHeld(scope, applicationThreadId)) return undefined;
      const { head } = this.#dispatchOrder(scope, applicationThreadId);
      if (
        !head ||
        (head.state !== "pending" && head.state !== "retry_wait") ||
        (immediateInputId !== undefined &&
          (head.id !== immediateInputId || head.state !== "pending" || head.resolvedDeliveryMode !== "submit")) ||
        head.resolvedDeliveryMode === "steer" ||
        (head.state === "retry_wait" &&
          (head.nextAttemptAt === null || head.nextAttemptAt > now))
      ) {
        return undefined;
      }
      const batch = immediateInputId === undefined && head.state === "pending"
        ? combineQueuedInputs(this.database, scope, applicationThreadId, head.id, now)
        : undefined;
      const deliveryId = batch?.id ?? head.id;
      const changed = prepareCached(this.database,
          `
            UPDATE queued_inputs
            SET state = 'dispatching', dispatch_started_at = ?,
              next_attempt_at = NULL, diagnostic = NULL,
              reconciliation_token = mutation_id, retry_anchor = ?,
              delivery_mode = 'submit', prior_claim = 'submit', immediate_submit_only = ?
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND application_thread_id = ? AND id = ? AND state = ?
              AND (
                resolved_delivery_mode <> 'steer'
              )
              AND EXISTS (
                SELECT 1
                FROM thread_principal_state AS inventory
                WHERE inventory.tenant_id = queued_inputs.tenant_id
                  AND inventory.principal_id = queued_inputs.owner_principal_id
                  AND inventory.thread_id = queued_inputs.application_thread_id
                  AND inventory.inventory_state <> 'archived'
              )
          `,
        )
        .run(
          now,
          retryAnchor,
          immediateInputId === undefined ? 0 : 1,
          scope.tenantId,
          scope.principalId,
          applicationThreadId,
          deliveryId,
          head.state,
        );
      if (changed.changes !== 1) {
        if (batch) throw new DomainError("conflict", "The batch could not be claimed.");
        return undefined;
      }
      this.#touchThread(scope, applicationThreadId, now, false);
      return this.get(scope, applicationThreadId, deliveryId);
    })();
  }

  /** Oldest active input in admission order, irrespective of dispatch priority. */
  findActiveHead(scope: RequestScope, applicationThreadId: string): QueuedInputRecord | undefined {
    const row = prepareCached(this.database,
        `
          SELECT ${columns}
          FROM queued_inputs
          WHERE tenant_id = ? AND owner_principal_id = ?
            AND application_thread_id = ?
            AND (
              state IN ('pending', 'retry_wait', 'dispatching', 'uncertain')
              OR (state = 'failed' AND failure_acknowledged_at IS NULL)
            )
          ORDER BY sequence
          LIMIT 1
        `,
      )
      .get(scope.tenantId, scope.principalId, applicationThreadId) as QueuedInputRow | undefined;
    return row ? this.#hydrate(scope, row) : undefined;
  }

  markAccepted(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    input: {
      readonly expectedState: "dispatching" | "uncertain";
      readonly acceptedAt: number;
      readonly backendCorrelation?: string;
    },
  ): QueuedInputRecord {
    return this.database.transaction(() => {
      const item = this.get(scope, applicationThreadId, id);
      if (item.state !== input.expectedState) {
        throw new DomainError(
          "invalid_transition",
          "The queued input is not awaiting acceptance.",
        );
      }
      this.#completion.recordAccepted(scope, applicationThreadId, {
        operationId: item.mutationId,
        acceptedAt: input.acceptedAt,
        backendCorrelation: input.backendCorrelation,
        attachmentIds: item.attachments.map(({ id }) => id),
      });
      const changed = prepareCached(this.database,
          `
            UPDATE queued_inputs
            SET state = 'accepted', accepted_at = ?, resolved_at = ?,
              reconciliation_token = NULL,
              retry_anchor = NULL,
              delivery_mode = NULL,
              backend_correlation = coalesce(?, backend_correlation),
              diagnostic = NULL
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND application_thread_id = ? AND id = ? AND state = ?
              AND delivery_mode = 'submit'
          `,
        )
        .run(
          input.acceptedAt,
          input.acceptedAt,
          input.backendCorrelation ?? null,
          scope.tenantId,
          scope.principalId,
          applicationThreadId,
          id,
          input.expectedState,
        );
      if (changed.changes !== 1) {
        throw new DomainError(
          "invalid_transition",
          "The queued input changed while acceptance was recorded.",
        );
      }
      this.#touchThread(scope, applicationThreadId, input.acceptedAt, true);
      const accepted = this.get(scope, applicationThreadId, id);
      resetModelFailureRetryOnAcceptance(this.database, scope, applicationThreadId, accepted);
      return accepted;
    })();
  }

  markUncertain(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    input: {
      readonly now: number;
      readonly reconciliationToken?: string;
      readonly backendCorrelation?: string;
      readonly diagnostic: string;
    },
  ): QueuedInputRecord {
    return this.database.transaction(() => {
      const changed = prepareCached(this.database,
          `
            UPDATE queued_inputs
            SET state = 'uncertain',
              reconciliation_token = coalesce(?, reconciliation_token),
              backend_correlation = coalesce(?, backend_correlation),
              diagnostic = ?
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND application_thread_id = ? AND id = ?
              AND state = 'dispatching' AND delivery_mode = 'submit'
          `,
        )
        .run(
          input.reconciliationToken ?? null,
          input.backendCorrelation ?? null,
          input.diagnostic,
          scope.tenantId,
          scope.principalId,
          applicationThreadId,
          id,
        );
      if (changed.changes !== 1) {
        throw new DomainError(
          "invalid_transition",
          "Only a dispatching queued input can become uncertain.",
        );
      }
      this.#touchThread(scope, applicationThreadId, input.now, false);
      return this.get(scope, applicationThreadId, id);
    })();
  }

  handleInvalidState(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    input: {
      readonly now: number;
      readonly diagnostic: string;
      readonly retryPolicy: QueueRetryPolicy;
      /** Stop won the fence before the provider call. No attempt was made. */
      readonly pausedBeforeDispatch?: boolean;
    },
  ): QueuedInputRecord {
    return this.database.transaction(() => {
      const item = this.get(scope, applicationThreadId, id);
      if (item.state !== "dispatching" || item.deliveryMode !== "submit") {
        throw new DomainError(
          "invalid_transition",
          "Only a dispatching queued input can be requeued.",
        );
      }
      if (item.immediateSubmitOnly) {
        return this.#markFailed(scope, applicationThreadId, item, "dispatching", input.diagnostic, input.now,
          "not_accepted", "not_sent");
      }
      if (input.pausedBeforeDispatch || item.invalidStateRequeues === 0) {
        prepareCached(this.database,
            `
              UPDATE queued_inputs
              SET state = 'pending', dispatch_started_at = NULL,
                reconciliation_token = NULL,
                retry_anchor = NULL,
                delivery_mode = NULL,
                invalid_state_requeues = ?, diagnostic = ?
              WHERE tenant_id = ? AND owner_principal_id = ?
                AND application_thread_id = ? AND id = ?
                AND state = 'dispatching' AND delivery_mode = 'submit'
                AND invalid_state_requeues = ?
            `,
          )
          .run(
            input.pausedBeforeDispatch ? item.invalidStateRequeues : 1,
            input.diagnostic,
            scope.tenantId,
            scope.principalId,
            applicationThreadId,
            id,
            item.invalidStateRequeues,
          );
        this.#touchThread(scope, applicationThreadId, input.now, false);
        return this.get(scope, applicationThreadId, id);
      }
      return this.#scheduleRetryOrFail(
        scope,
        applicationThreadId,
        item,
        input.now,
        input.diagnostic,
        input.retryPolicy,
        "dispatching",
      );
    })();
  }

  handleCleanFailure(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    input: {
      readonly expectedState: "dispatching" | "uncertain";
      readonly retryable: boolean;
      readonly diagnostic: string;
      readonly failureReason?: "not_sent";
      /** A provider-confirmed withdrawal still fences later inputs. */
      readonly withdrawn?: true;
      readonly now: number;
      readonly retryPolicy: QueueRetryPolicy;
    },
  ): QueuedInputRecord {
    return this.database.transaction(() => {
      const item = this.get(scope, applicationThreadId, id);
      if (
        item.state !== input.expectedState ||
        item.deliveryMode !== "submit"
      ) {
        throw new DomainError(
          "invalid_transition",
          "The queued input is not in the expected delivery state.",
        );
      }
      // Recovery and provider archive probes use the same failure transition.
      // A proven-unused immediate claim never returns to background dispatch.
      if (item.immediateSubmitOnly) {
        return this.#markFailed(scope, applicationThreadId, item, input.expectedState, input.diagnostic, input.now,
          "not_accepted", "not_sent");
      }
      if (!input.retryable || input.withdrawn) {
        return this.#markFailed(
          scope,
          applicationThreadId,
          item,
          input.expectedState,
          input.diagnostic,
          input.now,
          input.withdrawn ? "withdrawn" : "not_accepted",
          input.failureReason,
        );
      }
      return this.#scheduleRetryOrFail(
        scope,
        applicationThreadId,
        item,
        input.now,
        input.diagnostic,
        input.retryPolicy,
        input.expectedState,
      );
    })();
  }

  cancelIdempotently(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    input: {
      readonly mutationId: string;
      readonly expectedThreadRevision: number;
      readonly now: number;
    },
  ): { readonly item: QueuedInputRecord; readonly replayed: boolean } {
    const requestFingerprint = cancellationFingerprint(applicationThreadId, id);
    return this.database.transaction(() => {
      const replayRow = prepareCached(this.database,
          `
            SELECT ${columns}
            FROM queued_inputs
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND application_thread_id = ?
              AND cancellation_mutation_id = ?
          `,
        )
        .get(
          scope.tenantId,
          scope.principalId,
          applicationThreadId,
          input.mutationId,
        ) as QueuedInputRow | undefined;
      if (replayRow) {
        const replay = this.#hydrate(scope, replayRow);
        if (
          replay.id !== id ||
          replay.cancellationRequestFingerprint !== requestFingerprint
        ) {
          throw new DomainError(
            "conflict",
            "The cancellation mutation ID is already used for another queued input.",
          );
        }
        return { item: replay, replayed: true };
      }
      if (
        this.#boundThreadRevision(scope, applicationThreadId) !==
        input.expectedThreadRevision
      ) {
        throw new DomainError(
          "conflict",
          "The thread changed before the queued input could be cancelled.",
        );
      }
      const current = this.get(scope, applicationThreadId, id);
      if (!hasManualUserInput(current) || (current.state === "failed" && hasAgentResult(current))) {
        throw new DomainError(
          "invalid_transition",
          "Only browser-origin user queued input can be cancelled.",
        );
      }
      const changed = prepareCached(this.database,
          `
            UPDATE queued_inputs
            SET state = 'cancelled', resolved_at = ?, next_attempt_at = NULL,
              non_blocking_failure = 0, diagnostic = NULL, cancellation_mutation_id = ?,
              cancellation_request_fingerprint = ?
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND application_thread_id = ? AND id = ?
              AND is_user_input = 1
              AND state IN ('pending', 'retry_wait', 'failed')
              AND (state <> 'failed' OR failure_acknowledged_at IS NULL)
          `,
        )
        .run(
          input.now,
          input.mutationId,
          requestFingerprint,
          scope.tenantId,
          scope.principalId,
          applicationThreadId,
          id,
        );
      if (changed.changes !== 1) {
        throw new DomainError(
          "invalid_transition",
          "Only pending, retry-scheduled, or unacknowledged failed queued input can be cancelled.",
        );
      }
      this.#touchThread(scope, applicationThreadId, input.now, false);
      const cancelled = this.get(scope, applicationThreadId, id);
      this.#releaseUnacceptedCallback(scope, applicationThreadId, cancelled, input.now);
      return { item: cancelled, replayed: false };
    })();
  }

  restoreIdempotently(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    input: {
      readonly mutationId: string;
      readonly expectedThreadRevision: number;
      readonly expectedDraftRevision: number;
      readonly now: number;
    },
  ): {
    readonly item: QueuedInputRecord;
    readonly draft: RestoredDraft;
    readonly replayed: boolean;
  } {
    const requestFingerprint = restorationFingerprint(
      applicationThreadId,
      id,
      input.expectedThreadRevision,
      input.expectedDraftRevision,
    );
    return this.database
      .transaction(() => {
        const existingReceipt = prepareCached(this.database,
            `
            SELECT thread_id AS threadId, operation_kind AS operationKind,
              request_fingerprint AS requestFingerprint,
              result_json AS resultJson
            FROM mutation_receipts
            WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?
          `,
          )
          .get(scope.tenantId, scope.principalId, input.mutationId) as
          | {
              threadId: string;
              operationKind: string;
              requestFingerprint: string;
              resultJson: string;
            }
          | undefined;
        if (existingReceipt) {
          if (
            existingReceipt.threadId !== applicationThreadId ||
            existingReceipt.operationKind !== "restore_queued_input" ||
            existingReceipt.requestFingerprint !== requestFingerprint
          ) {
            throw new DomainError(
              "conflict",
              "The mutation ID is already used by another operation.",
            );
          }
          let result: unknown;
          try {
            result = JSON.parse(existingReceipt.resultJson);
          } catch {
            throw new DomainError(
              "conflict",
              "The queued-input restoration receipt is invalid.",
            );
          }
          if (
            typeof result !== "object" ||
            result === null ||
            (result as { version?: unknown }).version !== 1 ||
            (result as { queuedInputId?: unknown }).queuedInputId !== id
          ) {
            throw new DomainError(
              "conflict",
              "The queued-input restoration receipt is invalid.",
            );
          }
          return {
            item: this.get(scope, applicationThreadId, id),
            draft: this.#getDraft(scope, applicationThreadId),
            replayed: true,
          };
        }
        const cancellationReuse = prepareCached(this.database,
            `
            SELECT 1
            FROM queued_inputs
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND cancellation_mutation_id = ?
          `,
          )
          .get(scope.tenantId, scope.principalId, input.mutationId);
        if (cancellationReuse) {
          throw new DomainError(
            "conflict",
            "The mutation ID is already used by another operation.",
          );
        }
        if (
          this.#boundThreadRevision(scope, applicationThreadId) !==
          input.expectedThreadRevision
        ) {
          throw new DomainError(
            "conflict",
            "The thread changed before the queued input could be restored.",
          );
        }
        const item = this.get(scope, applicationThreadId, id);
        if (item.inputOrigin?.kind === "automatic_retry" || item.inputOrigin?.kind === "thread_notification") {
          throw new DomainError("invalid_transition", "This application-generated input cannot replace the composer draft.");
        }
        if (!hasManualUserInput(item) || hasAgentResult(item)) {
          throw new DomainError(
            "invalid_transition",
            "Only browser-origin user queued input can be restored.",
          );
        }
        if (item.inputOrigin?.kind === "page_response") {
          throw new DomainError("invalid_transition", "Page responses cannot be restored to the composer. Copy the text or retry the response.");
        }
        if (
          item.state !== "pending" &&
          item.state !== "retry_wait" &&
          (item.state !== "failed" || item.failureAcknowledgedAt !== null)
        ) {
          throw new DomainError(
            "invalid_transition",
            "Only pending, retry-scheduled, or unacknowledged failed queued input can be restored.",
          );
        }
        const draft = this.#getDraft(scope, applicationThreadId);
        if (draft.revision !== input.expectedDraftRevision) {
          throw new DomainError(
            "draft_revision_conflict",
            "The composer draft changed before the queued input could be restored.",
          );
        }
        if (
          draft.text.length !== 0 ||
          draft.selectedSkillId !== null ||
          draft.contextExcerpts.length !== 0 ||
          draft.attachments.length !== 0 ||
          draft.taskReferences.length !== 0
        ) {
          throw new DomainError(
            "invalid_transition",
            "The composer must be empty before a queued input can be restored.",
          );
        }
        // A raw/direct submission may literally equal a serialized composer body.
        // Preserve that distinction when moving it into the draft's text field.
        const draftText = item.batchMembers ? editableBatchText(item.batchMembers)
          : !item.hasThreadReferenceBody && hasInlineThreadReferenceBody(item.text)
            ? formatInlineThreadReferenceText([item.text])
            : item.text;
        if (draftText !== item.text && composerInputUtf8Bytes({
          text: draftText, contextExcerpts: item.contextExcerpts, taskContexts: item.taskContexts,
        }) > MAXIMUM_THREAD_INPUT_BYTES) {
          throw new DomainError("invalid_transition", "This queued input exceeds the composer size limit when restored as literal text.");
        }
        this.#attachments.replaceOwnerLinks(
          scope,
          { kind: "draft", threadId: applicationThreadId },
          item.attachments.map(({ id: attachmentId }) => attachmentId),
        );
        const taskReferences = taskReferencesFromContexts(item.taskContexts);
        const draftChanged = prepareCached(this.database,
            `
            UPDATE thread_drafts
            SET text = ?, selected_skill_id = ?, context_excerpts_json = ?,
              task_references_json = ?,
              updated_at = ?, revision = revision + 1
            WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
              AND revision = ? AND length(text) = 0
              AND selected_skill_id IS NULL AND context_excerpts_json = '[]'
              AND task_references_json = '[]'
          `,
          )
          .run(
            draftText,
            item.selectedSkillId,
            serializeContextExcerpts(item.contextExcerpts),
            serializeTaskReferences(taskReferences),
            input.now,
            scope.tenantId,
            scope.principalId,
            applicationThreadId,
            input.expectedDraftRevision,
          );
        if (draftChanged.changes !== 1) {
          throw new DomainError(
            "draft_revision_conflict",
            "The composer draft changed while the queued input was restored.",
          );
        }
        const queueChanged = prepareCached(this.database,
            `
            UPDATE queued_inputs
            SET state = 'cancelled', resolved_at = ?, next_attempt_at = NULL,
              non_blocking_failure = 0, diagnostic = 'Restored to composer.'
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND application_thread_id = ? AND id = ?
              AND is_user_input = 1
              AND state IN ('pending', 'retry_wait', 'failed')
              AND (state <> 'failed' OR failure_acknowledged_at IS NULL)
          `,
          )
          .run(
            input.now,
            scope.tenantId,
            scope.principalId,
            applicationThreadId,
            id,
          );
        if (queueChanged.changes !== 1) {
          throw new DomainError(
            "invalid_transition",
            "The queued input changed while it was restored.",
          );
        }
        const threadChanged = prepareCached(this.database,
            `
            UPDATE application_threads
            SET revision = revision + 1, last_activity_at = ?, updated_at = ?
            WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
              AND backing_state = 'bound' AND revision = ?
          `,
          )
          .run(
            input.now,
            input.now,
            scope.tenantId,
            scope.principalId,
            applicationThreadId,
            input.expectedThreadRevision,
          );
        if (threadChanged.changes !== 1) {
          throw new DomainError(
            "conflict",
            "The thread changed while the queued input was restored.",
          );
        }
        const generationChanged = prepareCached(this.database,
            `
            UPDATE principal_generations
            SET inventory_generation = inventory_generation + 1
            WHERE tenant_id = ? AND principal_id = ?
          `,
          )
          .run(scope.tenantId, scope.principalId);
        if (generationChanged.changes !== 1) {
          throw new DomainError(
            "conflict",
            "The principal inventory generation is missing.",
          );
        }
        prepareCached(this.database,
            `
            INSERT INTO mutation_receipts(
              tenant_id, principal_id, thread_id, mutation_id,
              operation_kind, request_fingerprint, result_code, result_json,
              replayable, created_at
            )
            VALUES (?, ?, ?, ?, 'restore_queued_input', ?, 'restored', ?, 1, ?)
          `,
          )
          .run(
            scope.tenantId,
            scope.principalId,
            applicationThreadId,
            input.mutationId,
            requestFingerprint,
            JSON.stringify({ version: 1, queuedInputId: id }),
            input.now,
          );
        return {
          item: this.get(scope, applicationThreadId, id),
          draft: this.#getDraft(scope, applicationThreadId),
          replayed: false,
        };
      })
      .immediate();
  }

  reserveHeadForSteer(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    input: {
      readonly steerOperationId: string;
      /** Present only when dispatching a previously resolved Steer. */
      readonly target?: SteerTarget;
      readonly expectedThreadRevision: number;
      readonly now: number;
    },
  ): QueueSteerReservation {
    return this.database.transaction(() => {
      if (new QueuePauseRepository(this.database).isHeld(scope, applicationThreadId)) {
        throw new SteerBlockedByEarlierInputError("The queue is paused.");
      }
      if (
        this.#boundThreadRevision(scope, applicationThreadId) !==
        input.expectedThreadRevision
      ) {
        throw new DomainError(
          "conflict",
          "The thread changed before the queued input could be steered.",
        );
      }
      const current = this.get(scope, applicationThreadId, id);
      if (current.inputOrigin?.kind === "page_response") {
        throw new DomainError("invalid_transition", "Page responses cannot be steered. They remain queued until the conversation is idle.");
      }
      const resolved = isResolvedSteer(current);
      if (!resolved && current.steerOriginalOperationId !== null) {
        throw new DomainError("invalid_transition", "This input already finished Steer recovery and is waiting for Queue.");
      }
      if (resolved) {
        if (input.steerOperationId !== current.mutationId || !input.target ||
            !isDeepStrictEqual(input.target, current.resolvedSteerTarget)) {
          throw new DomainError("invalid_transition", "The Steer operation or target differs from the admitted input.");
        }
      } else if (input.target !== undefined || current.batchMembers || !hasManualUserInput(current)) {
        throw new DomainError("invalid_transition", "This queued input cannot be steered manually.");
      }
      if (current.state !== "pending" && current.state !== "retry_wait") {
        throw new DomainError(
          "invalid_transition",
          "This queued input is not ready to be steered.",
        );
      }
      if (resolved && current.state === "retry_wait" &&
          (current.nextAttemptAt === null || current.nextAttemptAt > input.now)) {
        // The wall clock can move back while acquiring the conversation.
        throw new SteerBlockedByEarlierInputError("This Steer is still waiting for its retry deadline.");
      }
      const order = this.#dispatchOrder(scope, applicationThreadId);
      if (order.head?.id !== id || (!resolved && order.hasSteer)) {
        throw new SteerBlockedByEarlierInputError("Another queued input must be resolved before steering this input.");
      }
      const batch = resolved && current.state === "pending"
        ? combineQueuedInputs(this.database, scope, applicationThreadId, id, input.now)
        : undefined;
      const deliveryId = batch?.id ?? id;
      const operationId = batch?.mutationId ?? input.steerOperationId;
      const changed = prepareCached(this.database,
          `
            UPDATE queued_inputs
            SET state = 'dispatching', delivery_mode = 'steer',
              prior_claim = ?,
              dispatch_started_at = ?, reconciliation_token = ?,
              retry_anchor = ?, next_attempt_at = NULL, diagnostic = NULL,
              steer_acquisition_retry_count = 0
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND application_thread_id = ? AND id = ? AND state = ?
              AND trigger_kind = 'user'
          `,
        )
        .run(
          resolved ? "steer" : "manual",
          input.now,
          operationId,
          operationId,
          scope.tenantId,
          scope.principalId,
          applicationThreadId,
          deliveryId,
          current.state,
        );
      if (changed.changes !== 1) {
        throw new DomainError("invalid_transition", "The queued input changed before it could be steered.");
      }
      this.#touchThread(scope, applicationThreadId, input.now, false);
      return {
        item: this.get(scope, applicationThreadId, deliveryId),
        priorState: current.state,
        priorNextAttemptAt: current.nextAttemptAt,
        priorDiagnostic: current.diagnostic,
      };
    })();
  }

  resumeUncertainSteer(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    steerOperationId: string,
    now: number,
  ): void {
    this.database.transaction(() => {
      const resumed = prepareCached(this.database, `
        UPDATE queued_inputs SET state = 'dispatching', diagnostic = NULL,
          steer_resend_allowed = 0, steer_queue_allowed = 0
        WHERE tenant_id = ? AND owner_principal_id = ?
          AND application_thread_id = ? AND id = ?
          AND state = 'uncertain' AND delivery_mode = 'steer' AND reconciliation_token = ?
      `).run(scope.tenantId, scope.principalId, applicationThreadId, id, steerOperationId);
      if (resumed.changes !== 1) {
        throw new DomainError("invalid_transition", "The queued input is not awaiting Steer reconciliation.");
      }
      this.#touchThread(scope, applicationThreadId, now, false);
    })();
  }

  markSteerUncertain(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    input: {
      readonly steerOperationId: string;
      readonly backendCorrelation?: string;
      readonly allowResend?: boolean;
      readonly allowQueueIfUnused?: boolean;
      readonly diagnostic: string;
      readonly now: number;
    },
  ): QueuedInputRecord {
    return this.database.transaction(() => {
      const changed = prepareCached(this.database,
          `
            UPDATE queued_inputs
            SET state = 'uncertain',
              steer_unknown_at = coalesce(steer_unknown_at, ?),
              steer_original_operation_id = reconciliation_token,
              steer_resend_allowed = coalesce(steer_resend_allowed, ?),
              steer_queue_allowed = coalesce(steer_queue_allowed, ?),
              backend_correlation = coalesce(?, backend_correlation),
              diagnostic = ?
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND application_thread_id = ? AND id = ?
              AND state = 'dispatching' AND delivery_mode = 'steer'
              AND reconciliation_token = ?
          `,
        )
        .run(
          input.now,
          input.allowResend ? 1 : 0,
          input.allowQueueIfUnused ? 1 : 0,
          input.backendCorrelation ?? null,
          input.diagnostic,
          scope.tenantId,
          scope.principalId,
          applicationThreadId,
          id,
          input.steerOperationId,
        );
      if (changed.changes !== 1) {
        throw new DomainError(
          "invalid_transition",
          "The queued input is not awaiting Steer reconciliation.",
        );
      }
      this.#touchThread(scope, applicationThreadId, input.now, false);
      return this.get(scope, applicationThreadId, id);
    })();
  }

  updateUncertainSteerDiagnostic(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    steerOperationId: string,
    diagnostic: string,
    now: number,
  ): boolean {
    return this.database.transaction(() => {
      const updated = prepareCached(this.database, `
        UPDATE queued_inputs SET diagnostic = ?
        WHERE tenant_id = ? AND owner_principal_id = ?
          AND application_thread_id = ? AND id = ? AND reconciliation_token = ?
          AND state = 'uncertain' AND delivery_mode = 'steer' AND diagnostic IS NOT ?
      `).run(diagnostic, scope.tenantId, scope.principalId, applicationThreadId, id, steerOperationId, diagnostic);
      if (!updated.changes) return false;
      this.#touchThread(scope, applicationThreadId, now, false);
      return true;
    })();
  }

  failPendingRequestedSteer(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    input: {
      readonly diagnostic: string;
      readonly now: number;
    },
  ): QueuedInputRecord {
    return this.database.transaction(() => {
      const changed = prepareCached(this.database,
          `
            UPDATE queued_inputs
            SET state = 'failed', resolved_at = ?, next_attempt_at = NULL,
              diagnostic = ?, failure_reason = 'not_sent',
              failure_acknowledged_at = CASE WHEN json_extract(input_origin_json, '$.kind') = 'agent_request' THEN ? END,
              non_blocking_failure = (completion_callback_id IS NOT NULL OR (batch_size > 1 AND is_user_input = 0))
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND application_thread_id = ? AND id = ?
              AND state IN ('pending', 'retry_wait')
              AND resolved_delivery_mode = 'steer'
              AND dispatch_started_at IS NULL AND delivery_mode IS NULL
              AND reconciliation_token IS NULL
          `,
        )
        .run(
          input.now,
          input.diagnostic,
          input.now,
          scope.tenantId,
          scope.principalId,
          applicationThreadId,
          id,
        );
      if (changed.changes !== 1) {
        throw new DomainError(
          "invalid_transition",
          "The pending Steer intent changed before failure was recorded.",
        );
      }
      this.#touchThread(scope, applicationThreadId, input.now, false);
      const failed = this.get(scope, applicationThreadId, id);
      this.#releaseUnacceptedCallback(scope, applicationThreadId, failed, input.now);
      return failed;
    })();
  }

  /** Acquisition can wait through outages. Only safe adapter failures spend retries. */
  retryUnsentSteer(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    input: {
      readonly reason: "acquisition" | "adapter" | "preparation";
      readonly now: number;
      readonly diagnostic: string;
      readonly policy: QueueRetryPolicy;
      readonly random: () => number;
    },
  ): QueuedInputRecord {
    return this.database.transaction(() => {
      const { now, policy, diagnostic } = input;
      this.#assertRetryPolicy(policy);
      const item = this.get(scope, applicationThreadId, id);
      const acquisition = input.reason === "acquisition";
      // An adapter failure restores a reservation that already passed its deadline.
      // Do not recheck the clock after that attempt has actually happened.
      if (!isResolvedSteer(item) || (item.state !== "pending" && item.state !== "retry_wait") ||
          (acquisition && item.state === "retry_wait" && (item.nextAttemptAt === null || item.nextAttemptAt > now))) {
        throw new DomainError("invalid_transition", "The Steer is no longer eligible for retry.");
      }
      const keepTrying = isAgentResultInput(item) && input.reason === "adapter";
      if (!acquisition && !keepTrying && item.retryCount >= policy.maximumRetries) {
        return this.demotePendingRequestedSteer(scope, applicationThreadId, id, { now });
      }
      // Spread retries from concurrent threads while respecting the configured cap.
      const count = acquisition ? item.steerAcquisitionRetryCount : item.retryCount;
      const delay = retryDelay(policy, count, input.random() * 0.25);
      const changed = prepareCached(this.database, `
        UPDATE queued_inputs SET state = 'retry_wait', retry_count = ?, steer_acquisition_retry_count = ?,
          steer_retry_started_at = ?, next_attempt_at = ?, diagnostic = ?
        WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ?
          AND id = ? AND state = ? AND resolved_delivery_mode = 'steer' AND retry_count = ?
      `).run(acquisition ? item.retryCount : item.retryCount + 1, acquisition ? Math.min(count + 1, 30) : 0,
        now, now + delay, diagnostic, scope.tenantId, scope.principalId, applicationThreadId,
        id, item.state, item.retryCount);
      if (changed.changes !== 1) {
        throw new DomainError("invalid_transition", "The Steer changed before retry was scheduled.");
      }
      this.#touchThread(scope, applicationThreadId, now, false);
      return this.get(scope, applicationThreadId, id);
    })();
  }

  demotePendingRequestedSteer(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    input: { readonly now: number },
  ): QueuedInputRecord {
    return this.database.transaction(() => {
      const changed = prepareCached(this.database,
          `
            UPDATE queued_inputs
            SET state = 'pending', steer_fallback_at = CASE
              WHEN requested_steer_target_json IS NOT NULL THEN ? ELSE NULL END,
              resolved_delivery_mode = 'queue', resolved_steer_target_json = NULL,
              retry_count = 0, steer_acquisition_retry_count = 0, next_attempt_at = NULL, diagnostic = NULL
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND application_thread_id = ? AND id = ?
              AND state IN ('pending', 'retry_wait')
              AND resolved_delivery_mode = 'steer'
          `,
        )
        .run(
          input.now,
          scope.tenantId,
          scope.principalId,
          applicationThreadId,
          id,
        );
      if (changed.changes !== 1) {
        throw new DomainError(
          "invalid_transition",
          "The pending Steer intent changed before fallback was recorded.",
        );
      }
      supersedeTurnAction(this.database, scope, applicationThreadId, "new input queued");
      this.#touchThread(scope, applicationThreadId, input.now, false);
      return this.get(scope, applicationThreadId, id);
    })();
  }

  /** Bring an earlier waiting Steer forward on a new Steer. Bursts share
   * one deadline and cannot bypass the minimum spacing between attempts. */
  nudgeSteer(scope: RequestScope, threadId: string, now: number, cooldown: number): void {
    this.database.transaction(() => {
      const { head } = this.#dispatchOrder(scope, threadId);
      if (head?.state !== "retry_wait" || !isSteerRow(head)) return;
      const result = prepareCached(this.database, `
        UPDATE queued_inputs
        SET next_attempt_at = max(?, coalesce(steer_retry_started_at + ?, 0))
        WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ?
          AND id = ? AND state = 'retry_wait' AND resolved_delivery_mode = 'steer'
          AND next_attempt_at > max(?, coalesce(steer_retry_started_at + ?, 0))
      `).run(now, cooldown, scope.tenantId, scope.principalId, threadId, head.id, now, cooldown);
      if (result.changes) this.#touchThread(scope, threadId, now, false);
    })();
  }

  /** Only the registered alias can resolve a different logical operation. */
  originalSteerId(scope: RequestScope, threadId: string, correlation: string): string {
    const row = prepareCached(this.database, `
      SELECT steer_original_operation_id AS original FROM queued_inputs
      WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ? AND steer_resend_id = ?
    `).get(scope.tenantId, scope.principalId, threadId, correlation) as { original: string } | undefined;
    return row?.original ?? correlation;
  }

  steerRecovery(scope: RequestScope, threadId: string, id: string, operationId: string) {
    return prepareCached(this.database, `
      SELECT coalesce(steer_unknown_at, dispatch_started_at) AS since,
        steer_resend_allowed AS resendAllowed, steer_resend_id AS resendId
      FROM queued_inputs WHERE tenant_id = ? AND owner_principal_id = ?
        AND application_thread_id = ? AND id = ?
        AND ((delivery_mode = 'steer' AND state IN ('uncertain', 'dispatching') AND reconciliation_token = ?)
          OR (state = 'failed' AND non_blocking_failure = 1 AND failure_reason IS NULL
            AND failure_acknowledged_at IS NULL AND steer_original_operation_id = ? AND steer_queue_allowed = 1))
    `).get(scope.tenantId, scope.principalId, threadId, id, operationId, operationId) as
      { since: number; resendAllowed: number | null; resendId: string | null } | undefined;
  }

  reserveSteerResend(scope: RequestScope, threadId: string, id: string, operationId: string, resendId: string): boolean {
    return prepareCached(this.database, `
      UPDATE queued_inputs SET steer_resend_id = ?
      WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ? AND id = ?
        AND state = 'uncertain' AND delivery_mode = 'steer' AND reconciliation_token = ?
        AND steer_resend_allowed = 1 AND steer_resend_id IS NULL
    `).run(resendId, scope.tenantId, scope.principalId, threadId, id, operationId).changes === 1;
  }

  /** The adapter proved every unacknowledged attempt unused on a normally
   * completed turn. Keep the original row, position and callback. A Stop,
   * acknowledgment or dismissal during the evidence read vetoes fallback. */
  queueUnusedSteer(scope: RequestScope, threadId: string, id: string, operationId: string, now: number): boolean {
    return this.database.transaction(() => {
      const changed = prepareCached(this.database, `
        UPDATE queued_inputs SET state = 'pending', delivery_mode = NULL,
          dispatch_started_at = NULL, resolved_at = NULL, reconciliation_token = NULL,
          retry_anchor = NULL, backend_correlation = NULL, diagnostic = NULL,
          retry_count = 0, steer_acquisition_retry_count = 0, next_attempt_at = NULL,
          steer_fallback_at = CASE WHEN requested_steer_target_json IS NOT NULL THEN ? ELSE NULL END,
          resolved_delivery_mode = 'queue', resolved_steer_target_json = NULL,
          non_blocking_failure = 0, steer_resend_allowed = 0, steer_queue_allowed = 0
        WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ? AND id = ?
          AND steer_original_operation_id = ? AND steer_queue_allowed = 1
          AND ((state = 'uncertain' AND delivery_mode = 'steer' AND reconciliation_token = ?)
            OR (state = 'failed' AND non_blocking_failure = 1 AND failure_reason IS NULL AND failure_acknowledged_at IS NULL))
      `).run(now, scope.tenantId, scope.principalId, threadId, id, operationId, operationId);
      if (!changed.changes) return false;
      const closed = prepareCached(this.database, `
        DELETE FROM mutation_receipts WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
          AND mutation_id = ? AND operation_kind = 'conversation_steer' AND result_code IN ('uncertain', 'failed_unknown')
          AND json_extract(result_json, '$.source') = 'queued_input' AND json_extract(result_json, '$.queuedInputId') = ?
      `).run(scope.tenantId, scope.principalId, threadId, operationId, id);
      if (closed.changes !== 1) throw new DomainError("invalid_transition", "The steering receipt changed.");
      supersedeTurnAction(this.database, scope, threadId, "new input queued");
      this.#touchThread(scope, threadId, now, false);
      return true;
    }).immediate();
  }

  /** Terminal tracking without proof either way. The failed head stays
   * unacknowledged, so the user drops, deletes, or restores it; nothing resends. */
  failSubmitUnknown(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    input: { readonly diagnostic: string; readonly now: number },
  ): QueuedInputRecord {
    return this.database.transaction(() => {
      const item = this.get(scope, applicationThreadId, id);
      if (item.state !== "uncertain" || item.deliveryMode !== "submit") {
        throw new DomainError(
          "invalid_transition",
          "The queued input changed before its unknown outcome was recorded.",
        );
      }
      return this.#markFailed(scope, applicationThreadId, item, "uncertain", input.diagnostic, input.now, "unknown");
    })();
  }

  failSteerUnknown(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    input: {
      readonly steerOperationId: string;
      readonly expectedState: "dispatching" | "uncertain";
      readonly diagnostic: string;
      readonly now: number;
    },
  ): QueuedInputRecord {
    return this.#failDispatchedSteer(scope, applicationThreadId, id, input,
      null, "The queued Steer changed before its unknown outcome was recorded.");
  }

  /** Proven never sent, but not to be resent automatically (for example,
   * withdrawn on Stop). The failed head stays unacknowledged, so the user
   * dismisses, deletes, or restores it; nothing resends. */
  failSteerNotSent(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    input: {
      readonly steerOperationId: string;
      readonly expectedState: "dispatching" | "uncertain";
      readonly diagnostic: string;
      readonly now: number;
    },
  ): QueuedInputRecord {
    return this.#failDispatchedSteer(scope, applicationThreadId, id, input,
      "not_sent", "The queued Steer changed before it was returned as not sent.");
  }

  #failDispatchedSteer(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    input: {
      readonly steerOperationId: string;
      readonly expectedState: "dispatching" | "uncertain";
      readonly diagnostic: string;
      readonly now: number;
    },
    failureReason: "not_sent" | null,
    conflict: string,
  ): QueuedInputRecord {
    return this.database.transaction(() => {
      const changed = prepareCached(this.database, `
        UPDATE queued_inputs
        SET state = 'failed', resolved_at = ?, next_attempt_at = NULL,
          reconciliation_token = NULL, retry_anchor = NULL,
          delivery_mode = NULL, backend_correlation = NULL, diagnostic = ?,
          failure_reason = ?, non_blocking_failure = ?,
          failure_acknowledged_at = CASE WHEN json_extract(input_origin_json, '$.kind') = 'agent_request' THEN ? END,
          steer_original_operation_id = reconciliation_token
        WHERE tenant_id = ? AND owner_principal_id = ?
          AND application_thread_id = ? AND id = ? AND state = ?
          AND delivery_mode = 'steer' AND reconciliation_token = ?
      `).run(input.now, input.diagnostic, failureReason, failureReason === null ? 1 : 0,
        failureReason === "not_sent" ? input.now : null, scope.tenantId, scope.principalId,
        applicationThreadId, id, input.expectedState, input.steerOperationId);
      if (changed.changes !== 1) {
        throw new DomainError("invalid_transition", conflict);
      }
      this.#touchThread(scope, applicationThreadId, input.now, false);
      const failed = this.get(scope, applicationThreadId, id);
      // Late evidence can still accept a Steer whose outcome is unknown, so
      // only a proven-unsent one ends here; dismissal ends the other.
      if (failureReason === "not_sent") {
        this.#releaseUnacceptedCallback(scope, applicationThreadId, failed, input.now);
      }
      return failed;
    })();
  }

  restoreSteerReservation(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    input: {
      readonly steerOperationId: string;
      readonly expectedState: "dispatching" | "uncertain";
      readonly priorState: "pending" | "retry_wait";
      readonly priorNextAttemptAt: number | null;
      readonly priorDiagnostic: string | null;
      readonly now: number;
    },
  ): QueuedInputRecord {
    if (
      (input.priorState === "pending" && input.priorNextAttemptAt !== null) ||
      (input.priorState === "retry_wait" && input.priorNextAttemptAt === null)
    ) {
      throw new DomainError(
        "conflict",
        "The queued-input Steer restoration boundary is invalid.",
      );
    }
    return this.database.transaction(() => {
      const changed = prepareCached(this.database,
          `
            UPDATE queued_inputs
            SET state = ?, delivery_mode = NULL,
              dispatch_started_at = NULL, reconciliation_token = NULL,
              steer_unknown_at = NULL, steer_resend_allowed = NULL, steer_queue_allowed = NULL,
              steer_original_operation_id = NULL,
              retry_anchor = NULL, backend_correlation = NULL,
              next_attempt_at = ?, diagnostic = ?
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND application_thread_id = ? AND id = ? AND state = ?
              AND delivery_mode = 'steer' AND reconciliation_token = ?
          `,
        )
        .run(
          input.priorState,
          input.priorNextAttemptAt,
          input.priorDiagnostic,
          scope.tenantId,
          scope.principalId,
          applicationThreadId,
          id,
          input.expectedState,
          input.steerOperationId,
        );
      if (changed.changes !== 1) {
        throw new DomainError(
          "invalid_transition",
          "The queued-input Steer reservation changed before restoration.",
        );
      }
      this.#touchThread(scope, applicationThreadId, input.now, false);
      return this.get(scope, applicationThreadId, id);
    })();
  }

  acceptSteered(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    input: {
      readonly steerOperationId: string;
      readonly expectedState: "dispatching" | "uncertain" | "failed";
      readonly acceptedAt: number;
      readonly backendCorrelation?: string;
    },
  ): QueuedInputRecord {
    return this.database.transaction(() => {
      const changed = prepareCached(this.database,
          `
            UPDATE queued_inputs
            SET state = 'accepted', delivery_mode = NULL,
              non_blocking_failure = 0,
              accepted_at = ?, resolved_at = ?,
              reconciliation_token = NULL, retry_anchor = NULL,
              backend_correlation = coalesce(?, backend_correlation),
              diagnostic = NULL
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND application_thread_id = ? AND id = ? AND state = ?
              AND ((delivery_mode = 'steer' AND reconciliation_token = ?)
                OR (state = 'failed' AND delivery_mode IS NULL AND failure_acknowledged_at IS NULL))
          `,
        )
        .run(
          input.acceptedAt,
          input.acceptedAt,
          input.backendCorrelation ?? null,
          scope.tenantId,
          scope.principalId,
          applicationThreadId,
          id,
          input.expectedState,
          input.steerOperationId,
        );
      if (changed.changes !== 1) {
        throw new DomainError(
          "invalid_transition",
          "The queued-input Steer reservation changed before acceptance.",
        );
      }
      // The dispatcher records the sole completion anchor under the Steer
      // operation ID. Deliberately do not call #completion here.
      this.#touchThread(scope, applicationThreadId, input.acceptedAt, true);
      const accepted = this.get(scope, applicationThreadId, id);
      resetModelFailureRetryOnAcceptance(this.database, scope, applicationThreadId, accepted);
      return accepted;
    })();
  }

  cancel(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    input: { readonly diagnostic?: string; readonly now: number },
  ): QueuedInputRecord {
    return this.database.transaction(() => {
      const changed = prepareCached(this.database,
          `
            UPDATE queued_inputs
            SET state = 'cancelled', resolved_at = ?, next_attempt_at = NULL,
              diagnostic = ?
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND application_thread_id = ? AND id = ?
              AND state IN ('pending', 'retry_wait')
          `,
        )
        .run(
          input.now,
          input.diagnostic ?? null,
          scope.tenantId,
          scope.principalId,
          applicationThreadId,
          id,
        );
      if (changed.changes !== 1) {
        throw new DomainError(
          "invalid_transition",
          "Only a pending queued input can be cancelled.",
        );
      }
      this.#touchThread(scope, applicationThreadId, input.now, false);
      const cancelled = this.get(scope, applicationThreadId, id);
      this.#releaseUnacceptedCallback(scope, applicationThreadId, cancelled, input.now);
      return cancelled;
    })();
  }

  acknowledgeFailure(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    now: number,
  ): QueuedInputRecord {
    return this.database.transaction(() => {
      const current = this.get(scope, applicationThreadId, id);
      if (current.state !== "failed") {
        throw new DomainError(
          "invalid_transition",
          "Only a failed queued input can be acknowledged.",
        );
      }
      if (current.failureAcknowledgedAt !== null) return current;
      const changed = this.#acknowledgeFailure(
        scope,
        applicationThreadId,
        id,
        now,
      );
      if (changed !== 1) {
        throw new DomainError(
          "invalid_transition",
          "The failed queued input changed before it could be acknowledged.",
        );
      }
      this.#touchThread(scope, applicationThreadId, now, false);
      return this.get(scope, applicationThreadId, id);
    })();
  }

  retryFailed(
    scope: RequestScope,
    applicationThreadId: string,
    failedId: string,
    input: {
      readonly id?: string;
      readonly mutationId: string;
      readonly now: number;
    } & (
      | { readonly agentResultsOnly: true; readonly expectedThreadRevision: number }
      | { readonly agentResultsOnly?: never; readonly expectedThreadRevision?: never }
    ),
  ): { readonly item: QueuedInputRecord; readonly replayed: boolean } {
    return this.database.transaction(() => {
      const replay = this.findByMutationId(
        scope,
        applicationThreadId,
        input.mutationId,
      );
      if (replay) {
        if (replay.retryOfId !== failedId ||
            hasAgentResult(replay) !== (input.agentResultsOnly === true) ||
            replay.retryThreadRevision !== (input.expectedThreadRevision ?? null)) {
          throw new DomainError(
            "conflict",
            "The retry mutation ID was reused for a different request.",
          );
        }
        return { item: replay, replayed: true };
      }
      // Stop can bypass the mutation mailbox while Retry waits for the queue.
      // Fence fresh attempts in the write transaction, after exact replays.
      if (input.agentResultsOnly &&
          new ConversationOperationRepository(this.database).hasUncertainThreadOperation(scope, applicationThreadId)) {
        throw new DomainError(
          "operation_outcome_uncertain",
          "A prior operation must be reconciled before another mutation can be applied.",
        );
      }
      const failed = this.get(scope, applicationThreadId, failedId);
      if (failed.state !== "failed" || failed.failureAcknowledgedAt !== null) {
        throw new DomainError(
          "invalid_transition",
          "Only an unacknowledged failed queued input can be retried explicitly.",
        );
      }
      if (failed.inputOrigin?.kind === "agent_request" || failed.inputOrigin?.kind === "agent_question_response") {
        throw new DomainError("invalid_transition", "Delegated inputs cannot be retried as new operations.");
      }
      const report = hasAgentResult(failed);
      if (report !== (input.agentResultsOnly === true) || (report && failed.failureReason !== "not_sent") ||
          (failed.batchMembers && !report)) {
        throw new DomainError(
          "invalid_transition",
          "Retry requires an agent report with proof it was not delivered.",
        );
      }
      if (input.agentResultsOnly &&
          this.#boundThreadRevision(scope, applicationThreadId, { requireAvailable: true }) !== input.expectedThreadRevision) {
        throw new DomainError("conflict", "The thread changed before the agent report could be retried.");
      }
      const sequence = this.#nextSequence(scope, applicationThreadId);
      const id = input.id ?? randomUUID();
      // Keep the composer client identity. A new operation cannot reopen a
      // Realtime call's original request, so its structured origin is omitted below.
      new DirectInputRepository(this.database).copyOrigin(
        scope, applicationThreadId, failed.mutationId, input.mutationId,
      );
      this.#attachments.copyOwnerLinks(
        scope,
        {
          kind: "queue",
          threadId: applicationThreadId,
          queuedInputId: failedId,
        },
        {
          kind: "queue",
          threadId: applicationThreadId,
          queuedInputId: id,
        },
      );
      prepareCached(this.database,
          `
            INSERT INTO queued_inputs(
              tenant_id, owner_principal_id, id, application_thread_id,
              sequence, mutation_id, text, selected_skill_id,
              context_excerpts_json, task_contexts_json, trigger_kind,
              source_automation_id, source_automation_run_id,
              initiating_agent_thread_id, initiating_tool_client_id,
              input_origin_json,
              resolved_delivery_mode, state, retry_of_id, retry_origin_id, retry_thread_revision,
              created_at, is_user_input, has_thread_reference_body, admission_source, batch_origin_id, batch_size
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, 'retry', ?, ?)
          `,
        )
        .run(
          scope.tenantId,
          scope.principalId,
          id,
          applicationThreadId,
          sequence,
          input.mutationId,
          failed.text,
          failed.selectedSkillId,
          serializeContextExcerpts(failed.contextExcerpts),
          serializeTaskContexts(failed.taskContexts),
          failed.triggerKind,
          failed.sourceAutomationId,
          failed.sourceAutomationRunId,
          failed.initiatingAgentThreadId,
          failed.initiatingToolClientId,
          failed.inputOrigin?.kind === "automatic_retry"
            ? JSON.stringify(storedAutomaticRetryOriginSchema.parse({ kind: "automatic_retry",
              sourceFailureIdentity: failed.sourceFailureIdentity, expectedThreadRevision: failed.sourceThreadRevision,
              executionSource: failed.automaticRetryExecutionSource, routedPolicy: failed.automaticRetryRoutedPolicy }))
            : failed.inputOrigin?.kind === "question_response" || failed.inputOrigin?.kind === "page_response" || failed.inputOrigin?.kind === "thread_notification"
            ? JSON.stringify(failed.inputOrigin)
            : null,
          failed.inputOrigin?.kind === "automatic_retry" ? "submit" : "queue",
          failed.id,
          failed.completionCallbackId ?? failed.retryOriginId,
          input.expectedThreadRevision ?? null,
          input.now,
          failed.isUserInput,
          failed.hasThreadReferenceBody ?? 0,
          failed.batchMembers ? failed.batchOriginId ?? failed.id : null,
          failed.batchMembers?.length ?? 1,
        );
      // Resolve only after inserting its replacement so a Stop pause never
      // observes an empty queue between these two writes.
      if (this.#acknowledgeFailure(scope, applicationThreadId, failedId, input.now) !== 1) {
        throw new DomainError("invalid_transition", "The failed queued input changed before it could be retried.");
      }
      supersedeTurnAction(this.database, scope, applicationThreadId, "new input queued");
      if (report) activateParkedOrSettledThread(this.database, scope, applicationThreadId, input.now);
      this.#touchThread(scope, applicationThreadId, input.now, false);
      return {
        item: this.get(scope, applicationThreadId, id),
        replayed: false,
      };
    }).immediate();
  }

  list(scope: RequestScope, applicationThreadId: string): QueuedInputRecord[] {
    const rows = prepareCached(this.database,
        `
          SELECT ${columns}
          FROM queued_inputs
          WHERE tenant_id = ? AND owner_principal_id = ?
            AND application_thread_id = ?
          ORDER BY sequence
        `,
      )
      .all(
        scope.tenantId,
        scope.principalId,
        applicationThreadId,
      ) as QueuedInputRow[];
    return this.#hydrateMany(scope, rows);
  }

  /** Replay only the inputs that can affect automatic retries, automation
   * runs or the sending agent's completion. In particular, each publication
   * must not reconstruct every accepted batch and its original messages. */
  listForObservers(scope: RequestScope, applicationThreadId: string): QueuedInputRecord[] {
    const rows = prepareCached(this.database, `
      SELECT ${columns}
      FROM queued_inputs INDEXED BY queued_inputs_durable_observation
      WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ?
        AND (state IN ('pending', 'retry_wait', 'dispatching', 'uncertain')
          OR trigger_kind = 'automation'
          OR (initiating_agent_thread_id IS NOT NULL AND state IN ('cancelled', 'failed')))
      ORDER BY sequence
    `).all(scope.tenantId, scope.principalId, applicationThreadId) as QueuedInputRow[];
    return this.#hydrateMany(scope, rows);
  }

  /**
   * The thread's presented queue in admission order, with active rows and
   * unacknowledged failures, bounded by the active capacity. Accepted,
   * cancelled, and acknowledged rows are retained history; a projection read
   * never selects or hydrates them, so its cost does not grow with thread age.
   */
  listActive(
    scope: RequestScope,
    applicationThreadId: string,
  ): QueuedInputRecord[] {
    const rows = prepareCached(
      this.database,
      `
        SELECT ${columns}
        FROM queued_inputs
        WHERE tenant_id = ? AND owner_principal_id = ?
          AND application_thread_id = ?
          AND (
            state IN ('pending', 'retry_wait', 'dispatching', 'uncertain')
            OR (state = 'failed' AND failure_acknowledged_at IS NULL)
          )
        ORDER BY sequence
        LIMIT ?
      `,
    ).all(
      scope.tenantId,
      scope.principalId,
      applicationThreadId,
      MAXIMUM_ACTIVE_QUEUED_INPUTS,
    ) as QueuedInputRow[];
    return this.#hydrateMany(scope, rows);
  }

  readProjectionState(
    scope: RequestScope,
    applicationThreadId: string,
  ): {
    readonly threadRevision: number;
    readonly records: QueuedInputRecord[];
    readonly queuePause?: QueuePause;
  } {
    return this.database.transaction(() => ({
      threadRevision: this.#threadRevision(scope, applicationThreadId),
      records: this.listActive(scope, applicationThreadId),
      queuePause: new QueuePauseRepository(this.database).summary(scope, applicationThreadId),
    }))();
  }

  /** Reads one retained row and the exact revision against which it was observed. */
  readInputProjectionState(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
  ): {
    readonly threadRevision: number;
    readonly record: QueuedInputRecord;
    readonly deliveryOperationId: string;
  } {
    return this.database.transaction(() => {
      const threadRevision = this.#threadRevision(scope, applicationThreadId);
      const record = this.get(scope, applicationThreadId, id);
      let deliveryOperationId =
        record.deliveryMode === "steer"
          ? record.reconciliationToken
          : record.nonBlockingFailure ? record.steerOriginalOperationId ?? record.mutationId : record.mutationId;
      if (record.state === "accepted") {
        // Dispatch correlates acceptance to an application operation. Verify
        // its scoped durable anchor before exposing that ID; the correlation
        // field itself is not presentation authority. A manual Steer can have
        // accepted the row under a different operation from its admission.
        const accepted = record.backendCorrelation === null
          ? undefined
          : this.#completion.find(scope, applicationThreadId, this.originalSteerId(scope, applicationThreadId, record.backendCorrelation));
        if (!accepted || accepted.backendCorrelation !== record.backendCorrelation) {
          throw new Error("queued_input_acceptance_identity_missing");
        }
        deliveryOperationId = accepted.operationId;
      }
      if (deliveryOperationId === null) {
        throw new Error("queued_input_delivery_identity_missing");
      }
      return { threadRevision, record, deliveryOperationId };
    })();
  }

  #getDraft(scope: RequestScope, applicationThreadId: string): RestoredDraft {
    const row = prepareCached(this.database,
        `
          SELECT text, selected_skill_id AS selectedSkillId,
            context_excerpts_json AS contextExcerptsJson,
            task_references_json AS taskReferencesJson,
            revision, updated_at AS updatedAt
          FROM thread_drafts
          WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
        `,
      )
      .get(scope.tenantId, scope.principalId, applicationThreadId) as
      | {
          text: string;
          selectedSkillId: string | null;
          contextExcerptsJson: string;
          taskReferencesJson: string;
          revision: number;
          updatedAt: number;
        }
      | undefined;
    if (!row) {
      throw new DomainError("not_found", "The thread draft was not found.");
    }
    return {
      text: row.text,
      selectedSkillId: row.selectedSkillId,
      contextExcerpts: parseStoredContextExcerpts(row.contextExcerptsJson),
      taskReferences: parseStoredTaskReferences(row.taskReferencesJson),
      attachments: this.#attachments.descriptorsForOwner(scope, {
        kind: "draft",
        threadId: applicationThreadId,
      }),
      revision: row.revision,
      updatedAt: row.updatedAt,
    };
  }

  listRecoveryRequired(scope: RequestScope): QueuedInputRecord[] {
    const rows = prepareCached(this.database,
        `
          SELECT ${columns}
          FROM queued_inputs
          WHERE tenant_id = ? AND owner_principal_id = ?
            AND state IN ('dispatching', 'uncertain')
          ORDER BY application_thread_id, sequence
        `,
      )
      .all(scope.tenantId, scope.principalId) as QueuedInputRow[];
    return this.#hydrateMany(scope, rows);
  }

  getFailureAttention(
    scope: RequestScope,
    applicationThreadId: string,
  ): QueueFailureAttention | undefined {
    const row = prepareCached(this.database,
        `
          SELECT id AS queuedInputId, resolved_at AS failedAt, diagnostic
          FROM queued_inputs
          WHERE tenant_id = ? AND owner_principal_id = ?
            AND application_thread_id = ? AND state = 'failed'
            AND failure_acknowledged_at IS NULL
            AND (non_blocking_failure = 0 OR failure_reason IS NOT NULL)
          ORDER BY sequence
          LIMIT 1
        `,
      )
      .get(scope.tenantId, scope.principalId, applicationThreadId) as
      QueueFailureAttention | undefined;
    return row;
  }

  /**
   * Enumerates threads by their oldest active input. Recovery reads each
   * thread's current dispatch priority separately.
   */
  listActiveHeads(scope: RequestScope): QueuedInputRecord[] {
    const rows = prepareCached(this.database,
        `
          SELECT ${qualifiedColumns}
          FROM queued_inputs AS q
          WHERE q.tenant_id = ? AND q.owner_principal_id = ?
            AND (
              q.state IN ('pending', 'retry_wait', 'dispatching', 'uncertain')
              OR (
                q.state = 'failed'
                AND q.failure_acknowledged_at IS NULL
              )
            )
            AND NOT EXISTS (
              SELECT 1
              FROM queued_inputs AS earlier
              WHERE earlier.tenant_id = q.tenant_id
                AND earlier.owner_principal_id = q.owner_principal_id
                AND earlier.application_thread_id =
                  q.application_thread_id
                AND earlier.sequence < q.sequence
                AND (
                  earlier.state IN (
                    'pending', 'retry_wait', 'dispatching', 'uncertain'
                  )
                  OR (
                    earlier.state = 'failed'
                    AND earlier.failure_acknowledged_at IS NULL
                  )
                )
            )
          ORDER BY q.application_thread_id, q.sequence
        `,
      )
      .all(scope.tenantId, scope.principalId) as QueuedInputRow[];
    return this.#hydrateMany(scope, rows);
  }

  /** The next dispatch candidate, or the active row holding dispatch up. */
  findDispatchHead(
    scope: RequestScope,
    applicationThreadId: string,
  ): QueuedInputRecord | undefined {
    return this.database.transaction(() => {
      const { head } = this.#dispatchOrder(scope, applicationThreadId);
      return head && this.get(scope, applicationThreadId, head.id);
    })();
  }

  /** Target expiry applies even when an earlier failure temporarily blocks dispatch. */
  listRetryingSteers(scope: RequestScope, applicationThreadId: string): {
    readonly id: string;
    readonly turnId: string | null;
  }[] {
    return prepareCached(this.database, `
      SELECT id, json_extract(resolved_steer_target_json, '$.turnId') AS turnId
      FROM queued_inputs INDEXED BY queued_inputs_retrying_steers
      WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ?
        AND state = 'retry_wait' AND resolved_delivery_mode = 'steer'
      ORDER BY sequence
    `).all(scope.tenantId, scope.principalId, applicationThreadId) as { id: string; turnId: string | null }[];
  }

  /** Queued Steers awaiting an outcome, including writes still held by their owner. */
  listUnconfirmedSteers(
    scope: RequestScope,
    applicationThreadId: string,
  ): QueuedInputRecord[] {
    const rows = prepareCached(this.database,
        `
          SELECT ${qualifiedColumns}
          FROM queued_inputs AS q
          WHERE q.tenant_id = ? AND q.owner_principal_id = ?
            AND q.application_thread_id = ?
            AND ((q.state IN ('dispatching', 'uncertain') AND q.delivery_mode = 'steer')
              OR (q.state = 'failed' AND q.non_blocking_failure = 1 AND q.failure_reason IS NULL
                AND q.failure_acknowledged_at IS NULL AND q.steer_queue_allowed = 1))
          ORDER BY q.sequence
        `,
      )
      .all(scope.tenantId, scope.principalId, applicationThreadId) as
      QueuedInputRow[];
    return this.#hydrateMany(scope, rows);
  }

  /** Resolve a scheduler's pre-claim ID after a reservation created a parent. */
  resolveDelivery(scope: RequestScope, applicationThreadId: string, id: string): QueuedInputRecord {
    const row = prepareCached(this.database, `
      SELECT combined_into_id AS parentId FROM queued_inputs
      WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ? AND id = ?
    `).get(scope.tenantId, scope.principalId, applicationThreadId, id) as { parentId: string | null } | undefined;
    return this.get(scope, applicationThreadId, row?.parentId ?? id);
  }

  get(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
  ): QueuedInputRecord {
    const row = prepareCached(this.database,
        `
          SELECT ${columns}
          FROM queued_inputs
          WHERE tenant_id = ? AND owner_principal_id = ?
            AND application_thread_id = ? AND id = ?
        `,
      )
      .get(scope.tenantId, scope.principalId, applicationThreadId, id) as
      QueuedInputRow | undefined;
    if (!row)
      throw new DomainError("not_found", "The queued input was not found.");
    return this.#hydrate(scope, row);
  }

  findByMutationId(
    scope: RequestScope,
    applicationThreadId: string,
    mutationId: string,
  ): QueuedInputRecord | undefined {
    const row = prepareCached(this.database,
        `
          SELECT ${columns}
          FROM queued_inputs
          WHERE tenant_id = ? AND owner_principal_id = ?
            AND application_thread_id = ? AND mutation_id = ?
        `,
      )
      .get(
        scope.tenantId,
        scope.principalId,
        applicationThreadId,
        mutationId,
      ) as QueuedInputRow | undefined;
    return row ? this.#hydrate(scope, row) : undefined;
  }

  hasFailedSteerReceipt(scope: RequestScope, applicationThreadId: string, queuedInputId: string): boolean {
    // A queued input can be promoted to Steer under a distinct operation ID.
    return prepareCached(this.database, `
      SELECT 1 FROM mutation_receipts
      WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
        AND operation_kind = 'conversation_steer' AND result_code = 'failed_unknown'
        AND json_extract(result_json, '$.source') = 'queued_input'
        AND json_extract(result_json, '$.queuedInputId') = ?
        AND json_extract(result_json, '$.applicationOperationId') = mutation_id
      LIMIT 1
    `).get(scope.tenantId, scope.principalId, applicationThreadId, queuedInputId) !== undefined;
  }

  findComposerDeliveryReplay(
    scope: RequestScope,
    applicationThreadId: string,
    input: {
      readonly mutationId: string;
      readonly voiceRecording?: true;
      readonly requestedDeliveryMode: "submit" | "queue" | "steer";
      readonly requestedSteerTarget?: SteerTarget;
      readonly expectedThreadRevision: number;
      readonly expectedDraftRevision: number;
    },
  ): QueuedInputRecord | undefined {
    const item = this.findByMutationId(
      scope,
      applicationThreadId,
      input.mutationId,
    );
    if (!item) return undefined;
    if (
      !this.#matchesAdmission(scope, applicationThreadId, item.id, input.voiceRecording ? "voice_recording" : "composer", null) ||
      item.triggerKind !== "user" ||
      item.initiatingAgentThreadId !== null ||
      item.initiatingToolClientId !== null ||
      item.retryOfId !== null ||
      item.requestedDeliveryMode !== input.requestedDeliveryMode ||
      JSON.stringify(item.requestedSteerTarget) !== JSON.stringify(input.requestedSteerTarget ?? null) ||
      item.requestedThreadRevision !== input.expectedThreadRevision ||
      item.requestedDraftRevision !== input.expectedDraftRevision
    ) {
      throw new DomainError(
        "conflict",
        "The delivery mutation ID was reused with different input.",
      );
    }
    return item;
  }

  #matchesAdmission(
    scope: RequestScope,
    threadId: string,
    id: string,
    source: string,
    outcome: string | null,
  ): boolean {
    // Admissions before source tracking are still checked against their
    // original request fields. A synthetic delivery cannot replay as input.
    return Boolean(prepareCached(this.database, `
      SELECT 1 FROM queued_inputs
      WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ? AND id = ?
        AND (admission_source IS NULL OR (admission_source = ? AND callback_outcome IS ?))
    `).get(scope.tenantId, scope.principalId, threadId, id, source, outcome));
  }

  #scheduleRetryOrFail(
    scope: RequestScope,
    applicationThreadId: string,
    item: QueuedInputRecord,
    now: number,
    diagnostic: string,
    policy: QueueRetryPolicy,
    expectedState: "dispatching" | "uncertain",
  ): QueuedInputRecord {
    this.#assertRetryPolicy(policy);
    if (item.retryCount >= policy.maximumRetries) {
      return this.#markFailed(
        scope,
        applicationThreadId,
        item,
        expectedState,
        diagnostic,
        now,
        "retry_exhausted",
      );
    }
    const delay = retryDelay(policy, item.retryCount);
    const changed = prepareCached(this.database,
        `
          UPDATE queued_inputs
          SET state = 'retry_wait', dispatch_started_at = NULL,
            reconciliation_token = NULL, retry_anchor = NULL,
            delivery_mode = NULL,
            backend_correlation = NULL,
            retry_count = retry_count + 1, next_attempt_at = ?, diagnostic = ?
          WHERE tenant_id = ? AND owner_principal_id = ?
            AND application_thread_id = ? AND id = ? AND state = ?
            AND delivery_mode = 'submit' AND retry_count = ?
        `,
      )
      .run(
        now + delay,
        diagnostic,
        scope.tenantId,
        scope.principalId,
        applicationThreadId,
        item.id,
        expectedState,
        item.retryCount,
      );
    if (changed.changes !== 1) {
      throw new DomainError(
        "invalid_transition",
        "The queued input changed while retry was scheduled.",
      );
    }
    this.#touchThread(scope, applicationThreadId, now, false);
    return this.get(scope, applicationThreadId, item.id);
  }

  #acknowledgeFailure(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    now: number,
  ): number {
    const changes = prepareCached(this.database,
        `
          UPDATE queued_inputs
          SET failure_acknowledged_at = ?
          WHERE tenant_id = ? AND owner_principal_id = ?
            AND application_thread_id = ? AND id = ? AND state = 'failed'
            AND failure_acknowledged_at IS NULL
        `,
      )
      .run(now, scope.tenantId, scope.principalId, applicationThreadId, id)
      .changes;
    if (changes === 1) {
      this.#releaseUnacceptedCallback(
        scope,
        applicationThreadId,
        this.get(scope, applicationThreadId, id),
        now,
      );
    }
    return changes;
  }

  #nextSequence(scope: RequestScope, applicationThreadId: string): number {
    // A batch has the position of its first member, so the last assigned
    // sequence can belong to either set. Seek both scoped sequence indexes.
    const row = prepareCached(this.database, `
      SELECT max(
        coalesce((SELECT max(sequence) FROM queued_inputs
          WHERE tenant_id = @tenant AND owner_principal_id = @principal
            AND application_thread_id = @thread AND combined_into_id IS NULL), 0),
        coalesce((SELECT max(sequence) FROM queued_inputs
          WHERE tenant_id = @tenant AND owner_principal_id = @principal
            AND application_thread_id = @thread AND combined_into_id IS NOT NULL), 0)
      ) + 1 AS sequence
    `).get({ tenant: scope.tenantId, principal: scope.principalId, thread: applicationThreadId }) as { sequence: number };
    return row.sequence;
  }

  #assertActiveCapacity(
    scope: RequestScope,
    applicationThreadId: string,
    automation = false,
  ): void {
    const active = prepareCached(this.database,
        `
          SELECT coalesce(sum(batch_size), 0) AS count
          FROM queued_inputs
          WHERE tenant_id = ? AND owner_principal_id = ?
            AND application_thread_id = ?
            AND (
              state IN ('pending', 'retry_wait', 'dispatching', 'uncertain')
              OR (state = 'failed' AND failure_acknowledged_at IS NULL)
            )
        `,
      )
      .get(scope.tenantId, scope.principalId, applicationThreadId) as {
      count: number;
    };
    if (active.count >= MAXIMUM_ACTIVE_QUEUED_INPUTS) {
      if (automation) throw new AutomationDeferredError("queue_capacity", "The thread queue has reached its active-item limit.");
      throw new DomainError("conflict", "The thread queue has reached its active-item limit.");
    }
  }

  #touchThread(
    scope: RequestScope,
    applicationThreadId: string,
    now: number,
    acceptedActivity: boolean,
  ): void {
    const changed = prepareCached(this.database,
        `
          UPDATE application_threads
          SET revision = revision + 1, updated_at = ?,
            last_activity_at = CASE
              WHEN ? = 1 THEN max(last_activity_at, ?)
              ELSE last_activity_at
            END
          WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
            AND backing_state = 'bound'
        `,
      )
      .run(
        now,
        acceptedActivity ? 1 : 0,
        now,
        scope.tenantId,
        scope.principalId,
        applicationThreadId,
      );
    if (changed.changes !== 1) {
      throw new DomainError(
        "invalid_transition",
        "The bound thread changed while its queue state was updated.",
      );
    }
  }

  #markFailed(
    scope: RequestScope,
    applicationThreadId: string,
    item: QueuedInputRecord,
    expectedState: "dispatching" | "uncertain",
    diagnostic: string,
    now: number,
    acceptance: "not_accepted" | "retry_exhausted" | "withdrawn" | "unknown",
    failureReason?: "not_sent",
  ): QueuedInputRecord {
    // Reconciliation may report a Stop withdrawal as nonacceptance. It can
    // release later work only if it also granted retry permission.
    const report = isAgentResultInput(item);
    const nonBlocking = report && (acceptance === "retry_exhausted" ||
      (acceptance === "not_accepted" && expectedState === "dispatching"));
    // Like a clean requeue, retire the dispatch claim when nonacceptance is proven.
    // Keep the attempt on an unknown outcome even after tracking ends.
    // Reports cannot be restored into the composer. Preserve proof of
    // nonacceptance for an explicit requeue even after retry exhaustion.
    const reason = acceptance === "unknown" ? null
      : acceptance === "withdrawn" || hasAgentResult(item) ? "not_sent" : failureReason ?? null;
    const changed = prepareCached(this.database,
        `
          UPDATE queued_inputs
          SET state = 'failed', resolved_at = ?, dispatch_started_at = ?, next_attempt_at = NULL,
            reconciliation_token = NULL, retry_anchor = NULL,
            delivery_mode = NULL,
            backend_correlation = NULL,
            diagnostic = ?, failure_reason = ?, non_blocking_failure = ?,
            failure_acknowledged_at = coalesce(?, failure_acknowledged_at)
          WHERE tenant_id = ? AND owner_principal_id = ?
            AND application_thread_id = ? AND id = ? AND state = ?
            AND delivery_mode = 'submit'
        `,
      )
      .run(
        now,
        acceptance === "unknown" ? item.dispatchStartedAt : null,
        diagnostic,
        reason,
        nonBlocking ? 1 : 0,
        // A terminal notice failure must not block the worker's eventual result.
        item.inputOrigin?.kind === "agent_request" || (item.immediateSubmitOnly && reason === "not_sent") ? now : null,
        scope.tenantId,
        scope.principalId,
        applicationThreadId,
        item.id,
        expectedState,
      );
    if (changed.changes !== 1) {
      throw new DomainError(
        "invalid_transition",
        "The queued input changed while failure was recorded.",
      );
    }
    this.#touchThread(scope, applicationThreadId, now, false);
    const failed = this.get(scope, applicationThreadId, item.id);
    this.#releaseUnacceptedCallback(scope, applicationThreadId, failed, now);
    return failed;
  }

  /**
   * A cancelled row, a dismissed failure, or a failure no later evidence can
   * accept was never authoritatively accepted, so its operation can never
   * record the completion an agent-control callback awaits. Release that
   * obligation in the same transaction; otherwise it would stay registered
   * and block archive and snooze for both threads.
   */
  #releaseUnacceptedCallback(
    scope: RequestScope,
    applicationThreadId: string,
    item: QueuedInputRecord,
    now: number,
  ): void {
    if (item.state !== "failed" && item.state !== "cancelled") {
      throw new Error("queued_input_callback_release_requires_terminal_row");
    }
    const callback = this.#callbacks.findForTargetOperation(
      scope,
      applicationThreadId,
      item.mutationId,
    );
    if (callback?.state !== "registered") return;
    this.#callbacks.cancelRegistered(scope, callback.id, {
      cancelledAt: now,
      reason:
        item.state === "failed"
          ? "The target input failed before authoritative acceptance."
          : "The target input was cancelled before authoritative acceptance.",
      cancellationMutationId: `${callback.id}:target_input_${item.state}`,
    });
  }

  #assertRetryPolicy(policy: QueueRetryPolicy): void {
    if (
      !Number.isSafeInteger(policy.maximumRetries) ||
      policy.maximumRetries < 0 ||
      !Number.isSafeInteger(policy.baseDelayMilliseconds) ||
      policy.baseDelayMilliseconds < 1 ||
      !Number.isSafeInteger(policy.maximumDelayMilliseconds) ||
      policy.maximumDelayMilliseconds < policy.baseDelayMilliseconds
    ) {
      throw new DomainError("conflict", "The queue retry policy is invalid.");
    }
  }

  #hydrateMany(
    scope: RequestScope,
    rows: readonly QueuedInputRow[],
  ): QueuedInputRecord[] {
    if (rows.length === 0) return [];
    if (rows.length === 1) return [this.#hydrate(scope, rows[0]!)];
    const attachmentsByOwner = this.#attachments.descriptorsForQueueOwners(
      scope,
      rows.map((row) => ({
        threadId: row.applicationThreadId,
        queuedInputId: row.id,
      })),
    );
    return rows.map((row) =>
      this.#hydrate(
        scope,
        row,
        attachmentsByOwner.get(
          queueAttachmentOwnerKey(row.applicationThreadId, row.id),
        ) ?? [],
      ),
    );
  }

  #hydrate(
    scope: RequestScope,
    row: QueuedInputRow,
    preloadedAttachments?: ComposerAttachmentDescriptor[],
  ): QueuedInputRecord {
    const callbackId = row.completionCallbackId ?? row.retryOriginId;
    let inputOrigin: DeliveryInputOrigin | null = null;
    let sourceFailureIdentity: string | undefined;
    let sourceThreadRevision: number | undefined;
    let automaticRetryExecutionSource: ConversationSubmissionSource | undefined;
    let automaticRetryRoutedPolicy: { readonly quiet: boolean } | undefined;
    if (row.inputOriginJson !== null) {
      const stored: unknown = JSON.parse(row.inputOriginJson);
      const automatic = typeof stored === "object" && stored !== null && "kind" in stored && stored.kind === "automatic_retry"
        ? storedAutomaticRetryOriginSchema.parse(stored) : undefined;
      const parsed = automatic ? { kind: "automatic_retry" as const } : deliveryInputOriginSchema.parse(stored);
      sourceFailureIdentity = automatic?.sourceFailureIdentity;
      sourceThreadRevision = automatic?.expectedThreadRevision;
      automaticRetryExecutionSource = automatic?.executionSource;
      automaticRetryRoutedPolicy = automatic?.routedPolicy;
      const delegated = parsed.kind === "agent_request" || parsed.kind === "agent_question_response";
      if (
        (!delegated && parsed.kind !== "question_response" && parsed.kind !== "page_response" && parsed.kind !== "automatic_retry" &&
          parsed.kind !== "thread_notification" && parsed.kind !== "realtime_voice") ||
        (parsed.kind === "realtime_voice" && (parsed.requestId !== row.mutationId || row.isUserInput !== 1)) ||
        (delegated
          ? row.isUserInput !== 0 || row.initiatingAgentThreadId !== parsed.sourceThreadId ||
            row.applicationThreadId === parsed.sourceThreadId || row.selectedSkillId !== null
          : row.initiatingAgentThreadId !== null) ||
        callbackId !== null ||
        row.initiatingToolClientId !== null ||
        row.triggerKind !== "user" ||
        ((parsed.kind === "automatic_retry" || parsed.kind === "thread_notification") && row.isUserInput !== 0)
      ) {
        throw new DomainError(
          "conflict",
          "The queued input provenance is invalid.",
        );
      }
      inputOrigin = parsed;
    } else if (row.initiatingAgentThreadId !== null) {
      const source = prepareCached(this.database,
          `
            SELECT title
            FROM application_threads
            WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
          `,
        )
        .get(scope.tenantId, scope.principalId, row.initiatingAgentThreadId) as
        { readonly title: string } | undefined;
      if (!source) {
        throw new DomainError(
          "conflict",
          "The queued agent-message source thread is unavailable.",
        );
      }
      inputOrigin = {
        kind: "agent_message",
        sourceThreadId: row.initiatingAgentThreadId,
        sourceThreadLabel: boundDisplayText(source.title),
      };
    } else if (callbackId !== null) {
      const callback = this.#callbacks.get(scope, callbackId);
      if (
        callback.callerThreadId !== row.applicationThreadId ||
        callback.state !== "materialized" ||
        callback.sourceThreadLabel === null
      ) {
        throw new DomainError(
          "conflict",
          "The queued completion callback provenance is incomplete.",
        );
      }
      inputOrigin = {
        kind: "agent_result",
        callbackId: callback.id,
        sourceThreadId: callback.targetThreadId,
        sourceThreadLabel: callback.sourceThreadLabel,
      };
    }
    const hydrated = hydrateQueuedInput(
      row,
      preloadedAttachments ??
        this.#attachments.descriptorsForOwner(scope, {
          kind: "queue",
          threadId: row.applicationThreadId,
          queuedInputId: row.id,
        }),
      inputOrigin,
    );
    if (row.batchSize > 1) {
      const batchMembers = readQueueBatchMembers(this.database, scope, row.applicationThreadId, row.mutationId);
      if (!batchMembers) throw new DomainError("conflict", "The delivery batch is unavailable.");
      return { ...hydrated, batchMembers };
    }
    if (row.combinedIntoId !== null) {
      const parent = prepareCached(this.database, `
        SELECT mutation_id AS mutationId FROM queued_inputs
        WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ? AND id = ?
      `).get(scope.tenantId, scope.principalId, row.applicationThreadId, row.combinedIntoId) as
        { mutationId: string } | undefined;
      if (!parent) throw new DomainError("conflict", "The combined delivery is unavailable.");
      return { ...hydrated, parentDeliveryOperationId: parent.mutationId };
    }
    return sourceFailureIdentity === undefined ? hydrated : { ...hydrated, sourceFailureIdentity, sourceThreadRevision, automaticRetryExecutionSource, automaticRetryRoutedPolicy };
  }

  #boundThreadRevision(
    scope: RequestScope,
    applicationThreadId: string,
    options?: { readonly requireAvailable: true },
  ): number {
    const row = prepareCached(this.database,
        `
          SELECT thread.backing_state AS backingState, thread.revision, thread.availability,
            inventory.inventory_state AS inventoryState
          FROM application_threads AS thread
          INNER JOIN thread_principal_state AS inventory
            ON inventory.tenant_id = thread.tenant_id
            AND inventory.principal_id = thread.owner_principal_id
            AND inventory.thread_id = thread.id
          WHERE thread.tenant_id = ? AND thread.owner_principal_id = ?
            AND thread.id = ?
        `,
      )
      .get(scope.tenantId, scope.principalId, applicationThreadId) as
      | {
          backingState: string;
          revision: number;
          availability: string;
          inventoryState: string;
        }
      | undefined;
    if (!row) throw new DomainError("not_found", "The thread was not found.");
    if (options?.requireAvailable && (row.availability !== "available" || row.inventoryState === "snoozed")) {
      throw new DomainError("invalid_transition", "Input cannot be delivered in the current thread state.");
    }
    if (row.inventoryState === "archived") {
      throw new DomainError(
        "archived_thread",
        "An archived thread cannot accept queued input.",
      );
    }
    if (row.backingState !== "bound") {
      throw new DomainError(
        "invalid_transition",
        "Only a bound thread can accept queued input.",
      );
    }
    return row.revision;
  }

  #threadRevision(scope: RequestScope, applicationThreadId: string): number {
    const row = prepareCached(this.database,
        `
          SELECT revision
          FROM application_threads
          WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
        `,
      )
      .get(scope.tenantId, scope.principalId, applicationThreadId) as
      { readonly revision: number } | undefined;
    if (!row) throw new DomainError("not_found", "The thread was not found.");
    return row.revision;
  }

  getThreadRevision(scope: RequestScope, applicationThreadId: string): number {
    return this.#boundThreadRevision(scope, applicationThreadId);
  }
}
