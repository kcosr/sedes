import { steerTargetSchema, type SteerTarget } from "../../../shared/protocol/conversation.js";
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";
import { prepareCached } from "../prepared-statements.js";
import { DomainError } from "../../domain/errors.js";
import type { RequestScope } from "../../identity/identity-provider.js";
import {
  threadApplicationOperationSchema,
  threadPerformOperationSchema,
  threadTitleInputSchema,
  type ThreadApplicationOperation,
} from "../../../shared/protocol/api.js";
import type { ThreadPerformAction } from "../../conversations/thread-mutation-gateway.js";
import type { InteractionResponseInput } from "../../backends/contracts.js";
import {
  contextExcerptArraySchema,
  type ContextExcerpt,
} from "../../../shared/protocol/context-excerpts.js";
import {
  parseStoredContextExcerpts,
  sameContextExcerpts,
} from "../context-excerpts-json.js";
import { hasDeliverableComposerInput } from "../../../shared/protocol/conversation.js";
import { interactionResponseInputSchema } from "../../../shared/protocol/backend.js";
import type { ComposerAttachmentDescriptor } from "../../../shared/protocol/composer-attachments.js";
import type { ComposerTaskReference } from "../../../shared/protocol/tasks.js";
import type { MaterializedTaskContext } from "../../domain/materialized-task-contexts.js";
import { threadRenameFingerprint } from "./inventory-repository.js";
import { ComposerAttachmentRepository } from "./composer-attachment-repository.js";
import { activateParkedOrSettledThread } from "./parked-or-settled-thread-activation.js";
import {
  assertMaterializedComposerBytes,
  materializeTaskReferences,
  parseStoredTaskContexts,
  parseStoredTaskReferences,
  sameTaskContexts,
  serializeTaskContexts,
  serializeTaskReferences,
} from "../composer-tasks-json.js";

type RespondOperation = Extract<
  ThreadApplicationOperation,
  { readonly kind: "respond" }
>;

type SteerOperationRecordBase = {
  readonly tenantId: string;
  readonly principalId: string;
  readonly threadId: string;
  readonly mutationId: string;
  readonly applicationOperationId: string;
  readonly reconciliationToken: string;
  readonly expectedThreadRevision: number;
  readonly selectedSkillId: string | null;
  readonly contextExcerpts: ContextExcerpt[];
  readonly attachments: ComposerAttachmentDescriptor[];
  readonly taskContexts: MaterializedTaskContext[];
  readonly target: SteerTarget | null;
  readonly state:
    "prepared" | "uncertain" | "dispatched" | "pending_materialization" | "accepted" | "failed_unknown";
  readonly failureDiagnostic?: string;
  readonly createdAt: number;
};

export type DraftSteerOperationRecord = SteerOperationRecordBase & {
  readonly source: "draft";
  readonly expectedDraftRevision: number;
};

export type QueuedInputSteerOperationRecord = SteerOperationRecordBase & {
  readonly source: "queued_input";
  readonly queuedInputId: string;
  readonly priorQueueState: "pending" | "retry_wait";
  readonly priorNextAttemptAt: number | null;
  readonly priorDiagnostic: string | null;
};

export type SteerOperationRecord =
  DraftSteerOperationRecord | QueuedInputSteerOperationRecord;

export type InterruptOperationRecord = {
  readonly tenantId: string;
  readonly principalId: string;
  readonly threadId: string;
  readonly operationId: string;
  readonly applicationOperationId: string;
  readonly deadlineAt: number;
  readonly state: "prepared" | "uncertain" | "accepted" | "failed_unknown";
  readonly failureDiagnostic?: string;
  readonly createdAt: number;
};

export type BackendActionOperationRecord = {
  readonly tenantId: string;
  readonly principalId: string;
  readonly threadId: string;
  readonly mutationId: string;
  readonly applicationOperationId: string;
  readonly operationKind:
    "conversation_rename" | "conversation_compact" | "conversation_settings";
  readonly action: "rename" | "compact" | "set_setting";
  readonly expectedThreadRevision: number;
  readonly expectedSettingsRevision?: number;
  readonly operation: ThreadPerformAction;
  readonly state: "prepared" | "uncertain" | "accepted";
  readonly createdAt: number;
};

const responseDelegationSchema = z.strictObject({
  responderThreadId: z.string().min(1).max(160),
  grantRevision: z.number().int().nonnegative(),
  decision: z.enum(["allow_once", "deny", "questionnaire"]),
  reason: z.string().max(4096).optional(),
});

export type ResponseDelegation = z.infer<typeof responseDelegationSchema>;
export type DelegatedResponseSummary = Omit<ResponseDelegation, "grantRevision"> & {
  readonly threadId: string;
  readonly createdAt: number;
};

export type InteractionResponseOperationRecord = {
  readonly tenantId: string;
  readonly principalId: string;
  readonly threadId: string;
  readonly operationId: string;
  readonly applicationOperationId: string;
  readonly interactionId: string;
  readonly delegation?: ResponseDelegation;
  readonly response?: RespondOperation["response"];
  readonly backendResponse?: InteractionResponseInput;
  readonly state: "prepared" | "uncertain" | "accepted";
  readonly createdAt: number;
};

export type UncertainThreadOperationCategory =
  | "delivery"
  | "interrupt"
  | "compaction"
  | "rename"
  | "settings"
  | "creation"
  | "automation"
  | "other";

export type UncertainThreadOperationRecord = {
  readonly tenantId: string;
  readonly principalId: string;
  readonly threadId: string;
  readonly mutationId: string;
  readonly operationKind: string;
  readonly category: UncertainThreadOperationCategory;
  readonly diagnostic: string;
  readonly submissionMayHaveBeenAccepted: boolean;
  readonly createdAt: number;
};

type ReceiptRow = {
  readonly tenantId: string;
  readonly principalId: string;
  readonly threadId: string;
  readonly mutationId: string;
  readonly operationKind: string;
  readonly requestFingerprint: string;
  readonly resultCode: string;
  readonly resultJson: string;
  readonly taskContextsJson: string;
  readonly replayable: 0 | 1;
  readonly createdAt: number;
};

type ControlReceiptRow = Omit<ReceiptRow, "requestFingerprint" | "taskContextsJson" | "replayable">;

type SteerResultBase = {
  readonly version: 5;
  readonly applicationOperationId: string;
  readonly reconciliationToken: string;
  readonly expectedThreadRevision: number;
  readonly selectedSkillId: string | null;
  readonly contextExcerpts: ContextExcerpt[];
  readonly target: SteerTarget | null;
  readonly failureDiagnostic?: string;
};

type DraftSteerResult = SteerResultBase & {
  readonly source: "draft";
  readonly expectedDraftRevision: number;
};

type QueuedInputSteerResult = SteerResultBase & {
  readonly source: "queued_input";
  readonly queuedInputId: string;
  readonly priorQueueState: "pending" | "retry_wait";
  readonly priorNextAttemptAt: number | null;
  readonly priorDiagnostic: string | null;
};

type SteerResult = DraftSteerResult | QueuedInputSteerResult;

type InterruptResult = {
  readonly version: 2;
  readonly applicationOperationId: string;
  readonly deadlineAt: number;
  readonly failureDiagnostic?: string;
};

type BackendActionResult = {
  readonly version: 1;
  readonly applicationOperationId: string;
  readonly action: "rename" | "compact" | "set_setting";
  readonly expectedThreadRevision: number;
  readonly expectedSettingsRevision?: number;
  readonly operation: ThreadPerformAction;
};

type InteractionResponseResult = {
  readonly version: 1;
  readonly applicationOperationId: string;
  readonly interactionId: string;
  readonly delegation?: ResponseDelegation;
  readonly response?: RespondOperation["response"];
  readonly backendResponse?: InteractionResponseInput;
};

const rowColumns = `
  tenant_id AS tenantId, principal_id AS principalId,
  thread_id AS threadId, mutation_id AS mutationId,
  operation_kind AS operationKind,
  request_fingerprint AS requestFingerprint,
  result_code AS resultCode, result_json AS resultJson,
  task_contexts_json AS taskContextsJson,
  replayable, created_at AS createdAt
`;

/** Only a live queue reservation owns automatic Steer reconciliation.
 * Keep unmatched receipts visible for recovery, including legacy draft Steers. */
export const automaticallyCheckedSteerSql = `(
  receipt.operation_kind = 'conversation_steer'
  AND json_extract(receipt.result_json, '$.source') IS 'queued_input'
  AND EXISTS (
    SELECT 1 FROM queued_inputs AS q
    WHERE q.tenant_id = receipt.tenant_id AND q.owner_principal_id = receipt.principal_id
      AND q.application_thread_id = receipt.thread_id AND q.id = json_extract(receipt.result_json, '$.queuedInputId')
      AND q.delivery_mode = 'steer' AND q.state IN ('dispatching', 'uncertain')
      AND q.reconciliation_token = receipt.mutation_id
      AND q.reconciliation_token = json_extract(receipt.result_json, '$.applicationOperationId')
      AND q.reconciliation_token = json_extract(receipt.result_json, '$.reconciliationToken')
  )
)`;

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function responseFingerprint(threadId: string, input: {
  interactionId: string;
  delegation?: ResponseDelegation;
  response?: RespondOperation["response"];
}) {
  // Browser action IDs disappear after settlement. A delegated command's
  // semantic choice is already in the grant-bound decision, unlike answers.
  return fingerprint([
    "conversation_interaction_response", threadId, input.interactionId,
    ...(input.delegation ? [responseDelegationSchema.parse(input.delegation)] : []),
    input.delegation && input.delegation.decision !== "questionnaire" ? null : input.response,
  ]);
}

/** A separate receipt key preserves the original queued operation's identity. */
export function queuedInputAbandonmentReceiptId(threadId: string, operationId: string): string {
  return `force_reset_input:${fingerprint([1, threadId, operationId])}`;
}

export function queuedInputAbandonmentFingerprint(threadId: string, queuedInputId: string, operationId: string, resetId: string): string {
  return fingerprint(["queued_input_abandonment", 1, threadId, queuedInputId, operationId, resetId]);
}

function assertOperationNotAbandoned(
  row: Pick<ReceiptRow, "resultCode" | "operationKind">,
  operationKinds: ReadonlySet<string>,
  safeMessage: string,
): void {
  if (row.resultCode === "abandoned" && operationKinds.has(row.operationKind)) {
    throw new DomainError("conflict", safeMessage);
  }
}

const steerOperationKinds = new Set(["conversation_steer"]);
const interruptOperationKinds = new Set(["conversation_interrupt"]);
const backendActionOperationKinds = new Set([
  "conversation_rename",
  "conversation_compact",
  "conversation_settings",
]);
const interactionResponseOperationKinds = new Set([
  "conversation_interaction_response",
]);

function parseSteer(
  row: ReceiptRow,
  attachments: ComposerAttachmentDescriptor[],
): SteerOperationRecord {
  assertOperationNotAbandoned(
    row,
    steerOperationKinds,
    "The steering operation was explicitly abandoned.",
  );
  if (
    row.operationKind !== "conversation_steer" ||
    (row.resultCode !== "prepared" &&
      row.resultCode !== "uncertain" &&
      row.resultCode !== "dispatched" &&
      row.resultCode !== "pending_materialization" &&
      row.resultCode !== "failed_unknown" &&
      row.resultCode !== "accepted")
  ) {
    throw new DomainError(
      "conflict",
      "The steering operation receipt is corrupt.",
    );
  }
  let result: Partial<SteerResult> & Record<string, unknown>;
  try {
    result = JSON.parse(row.resultJson) as Partial<SteerResult> &
      Record<string, unknown>;
  } catch (error) {
    throw new DomainError(
      "conflict",
      "The steering operation receipt is corrupt.",
      false,
      { cause: error },
    );
  }
  if (
    typeof result !== "object" ||
    result === null ||
    result.version !== 5 ||
    (result.source !== "draft" && result.source !== "queued_input") ||
    typeof result.applicationOperationId !== "string" ||
    typeof result.reconciliationToken !== "string" ||
    !Number.isSafeInteger(result.expectedThreadRevision) ||
    (result.selectedSkillId !== null &&
      (typeof result.selectedSkillId !== "string" ||
        result.selectedSkillId.length < 1 ||
        result.selectedSkillId.length > 160)) ||
    (result.target !== null && !steerTargetSchema.safeParse(result.target).success) ||
    (row.resultCode !== "prepared" && result.target === null)
  ) {
    throw new DomainError(
      "conflict",
      "The steering operation receipt is corrupt.",
    );
  }
  const commonKeys = [
    "applicationOperationId",
    "contextExcerpts",
    "target",
    "expectedThreadRevision",
    "reconciliationToken",
    "selectedSkillId",
    "source",
    "version",
    ...(row.resultCode === "failed_unknown" ? ["failureDiagnostic"] : []),
  ];
  if (row.resultCode === "failed_unknown" &&
      (typeof result.failureDiagnostic !== "string" ||
        result.failureDiagnostic.length < 1 || result.failureDiagnostic.length > 500)) {
    throw new DomainError("conflict", "The steering operation receipt is corrupt.");
  }
  const sourceKeys =
    result.source === "draft"
      ? ["expectedDraftRevision"]
      : [
          "priorDiagnostic",
          "priorNextAttemptAt",
          "priorQueueState",
          "queuedInputId",
        ];
  if (
    Object.keys(result).sort().join("\0") !==
    [...commonKeys, ...sourceKeys].sort().join("\0")
  ) {
    throw new DomainError(
      "conflict",
      "The steering operation receipt is corrupt.",
    );
  }
  if (result.source === "draft") {
    if (!Number.isSafeInteger(result.expectedDraftRevision)) {
      throw new DomainError(
        "conflict",
        "The steering operation receipt is corrupt.",
      );
    }
  } else if (
    typeof result.queuedInputId !== "string" ||
    result.queuedInputId.length < 1 ||
    result.queuedInputId.length > 128 ||
    (result.priorQueueState !== "pending" &&
      result.priorQueueState !== "retry_wait") ||
    (result.priorNextAttemptAt !== null &&
      !Number.isSafeInteger(result.priorNextAttemptAt)) ||
    (result.priorQueueState === "pending" &&
      result.priorNextAttemptAt !== null) ||
    (result.priorQueueState === "retry_wait" &&
      !Number.isSafeInteger(result.priorNextAttemptAt)) ||
    (result.priorDiagnostic !== null &&
      (typeof result.priorDiagnostic !== "string" ||
        result.priorDiagnostic.length < 1 ||
        result.priorDiagnostic.length > 500))
  ) {
    throw new DomainError(
      "conflict",
      "The steering operation receipt is corrupt.",
    );
  }
  let contextExcerpts: ContextExcerpt[];
  try {
    contextExcerpts = contextExcerptArraySchema.parse(result.contextExcerpts);
  } catch (error) {
    throw new DomainError(
      "conflict",
      "The steering operation receipt is corrupt.",
      false,
      { cause: error },
    );
  }
  const common: SteerOperationRecordBase = {
    tenantId: row.tenantId,
    principalId: row.principalId,
    threadId: row.threadId,
    mutationId: row.mutationId,
    applicationOperationId: result.applicationOperationId as string,
    reconciliationToken: result.reconciliationToken as string,
    expectedThreadRevision: result.expectedThreadRevision!,
    selectedSkillId: result.selectedSkillId as string | null,
    contextExcerpts,
    attachments,
    taskContexts: parseStoredTaskContexts(row.taskContextsJson),
    target: result.target === null ? null : steerTargetSchema.parse(result.target),
    state: row.resultCode as SteerOperationRecordBase["state"],
    ...(row.resultCode === "failed_unknown" ? { failureDiagnostic: result.failureDiagnostic! } : {}),
    createdAt: row.createdAt,
  };
  if (result.source === "draft") {
    const draftResult = result as Partial<DraftSteerResult>;
    return {
      ...common,
      source: "draft",
      expectedDraftRevision: draftResult.expectedDraftRevision!,
    };
  }
  const queuedResult = result as Partial<QueuedInputSteerResult>;
  return {
    ...common,
    source: "queued_input",
    queuedInputId: queuedResult.queuedInputId!,
    priorQueueState: queuedResult.priorQueueState!,
    priorNextAttemptAt: queuedResult.priorNextAttemptAt!,
    priorDiagnostic: queuedResult.priorDiagnostic!,
  };
}

function parseInterrupt(row: ControlReceiptRow): InterruptOperationRecord {
  assertOperationNotAbandoned(
    row,
    interruptOperationKinds,
    "The interrupt operation was explicitly abandoned.",
  );
  if (
    row.operationKind !== "conversation_interrupt" ||
    (row.resultCode !== "prepared" &&
      row.resultCode !== "uncertain" &&
      row.resultCode !== "accepted" &&
      row.resultCode !== "failed_unknown")
  ) {
    throw new Error("conversation_interrupt_receipt_invalid");
  }
  const result = JSON.parse(row.resultJson) as Partial<InterruptResult>;
  if (
    result.version !== 2 ||
    typeof result.applicationOperationId !== "string" ||
    result.applicationOperationId.length === 0 ||
    !Number.isSafeInteger(result.deadlineAt) ||
    (row.resultCode === "failed_unknown" &&
      (typeof result.failureDiagnostic !== "string" ||
        result.failureDiagnostic.length < 1 || result.failureDiagnostic.length > 500))
  ) {
    throw new Error("conversation_interrupt_receipt_payload_invalid");
  }
  return {
    tenantId: row.tenantId,
    principalId: row.principalId,
    threadId: row.threadId,
    operationId: row.mutationId,
    applicationOperationId: result.applicationOperationId,
    deadlineAt: result.deadlineAt!,
    ...(row.resultCode === "failed_unknown" ? { failureDiagnostic: result.failureDiagnostic! } : {}),
    state: row.resultCode,
    createdAt: row.createdAt,
  };
}

function backendActionFingerprint(threadId: string, input: {
  readonly expectedThreadRevision: number;
  readonly expectedSettingsRevision?: number;
  readonly operation: ThreadPerformAction;
}): string {
  if (input.operation.action === "rename") return threadRenameFingerprint(threadId, input.operation.title);
  return fingerprint([
    "conversation_backend_action", threadId, input.expectedThreadRevision,
    input.expectedSettingsRevision ?? null, input.operation,
  ]);
}

function backendActionOperationKind(
  action: BackendActionResult["action"],
): BackendActionOperationRecord["operationKind"] {
  if (action === "rename") return "conversation_rename";
  if (action === "compact") return "conversation_compact";
  return "conversation_settings";
}

const storedBackendActionSchema = z.union([
  z.strictObject({ action: z.literal("rename"), title: threadTitleInputSchema }),
  threadPerformOperationSchema,
]);

function parseBackendAction(row: ControlReceiptRow): BackendActionOperationRecord {
  assertOperationNotAbandoned(
    row,
    backendActionOperationKinds,
    "The backend action operation was explicitly abandoned.",
  );
  if (
    (row.operationKind !== "conversation_rename" &&
      row.operationKind !== "conversation_compact" &&
      row.operationKind !== "conversation_settings") ||
    (row.resultCode !== "prepared" &&
      row.resultCode !== "uncertain" &&
      row.resultCode !== "accepted")
  ) {
    throw new Error("conversation_backend_action_receipt_invalid");
  }
  const result = JSON.parse(row.resultJson) as Partial<BackendActionResult>;
  const { expectedThreadRevision, expectedSettingsRevision } = result;
  if (
    result.version !== 1 ||
    typeof result.applicationOperationId !== "string" ||
    (result.action !== "rename" && result.action !== "compact" && result.action !== "set_setting") ||
    typeof expectedThreadRevision !== "number" || !Number.isSafeInteger(expectedThreadRevision) || expectedThreadRevision < 0 ||
    (result.action === "set_setting") !== (expectedSettingsRevision !== undefined) ||
    (expectedSettingsRevision !== undefined && (!Number.isSafeInteger(expectedSettingsRevision) || expectedSettingsRevision < 0)) ||
    backendActionOperationKind(result.action) !== row.operationKind
  ) {
    throw new Error("conversation_backend_action_receipt_payload_invalid");
  }
  const operation = storedBackendActionSchema.safeParse(result.operation);
  if (!operation.success || operation.data.action !== result.action ||
      JSON.stringify(operation.data) !== JSON.stringify(result.operation)) {
    throw new Error("conversation_backend_action_operation_invalid");
  }
  return {
    tenantId: row.tenantId,
    principalId: row.principalId,
    threadId: row.threadId,
    mutationId: row.mutationId,
    applicationOperationId: result.applicationOperationId,
    operationKind: row.operationKind,
    action: result.action,
    expectedThreadRevision,
    ...(expectedSettingsRevision === undefined ? {} : { expectedSettingsRevision }),
    operation: operation.data,
    state: row.resultCode,
    createdAt: row.createdAt,
  };
}

function parseInteractionResponse(
  row: ControlReceiptRow,
): InteractionResponseOperationRecord {
  assertOperationNotAbandoned(
    row,
    interactionResponseOperationKinds,
    "The interaction response operation was explicitly abandoned.",
  );
  if (
    row.operationKind !== "conversation_interaction_response" ||
    (row.resultCode !== "prepared" &&
      row.resultCode !== "uncertain" &&
      row.resultCode !== "accepted")
  ) {
    throw new Error("conversation_interaction_response_receipt_invalid");
  }
  const result = JSON.parse(
    row.resultJson,
  ) as Partial<InteractionResponseResult>;
  const delegation = result?.delegation;
  const expectedKeys =
    row.resultCode === "accepted"
      ? ["applicationOperationId", "interactionId", "version"]
      : [
          "applicationOperationId",
          "backendResponse",
          "interactionId",
          "response",
          "version",
        ];
  if (delegation !== undefined) expectedKeys.push("delegation");
  if (
    typeof result !== "object" ||
    result === null ||
    (delegation !== undefined && !responseDelegationSchema.safeParse(delegation).success) ||
    Object.keys(result).sort().join("\0") !== expectedKeys.sort().join("\0") ||
    result.version !== 1 ||
    result.applicationOperationId !== row.mutationId ||
    typeof result.interactionId !== "string" ||
    (row.resultCode !== "accepted" &&
      (typeof result.response !== "object" ||
        result.response === null ||
        typeof result.backendResponse !== "object" ||
        result.backendResponse === null))
  ) {
    throw new Error(
      "conversation_interaction_response_receipt_payload_invalid",
    );
  }
  const parsedOperation = threadApplicationOperationSchema.safeParse({
    kind: "respond",
    operationId: result.applicationOperationId,
    interactionId: result.interactionId,
    response:
      row.resultCode === "accepted"
        ? { kind: "confirmation", confirmed: false }
        : result.response,
  });
  if (
    !parsedOperation.success ||
    parsedOperation.data.kind !== "respond" ||
    (row.resultCode !== "accepted" &&
      JSON.stringify(parsedOperation.data.response) !==
        JSON.stringify(result.response))
  ) {
    throw new Error("conversation_interaction_response_operation_invalid");
  }
  if (row.resultCode !== "accepted") {
    const backendResponse = result.backendResponse!;
    const parsedBackendResponse =
      interactionResponseInputSchema.safeParse(backendResponse);
    if (
      !parsedBackendResponse.success ||
      parsedBackendResponse.data.applicationOperationId !== row.mutationId ||
      (("delegated" in backendResponse && backendResponse.delegated === true) !== !!delegation) ||
      (delegation && (backendResponse.kind !== parsedOperation.data.response.kind ||
        backendResponse.kind !== (delegation.decision === "questionnaire" ? "questionnaire" : "decision"))) ||
      JSON.stringify(parsedBackendResponse.data) !==
        JSON.stringify(backendResponse)
    ) {
      throw new Error(
        "conversation_interaction_response_backend_payload_invalid",
      );
    }
  }
  return {
    tenantId: row.tenantId,
    principalId: row.principalId,
    threadId: row.threadId,
    operationId: row.mutationId,
    applicationOperationId: result.applicationOperationId,
    interactionId: result.interactionId,
    ...(delegation && { delegation }),
    ...(row.resultCode === "accepted"
      ? {}
      : {
          response: (
            parsedOperation as {
              success: true;
              data: RespondOperation;
            }
          ).data.response,
          backendResponse: structuredClone(result.backendResponse!),
        }),
    state: row.resultCode,
    createdAt: row.createdAt,
  };
}

function uncertainCategory(
  operationKind: string,
): UncertainThreadOperationCategory {
  switch (operationKind) {
    case "conversation_input":
    case "conversation_steer":
      return "delivery";
    case "automation_input":
      return "automation";
    case "conversation_interrupt":
      return "interrupt";
    case "conversation_compact":
      return "compaction";
    case "conversation_rename":
      return "rename";
    case "conversation_settings":
      return "settings";
    case "conversation_interaction_response":
      return "other";
    case "conversation_create_submit":
    case "automation_create_submit":
    case "creation_retry":
      return "creation";
    default:
      return "other";
  }
}

function parseUncertain(row: ReceiptRow): UncertainThreadOperationRecord {
  if (row.resultCode !== "uncertain") {
    throw new Error("uncertain_thread_operation_receipt_invalid");
  }
  let diagnostic = "A prior operation may already have been applied.";
  const result = JSON.parse(row.resultJson) as unknown;
  if (
    typeof result === "object" &&
    result !== null &&
    "diagnostic" in result &&
    typeof result.diagnostic === "string" &&
    result.diagnostic.trim().length > 0
  ) {
    diagnostic = result.diagnostic;
  }
  const category = uncertainCategory(row.operationKind);
  return {
    tenantId: row.tenantId,
    principalId: row.principalId,
    threadId: row.threadId,
    mutationId: row.mutationId,
    operationKind: row.operationKind,
    category,
    diagnostic,
    submissionMayHaveBeenAccepted:
      category === "delivery" ||
      category === "automation" ||
      category === "creation",
    createdAt: row.createdAt,
  };
}

export class ConversationOperationRepository {
  readonly #attachments: ComposerAttachmentRepository;

  constructor(readonly database: Database.Database) {
    this.#attachments = new ComposerAttachmentRepository(database);
  }

  prepareRecoverableInteractionResponse(
    scope: RequestScope,
    threadId: string,
    input: {
      readonly operationId: string;
      readonly interactionId: string;
      /** Only a replay of a semantic decision may omit the broker action. */
      readonly response: RespondOperation["response"] | undefined;
      readonly delegation?: ResponseDelegation;
      readonly backendResponse?: InteractionResponseInput;
      readonly now: number;
    },
  ): InteractionResponseOperationRecord {
    const requestFingerprint = responseFingerprint(threadId, input);
    return this.database.transaction(() => {
      const existing = this.#findReceipt(scope, input.operationId);
      if (existing) {
        if (
          existing.threadId !== threadId ||
          existing.operationKind !== "conversation_interaction_response" ||
          existing.requestFingerprint !== requestFingerprint
        ) {
          throw new DomainError(
            "conflict",
            "The operation ID is already used by another operation.",
          );
        }
        return parseInteractionResponse(existing);
      }
      if (!input.response) throw new Error("interaction_response_missing");
      if (this.findRejectedInteractionResponse(scope, threadId, input.operationId)?.delegation) {
        throw new DomainError("conflict", "That delegated response was retired. Review the request again.");
      }
      const result: InteractionResponseResult = {
        version: 1,
        applicationOperationId: input.operationId,
        interactionId: input.interactionId,
        ...(input.delegation && { delegation: input.delegation }),
        response: input.response,
        backendResponse:
          input.backendResponse ??
          (() => {
            throw new Error(
              "conversation_interaction_response_backend_payload_required",
            );
          })(),
      };
      prepareCached(this.database,
          `
            INSERT INTO mutation_receipts(
              tenant_id, principal_id, thread_id, mutation_id,
              operation_kind, request_fingerprint, result_code, result_json,
              replayable, created_at
            )
            VALUES (
              ?, ?, ?, ?, 'conversation_interaction_response',
              ?, 'prepared', ?, 1, ?
            )
          `,
        )
        .run(
          scope.tenantId,
          scope.principalId,
          threadId,
          input.operationId,
          requestFingerprint,
          JSON.stringify(result),
          input.now,
        );
      return this.getInteractionResponse(scope, input.operationId);
    })();
  }

  getInteractionResponse(
    scope: RequestScope,
    operationId: string,
  ): InteractionResponseOperationRecord {
    const row = this.#findReceipt(scope, operationId);
    if (!row || row.operationKind !== "conversation_interaction_response") {
      throw new DomainError(
        "not_found",
        "The interaction response operation was not found.",
      );
    }
    return parseInteractionResponse(row);
  }

  findInteractionResponse(
    scope: RequestScope,
    operationId: string,
  ): InteractionResponseOperationRecord | undefined {
    const row = this.#findReceipt(scope, operationId);
    if (!row) return undefined;
    if (row.operationKind !== "conversation_interaction_response") {
      throw new DomainError(
        "conflict",
        "The operation ID is already used by another operation.",
      );
    }
    return parseInteractionResponse(row);
  }

  recentDelegatedResponses(scope: RequestScope, threadId: string): DelegatedResponseSummary[] {
    const rows = prepareCached(this.database, `
      SELECT ${rowColumns} FROM mutation_receipts
      WHERE tenant_id = ? AND principal_id = ?
        AND operation_kind = 'conversation_interaction_response' AND result_code = 'accepted'
        AND json_type(result_json, '$.delegation') = 'object'
        AND (thread_id = ? OR json_extract(result_json, '$.delegation.responderThreadId') = ?)
      ORDER BY created_at DESC, mutation_id DESC LIMIT 10
    `).all(scope.tenantId, scope.principalId, threadId, threadId) as ReceiptRow[];
    return rows.map(row => {
      const { threadId, createdAt, delegation } = parseInteractionResponse(row);
      const { responderThreadId, decision, reason } = delegation!;
      return { threadId, createdAt, responderThreadId, decision, ...(reason !== undefined && { reason }) };
    });
  }

  markInteractionResponseStarted(
    scope: RequestScope,
    operationId: string,
  ): InteractionResponseOperationRecord {
    prepareCached(this.database,
        `
          UPDATE mutation_receipts
          SET result_code = 'uncertain', replayable = 0
          WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?
            AND operation_kind = 'conversation_interaction_response'
            AND result_code = 'prepared'
        `,
      )
      .run(scope.tenantId, scope.principalId, operationId);
    return this.getInteractionResponse(scope, operationId);
  }

  acceptInteractionResponse(
    scope: RequestScope,
    operationId: string,
  ): InteractionResponseOperationRecord {
    const current = this.getInteractionResponse(scope, operationId);
    prepareCached(this.database,
        `
          UPDATE mutation_receipts
          SET result_code = 'accepted', replayable = 1,
            result_json = ?
          WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?
            AND operation_kind = 'conversation_interaction_response'
            AND result_code IN ('prepared', 'uncertain')
        `,
      )
      .run(
        JSON.stringify({
          version: 1,
          applicationOperationId: current.applicationOperationId,
          interactionId: current.interactionId,
          ...(current.delegation && { delegation: current.delegation }),
        } satisfies InteractionResponseResult),
        scope.tenantId,
        scope.principalId,
        operationId,
      );
    return this.getInteractionResponse(scope, operationId);
  }

  acceptInteractionResponseIfUncertain(
    scope: RequestScope,
    threadId: string,
    input: {
      readonly operationId: string;
      readonly interactionId: string;
      readonly response: RespondOperation["response"];
      readonly delegation?: ResponseDelegation;
    },
  ): boolean {
    const requestFingerprint = responseFingerprint(threadId, input);
    const result = prepareCached(this.database,
        `
          UPDATE mutation_receipts
          SET result_code = 'accepted', replayable = 1,
            result_json = ?
          WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
            AND mutation_id = ?
            AND operation_kind = 'conversation_interaction_response'
            AND request_fingerprint = ? AND result_code = 'uncertain'
        `,
      )
      .run(
        JSON.stringify({
          version: 1,
          applicationOperationId: input.operationId,
          interactionId: input.interactionId,
          ...(input.delegation && { delegation: input.delegation }),
        } satisfies InteractionResponseResult),
        scope.tenantId,
        scope.principalId,
        threadId,
        input.operationId,
        requestFingerprint,
      );
    return result.changes === 1;
  }

  rejectInteractionResponseProvenNotApplied(
    scope: RequestScope,
    operationId: string,
  ): void {
    this.#rejectControl(scope, operationId, "conversation_interaction_response");
  }

  /** Late evidence must not retire a subsequent attempt or an accepted or
   * force-reset receipt, even if the old provider call is still in flight. */
  rejectDelegatedInteractionResponseIfUncertain(
    scope: RequestScope,
    threadId: string,
    input: Omit<RespondOperation, "kind"> & { delegation?: ResponseDelegation },
  ): boolean {
    return this.database.transaction(() => {
      const row = this.#findReceipt(scope, input.operationId);
      if (!input.delegation || row?.operationKind !== "conversation_interaction_response" ||
          row.threadId !== threadId || row.resultCode !== "uncertain" ||
          row.requestFingerprint !== responseFingerprint(threadId, input)) return false;
      this.rejectInteractionResponseProvenNotApplied(scope, input.operationId);
      return true;
    })();
  }

  listUncertainInteractionResponses(
    scope: RequestScope,
  ): InteractionResponseOperationRecord[] {
    return (
      prepareCached(this.database,
          `
            SELECT ${rowColumns}
            FROM mutation_receipts
            WHERE tenant_id = ? AND principal_id = ?
              AND operation_kind = 'conversation_interaction_response'
              AND result_code = 'uncertain'
            ORDER BY created_at, mutation_id
          `,
        )
        .all(scope.tenantId, scope.principalId) as ReceiptRow[]
    ).map(parseInteractionResponse);
  }

  hasUncertainNonSteerOperation(scope: RequestScope, threadId: string, exceptInteractionResponseId?: string): boolean {
    return prepareCached(this.database, `SELECT 1 FROM mutation_receipts
      WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
        AND operation_kind <> 'conversation_steer' AND result_code = 'uncertain'
        AND (? IS NULL OR operation_kind <> 'conversation_interaction_response' OR mutation_id <> ?) LIMIT 1`)
      .get(scope.tenantId, scope.principalId, threadId, exceptInteractionResponseId ?? null, exceptInteractionResponseId ?? null) !== undefined;
  }

  findUncertainInteractionResponseForThread(scope: RequestScope, threadId: string): InteractionResponseOperationRecord | undefined {
    const row = prepareCached(this.database, `SELECT ${rowColumns} FROM mutation_receipts
      WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
        AND operation_kind = 'conversation_interaction_response' AND result_code = 'uncertain'
      ORDER BY created_at, mutation_id LIMIT 1`).get(scope.tenantId, scope.principalId, threadId) as ReceiptRow | undefined;
    return row ? parseInteractionResponse(row) : undefined;
  }

  /** Browser input cleanup excludes unrelated abandoned actions and fork attempts. */
  listAbandonedOperations(scope: RequestScope, threadId: string, operationIds: readonly string[]): string[] {
    // Resolve member identities for presentation only. Do not broaden the
    // exact receipts that authorize provider-side abandonment.
    const parents = prepareCached(this.database, `
      SELECT member.mutation_id AS memberId, parent.mutation_id AS parentId
      FROM queued_inputs AS member
      JOIN queued_inputs AS parent ON parent.tenant_id = member.tenant_id
        AND parent.owner_principal_id = member.owner_principal_id
        AND parent.application_thread_id = member.application_thread_id
        AND parent.id = member.combined_into_id
      WHERE member.tenant_id = ? AND member.owner_principal_id = ? AND member.application_thread_id = ?
        AND member.state = 'combined' AND member.mutation_id IN (SELECT value FROM json_each(?))`)
      .all(scope.tenantId, scope.principalId, threadId, JSON.stringify(operationIds)) as { memberId: string; parentId: string }[];
    const delivery = new Map(parents.map(row => [row.memberId, row.parentId]));
    const deliveryIds = new Set(operationIds.map(id => delivery.get(id) ?? id));
    const abandoned = new Set([...deliveryIds].filter(operationId => {
      // A linked copy materialized under a different ID. Retire just the
      // original browser cards, without claiming the original was unused.
      if (prepareCached(this.database, `SELECT 1 FROM queued_inputs
        WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ?
          AND steer_original_operation_id = ? AND steer_resend_id IS NOT NULL
          AND state = 'accepted' AND backend_correlation = steer_resend_id`)
        .get(scope.tenantId, scope.principalId, threadId, operationId) !== undefined) return true;
      // Explicit cancellation, restoration, failure dismissal, and explicit
      // retry retire this application input even when another client performed
      // them. This is presentation authority, never proof of native nonreceipt.
      if (prepareCached(this.database, `SELECT 1 FROM queued_inputs
        WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ? AND mutation_id = ?
          AND (state = 'cancelled' OR (state = 'failed' AND failure_acknowledged_at IS NOT NULL)) LIMIT 1`)
        .get(scope.tenantId, scope.principalId, threadId, operationId) !== undefined) return true;
      if (this.isSteerAbandoned(scope, threadId, operationId)) return true;
      if (prepareCached(this.database, `SELECT 1 FROM conversation_creation_attempts
        WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ? AND mutation_id = ?
          AND creation_kind = 'first_input'
          AND force_reset_at IS NOT NULL AND force_reset_mutation_id IS NOT NULL LIMIT 1`)
        .get(scope.tenantId, scope.principalId, threadId, operationId) !== undefined) return true;
      return this.#queuedInputAbandonment(scope, threadId, operationId) !== undefined;
    }));
    return operationIds.filter(id => abandoned.has(delivery.get(id) ?? id));
  }

  isOperationAbandoned(scope: RequestScope, threadId: string, operationId: string): boolean {
    if (prepareCached(this.database, `SELECT 1 FROM mutation_receipts
      WHERE tenant_id = ? AND principal_id = ? AND thread_id = ? AND mutation_id = ?
        AND operation_kind <> 'queued_input_abandonment'
        AND result_code = 'abandoned' LIMIT 1`).get(scope.tenantId, scope.principalId, threadId, operationId) !== undefined) return true;
    // First Send uses the creation mutation ID as the backend operation ID,
    // never the attempt ID or native conversation ID. Its explicit reset marker
    // is durable abandonment evidence even when no mutation receipt exists.
    if (prepareCached(this.database, `SELECT 1 FROM conversation_creation_attempts
      WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ? AND mutation_id = ?
        AND force_reset_at IS NOT NULL AND force_reset_mutation_id IS NOT NULL LIMIT 1`)
      .get(scope.tenantId, scope.principalId, threadId, operationId) !== undefined) return true;
    return this.#queuedInputAbandonment(scope, threadId, operationId) !== undefined;
  }

  isSteerAbandoned(scope: RequestScope, threadId: string, operationId: string): boolean {
    return prepareCached(this.database, `SELECT 1 FROM mutation_receipts
      WHERE tenant_id = ? AND principal_id = ? AND thread_id = ? AND mutation_id = ?
        AND operation_kind = 'conversation_steer' AND result_code = 'abandoned'`)
      .get(scope.tenantId, scope.principalId, threadId, operationId) !== undefined;
  }

  /** Both the Steer and its queue entry must have been abandoned by the
   * same confirmed reset. A dismissal is never authority for this decision. */
  isUnacceptedResetSteer(scope: RequestScope, threadId: string, operationId: string): boolean {
    // Manual promotion uses a separate Steer ID. Require the exact durable
    // link before using the queue operation's abandonment marker.
    const link = prepareCached(this.database, `SELECT mutation_id AS queueId FROM queued_inputs
      WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ?
        AND steer_original_operation_id = ?`)
      .get(scope.tenantId, scope.principalId, threadId, operationId) as { queueId: string } | undefined;
    const queueId = link?.queueId ?? operationId;
    const marker = this.#queuedInputAbandonment(scope, threadId, queueId);
    if (!marker || marker.fingerprint !== queuedInputAbandonmentFingerprint(
      threadId, marker.queuedInputId, queueId, marker.resetId,
    )) return false;
    return prepareCached(this.database, `SELECT 1 FROM mutation_receipts AS steer
      JOIN thread_force_reset_receipts AS reset
        ON reset.tenant_id = steer.tenant_id AND reset.principal_id = steer.principal_id
          AND reset.mutation_id = @resetId AND reset.reset_at = @resetAt
      JOIN queued_inputs AS input
        ON input.tenant_id = steer.tenant_id AND input.owner_principal_id = steer.principal_id
          AND input.application_thread_id = steer.thread_id AND input.mutation_id = @queueId
          AND coalesce(input.steer_original_operation_id, input.mutation_id) = steer.mutation_id
          AND input.id = @queuedInputId
      WHERE steer.tenant_id = @tenantId AND steer.principal_id = @principalId
        AND steer.thread_id = @threadId AND steer.mutation_id = @operationId
        AND steer.operation_kind = 'conversation_steer' AND steer.result_code = 'abandoned' AND steer.replayable = 0
        AND json_type(steer.result_json, '$.version') = 'integer' AND json_extract(steer.result_json, '$.version') = 1
        AND json_type(steer.result_json, '$.diagnostic') = 'text'
        AND json_extract(steer.result_json, '$.forceResetMutationId') = @resetId
        AND json_remove(steer.result_json, '$.version', '$.diagnostic', '$.forceResetMutationId') = '{}'
        AND input.state = 'failed' AND input.failure_acknowledged_at = reset.reset_at
        AND input.accepted_at IS NULL AND input.backend_correlation IS NULL
        AND NOT EXISTS (SELECT 1 FROM submission_completion_observations AS observation
          WHERE observation.tenant_id = steer.tenant_id AND observation.owner_principal_id = steer.principal_id
            AND observation.application_thread_id = steer.thread_id
            AND (observation.operation_id IN (input.mutation_id, steer.mutation_id, input.steer_resend_id)
              OR observation.backend_correlation IN (input.mutation_id, steer.mutation_id, input.steer_resend_id)))`)
      .get({ tenantId: scope.tenantId, principalId: scope.principalId, threadId, operationId, queueId,
        queuedInputId: marker.queuedInputId, resetId: marker.resetId, resetAt: marker.resetAt }) !== undefined;
  }

  #queuedInputAbandonment(scope: RequestScope, threadId: string, operationId: string) {
    // Queue failures and their diagnostic text are not abandonment authority.
    // Only the exact marker written atomically by Force Reset qualifies; its
    // authority survives later dismissal or deletion of the original queue row.
    return prepareCached(this.database, `SELECT json_extract(marker.result_json, '$.queuedInputId') AS queuedInputId,
        affected.reset_mutation_id AS resetId, marker.created_at AS resetAt, marker.request_fingerprint AS fingerprint
      FROM mutation_receipts AS marker
      JOIN thread_force_reset_affected_threads AS affected
        ON affected.tenant_id = marker.tenant_id AND affected.principal_id = marker.principal_id
          AND affected.thread_id = marker.thread_id
          AND affected.reset_mutation_id = json_extract(marker.result_json, '$.forceResetMutationId')
      WHERE marker.tenant_id = ? AND marker.principal_id = ? AND marker.thread_id = ? AND marker.mutation_id = ?
        AND marker.operation_kind = 'queued_input_abandonment' AND marker.result_code = 'abandoned' AND marker.replayable = 0
        AND length(CAST(marker.result_json AS BLOB)) <= 4096
        AND json_type(marker.result_json, '$.version') = 'integer'
        AND json_extract(marker.result_json, '$.version') = 1
        AND json_extract(marker.result_json, '$.operationId') = ?
        AND json_type(marker.result_json, '$.forceResetMutationId') = 'text'
        AND json_type(marker.result_json, '$.queuedInputId') = 'text'
        AND length(json_extract(marker.result_json, '$.queuedInputId')) BETWEEN 1 AND 128
        AND json_remove(marker.result_json, '$.version', '$.operationId', '$.queuedInputId', '$.forceResetMutationId') = '{}' LIMIT 1`)
      .get(scope.tenantId, scope.principalId, threadId, queuedInputAbandonmentReceiptId(threadId, operationId), operationId) as
        { queuedInputId: string; resetId: string; resetAt: number; fingerprint: string } | undefined;
  }

  prepareInterrupt(
    scope: RequestScope,
    threadId: string,
    input: {
      readonly operationId: string;
      readonly now: number;
    },
  ): InterruptOperationRecord {
    const requestFingerprint = fingerprint([
      "conversation_interrupt",
      threadId,
    ]);
    return this.database.transaction(() => {
      const existing = this.#findReceipt(scope, input.operationId);
      if (existing) {
        if (
          existing.threadId !== threadId ||
          existing.operationKind !== "conversation_interrupt" ||
          existing.requestFingerprint !== requestFingerprint
        ) {
          throw new DomainError(
            "conflict",
            "The operation ID is already used by another operation.",
          );
        }
        return parseInterrupt(existing);
      }
      if (!Number.isSafeInteger(input.now) || !Number.isSafeInteger(input.now + 30_000)) {
        throw new Error("conversation_interrupt_admission_time_invalid");
      }
      const result: InterruptResult = {
        version: 2,
        applicationOperationId: input.operationId,
        deadlineAt: input.now + 30_000,
      };
      prepareCached(this.database,
          `
            INSERT INTO mutation_receipts(
              tenant_id, principal_id, thread_id, mutation_id,
              operation_kind, request_fingerprint, result_code, result_json,
              replayable, created_at
            )
            VALUES (?, ?, ?, ?, 'conversation_interrupt', ?, 'prepared', ?, 1, ?)
          `,
        )
        .run(
          scope.tenantId,
          scope.principalId,
          threadId,
          input.operationId,
          requestFingerprint,
          JSON.stringify(result),
          input.now,
        );
      // Stop races the original write as well as the background probe.
      // A lost reply after this point must never arm another attempt.
      prepareCached(this.database, `
        UPDATE queued_inputs SET steer_resend_allowed = 0, steer_queue_allowed = 0
        WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ?
          AND ((delivery_mode = 'steer' AND state IN ('dispatching', 'uncertain'))
            OR (state = 'failed' AND steer_queue_allowed = 1 AND failure_acknowledged_at IS NULL))
      `).run(scope.tenantId, scope.principalId, threadId);
      return this.getInterrupt(scope, input.operationId);
    })();
  }

  findInterrupt(
    scope: RequestScope,
    operationId: string,
  ): InterruptOperationRecord | undefined {
    const row = this.#findReceipt(scope, operationId);
    return row?.operationKind === "conversation_interrupt"
      ? parseInterrupt(row)
      : undefined;
  }

  getInterrupt(
    scope: RequestScope,
    operationId: string,
  ): InterruptOperationRecord {
    const record = this.findInterrupt(scope, operationId);
    if (!record) {
      throw new DomainError(
        "not_found",
        "The interrupt operation was not found.",
      );
    }
    return record;
  }

  markInterruptStarted(
    scope: RequestScope,
    operationId: string,
  ): InterruptOperationRecord {
    return this.database.transaction(() => {
      const current = this.getInterrupt(scope, operationId);
      if (current.state === "prepared") {
        prepareCached(this.database,
            `
              UPDATE mutation_receipts
              SET result_code = 'uncertain', replayable = 0
              WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?
                AND operation_kind = 'conversation_interrupt'
                AND result_code = 'prepared'
            `,
          )
          .run(scope.tenantId, scope.principalId, operationId);
      }
      return this.getInterrupt(scope, operationId);
    })();
  }

  acceptInterrupt(
    scope: RequestScope,
    operationId: string,
  ): InterruptOperationRecord {
    return this.database.transaction(() => {
      const current = this.getInterrupt(scope, operationId);
      if (current.state !== "accepted") {
        prepareCached(this.database,
            `
              UPDATE mutation_receipts
              SET result_code = 'accepted', replayable = 1
              WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?
                AND operation_kind = 'conversation_interrupt'
                AND result_code IN ('prepared', 'uncertain')
            `,
          )
          .run(scope.tenantId, scope.principalId, operationId);
      }
      return this.getInterrupt(scope, operationId);
    })();
  }

  rejectInterruptProvenNotApplied(
    scope: RequestScope,
    operationId: string,
  ): void {
    this.database.transaction(() => {
      const current = this.getInterrupt(scope, operationId);
      if (current.state === "accepted" || current.state === "failed_unknown") {
        throw new DomainError(
          "conflict",
          "A terminal interrupt cannot be rejected.",
        );
      }
      this.#rejectControl(scope, operationId, "conversation_interrupt");
    })();
  }

  /** Expiry is durable and independent of a provider or projection becoming available. */
  expireInterrupts(scope: RequestScope, now: number, threadId?: string): readonly string[] {
    return this.database.transaction(() => {
      const parameters = [scope.tenantId, scope.principalId, now, ...(threadId ? [threadId] : [])];
      const predicate = `tenant_id = ? AND principal_id = ?
        AND operation_kind = 'conversation_interrupt'
        AND json_extract(result_json, '$.deadlineAt') <= ?
        ${threadId ? "AND thread_id = ?" : ""}`;
      const affected = prepareCached(this.database, `SELECT DISTINCT thread_id AS threadId FROM mutation_receipts
        WHERE ${predicate} AND result_code IN ('prepared', 'uncertain')`).all(...parameters) as { threadId: string }[];
      // Prepared proves that no provider effect was attempted. Its deletion is
      // the same safe refusal policy used by other undispatched operations.
      prepareCached(this.database, `DELETE FROM mutation_receipts
        WHERE ${predicate} AND result_code = 'prepared'`).run(...parameters);
      prepareCached(this.database, `UPDATE mutation_receipts
        SET result_code = 'failed_unknown', replayable = 1,
          result_json = json_set(result_json, '$.failureDiagnostic',
            'Stop reached its deadline without a confirmed outcome. You may issue a new Stop.')
        WHERE ${predicate} AND result_code = 'uncertain'`).run(...parameters);
      return affected.map(row => row.threadId);
    })();
  }

  /** A completed draft rename stays authoritative after first-send creates a native binding. */
  isAcceptedRename(scope: RequestScope, threadId: string, input: {
    readonly mutationId: string;
    readonly title: string;
  }): boolean {
    const receipt = this.#findReceipt(scope, input.mutationId);
    if (!receipt) return false;
    // Force reset erases the title. Its reserved ID still rejects retries after an upgrade.
    if (receipt.threadId === threadId && receipt.operationKind === "conversation_rename" && receipt.resultCode === "abandoned") {
      throw new DomainError("conflict", "The rename operation was explicitly abandoned.");
    }
    const draft = receipt.operationKind === "rename_thread";
    const expected = threadRenameFingerprint(threadId, input.title);
    if (
      receipt.threadId !== threadId || receipt.requestFingerprint !== expected ||
      (!draft && receipt.operationKind !== "conversation_rename")
    ) {
      throw new DomainError("conflict", "The mutation ID is already used by another operation.");
    }
    return draft ? receipt.resultCode === "completed" : parseBackendAction(receipt).state === "accepted";
  }

  prepareBackendAction(
    scope: RequestScope,
    threadId: string,
    input: {
      readonly mutationId: string;
      readonly expectedThreadRevision: number;
      readonly expectedSettingsRevision?: number;
      readonly operation: ThreadPerformAction;
      readonly now: number;
    },
  ): BackendActionOperationRecord {
    if (input.operation.action === "perform_provider_feature") {
      throw new Error("provider_feature_requires_dedicated_receipt");
    }
    const operation = input.operation;
    const requestFingerprint = backendActionFingerprint(threadId, input);
    const operationKind = backendActionOperationKind(operation.action);
    return this.database.transaction(() => {
      const existing = this.#findReceipt(scope, input.mutationId);
      if (existing) {
        if (
          existing.threadId !== threadId ||
          existing.operationKind !== operationKind ||
          existing.requestFingerprint !== requestFingerprint
        ) {
          throw new DomainError(
            "conflict",
            "The mutation ID is already used by another operation.",
          );
        }
        return parseBackendAction(existing);
      }
      const result: BackendActionResult = {
        version: 1,
        applicationOperationId: input.mutationId,
        action: operation.action,
        expectedThreadRevision: input.expectedThreadRevision,
        operation,
        ...(input.expectedSettingsRevision === undefined
          ? {}
          : {
              expectedSettingsRevision: input.expectedSettingsRevision,
            }),
      };
      prepareCached(this.database,
          `
            INSERT INTO mutation_receipts(
              tenant_id, principal_id, thread_id, mutation_id,
              operation_kind, request_fingerprint, result_code, result_json,
              replayable, created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, 'prepared', ?, 1, ?)
          `,
        )
        .run(
          scope.tenantId,
          scope.principalId,
          threadId,
          input.mutationId,
          operationKind,
          requestFingerprint,
          JSON.stringify(result),
          input.now,
        );
      return this.getBackendAction(scope, input.mutationId);
    })();
  }

  findBackendAction(
    scope: RequestScope,
    mutationId: string,
  ): BackendActionOperationRecord | undefined {
    const row = this.#findReceipt(scope, mutationId);
    return row &&
      (row.operationKind === "conversation_rename" ||
        row.operationKind === "conversation_compact" ||
        row.operationKind === "conversation_settings")
      ? parseBackendAction(row)
      : undefined;
  }

  getBackendAction(
    scope: RequestScope,
    mutationId: string,
  ): BackendActionOperationRecord {
    const record = this.findBackendAction(scope, mutationId);
    if (!record) {
      throw new DomainError(
        "not_found",
        "The backend action operation was not found.",
      );
    }
    return record;
  }

  markBackendActionStarted(
    scope: RequestScope,
    mutationId: string,
  ): BackendActionOperationRecord {
    return this.database.transaction(() => {
      const current = this.getBackendAction(scope, mutationId);
      if (current.state === "prepared") {
        prepareCached(this.database,
            `
              UPDATE mutation_receipts
              SET result_code = 'uncertain', replayable = 0
              WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?
                AND operation_kind = ?
                AND result_code = 'prepared'
            `,
          )
          .run(
            scope.tenantId,
            scope.principalId,
            mutationId,
            current.operationKind,
          );
      }
      return this.getBackendAction(scope, mutationId);
    })();
  }

  acceptBackendAction(
    scope: RequestScope,
    mutationId: string,
  ): BackendActionOperationRecord {
    return this.database.transaction(() => {
      const current = this.getBackendAction(scope, mutationId);
      if (current.state !== "accepted") {
        prepareCached(this.database,
            `
              UPDATE mutation_receipts
              SET result_code = 'accepted', replayable = 1
              WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?
                AND operation_kind = ?
                AND result_code IN ('prepared', 'uncertain')
            `,
          )
          .run(
            scope.tenantId,
            scope.principalId,
            mutationId,
            current.operationKind,
          );
      }
      return this.getBackendAction(scope, mutationId);
    })();
  }

  rejectBackendActionProvenNotApplied(
    scope: RequestScope,
    mutationId: string,
  ): void {
    this.database.transaction(() => {
      const current = this.getBackendAction(scope, mutationId);
      if (current.state === "accepted") {
        throw new DomainError(
          "conflict",
          "An accepted backend action cannot be rejected.",
        );
      }
      this.#rejectControl(scope, mutationId, current.operationKind);
    })();
  }

  prepareSteer(
    scope: RequestScope,
    threadId: string,
    input: {
      readonly mutationId: string;
      readonly text: string;
      readonly selectedSkillId?: string;
      readonly contextExcerpts: readonly ContextExcerpt[];
      readonly attachmentIds: readonly string[];
      readonly taskReferences: readonly ComposerTaskReference[];
      readonly expectedThreadRevision: number;
      readonly expectedDraftRevision: number;
      readonly now: number;
    },
  ): DraftSteerOperationRecord {
    const requestFingerprint = fingerprint([
      "conversation_steer",
      threadId,
      input.text,
      input.expectedThreadRevision,
      input.expectedDraftRevision,
      input.selectedSkillId ?? null,
      input.contextExcerpts,
      input.attachmentIds,
      input.taskReferences,
    ]);
    return this.database.transaction(() => {
      const existing = this.#findReceipt(scope, input.mutationId);
      if (existing) {
        if (
          existing.threadId !== threadId ||
          existing.operationKind !== "conversation_steer" ||
          existing.requestFingerprint !== requestFingerprint
        ) {
          throw new DomainError(
            "conflict",
            "The mutation ID is already used by another operation.",
          );
        }
        const replay = this.#parseSteer(scope, existing);
        if (replay.source !== "draft") {
          throw new DomainError(
            "conflict",
            "The mutation ID is already used by another operation.",
          );
        }
        return replay;
      }
      if (this.hasBlockingSteer(scope, threadId)) {
        throw new DomainError(
          "invalid_transition",
          "Wait for the previous steering input to appear before steering again.",
        );
      }
      const thread = prepareCached(this.database,
          `
            SELECT revision, backing_state AS backingState
            FROM application_threads
            WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
          `,
        )
        .get(scope.tenantId, scope.principalId, threadId) as
        | { readonly revision: number; readonly backingState: string }
        | undefined;
      const draft = prepareCached(this.database,
          `
            SELECT text, selected_skill_id AS selectedSkillId,
              context_excerpts_json AS contextExcerptsJson,
              task_references_json AS taskReferencesJson, revision
            FROM thread_drafts
            WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
          `,
        )
        .get(scope.tenantId, scope.principalId, threadId) as
        | {
            readonly text: string;
            readonly selectedSkillId: string | null;
            readonly contextExcerptsJson: string;
            readonly taskReferencesJson: string;
            readonly revision: number;
          }
        | undefined;
      if (!thread || !draft) {
        throw new DomainError("not_found", "The thread was not found.");
      }
      const storedContextExcerpts = parseStoredContextExcerpts(
        draft.contextExcerptsJson,
      );
      const storedTaskReferences = parseStoredTaskReferences(
        draft.taskReferencesJson,
      );
      if (
        thread.backingState !== "bound" ||
        thread.revision !== input.expectedThreadRevision
      ) {
        throw new DomainError(
          "conflict",
          "The thread changed before it could be steered.",
        );
      }
      if (
        draft.revision !== input.expectedDraftRevision ||
        draft.text !== input.text ||
        draft.selectedSkillId !== (input.selectedSkillId ?? null) ||
        !sameContextExcerpts(storedContextExcerpts, input.contextExcerpts) ||
        serializeTaskReferences(storedTaskReferences) !==
          serializeTaskReferences(input.taskReferences) ||
        this.#attachments
          .descriptorsForOwner(scope, { kind: "draft", threadId })
          .map(({ id }) => id)
          .join("\0") !== input.attachmentIds.join("\0") ||
        !hasDeliverableComposerInput({
          text: draft.text,
          selectedSkillId: draft.selectedSkillId,
          contextExcerpts: storedContextExcerpts,
          attachments: input.attachmentIds,
          taskReferences: storedTaskReferences,
        })
      ) {
        throw new DomainError(
          "draft_revision_conflict",
          "The composer changed or is empty.",
        );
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
      const result: DraftSteerResult = {
        version: 5,
        source: "draft",
        applicationOperationId: input.mutationId,
        reconciliationToken: input.mutationId,
        expectedThreadRevision: input.expectedThreadRevision,
        expectedDraftRevision: input.expectedDraftRevision,
        selectedSkillId: input.selectedSkillId ?? null,
        contextExcerpts: contextExcerptArraySchema.parse(input.contextExcerpts),
        target: null,
      };
      this.#attachments.replaceOwnerLinks(
        scope,
        { kind: "operation", threadId, mutationId: input.mutationId },
        input.attachmentIds,
      );
      prepareCached(this.database,
          `
            INSERT INTO mutation_receipts(
              tenant_id, principal_id, thread_id, mutation_id,
              operation_kind, request_fingerprint, result_code, result_json,
              task_contexts_json, replayable, created_at
            )
            VALUES (?, ?, ?, ?, 'conversation_steer', ?, 'prepared', ?, ?, 1, ?)
          `,
        )
        .run(
          scope.tenantId,
          scope.principalId,
          threadId,
          input.mutationId,
          requestFingerprint,
          JSON.stringify(result),
          serializeTaskContexts(taskContexts),
          input.now,
        );
      const prepared = this.getSteer(scope, input.mutationId);
      if (prepared.source !== "draft") {
        throw new Error("draft_steer_receipt_source_mismatch");
      }
      return prepared;
    })();
  }

  prepareQueuedInputSteer(
    scope: RequestScope,
    threadId: string,
    input: {
      readonly mutationId: string;
      readonly queuedInputId: string;
      readonly text: string;
      readonly selectedSkillId?: string;
      readonly contextExcerpts: readonly ContextExcerpt[];
      readonly attachmentIds: readonly string[];
      readonly taskContexts: readonly MaterializedTaskContext[];
      readonly expectedThreadRevision: number;
      readonly priorQueueState: "pending" | "retry_wait";
      readonly priorNextAttemptAt: number | null;
      readonly priorDiagnostic: string | null;
      readonly now: number;
    },
  ): QueuedInputSteerOperationRecord {
    if (
      (input.priorQueueState === "pending" &&
        input.priorNextAttemptAt !== null) ||
      (input.priorQueueState === "retry_wait" &&
        input.priorNextAttemptAt === null) ||
      !Number.isSafeInteger(input.expectedThreadRevision) ||
      input.expectedThreadRevision < 0 ||
      input.expectedThreadRevision === Number.MAX_SAFE_INTEGER
    ) {
      throw new DomainError(
        "conflict",
        "The queued-input Steer reservation boundary is invalid.",
      );
    }
    const requestFingerprint = fingerprint([
      "conversation_steer",
      "queued_input",
      threadId,
      input.queuedInputId,
      input.text,
      input.expectedThreadRevision,
      input.selectedSkillId ?? null,
      input.contextExcerpts,
      input.attachmentIds,
      input.taskContexts,
      input.priorQueueState,
      input.priorNextAttemptAt,
      input.priorDiagnostic,
    ]);
    return this.database.transaction(() => {
      const existing = this.#findReceipt(scope, input.mutationId);
      if (existing) {
        if (
          existing.threadId !== threadId ||
          existing.operationKind !== "conversation_steer" ||
          existing.requestFingerprint !== requestFingerprint
        ) {
          throw new DomainError(
            "conflict",
            "The mutation ID is already used by another operation.",
          );
        }
        const replay = this.#parseSteer(scope, existing);
        if (replay.source !== "queued_input") {
          throw new DomainError(
            "conflict",
            "The mutation ID is already used by another operation.",
          );
        }
        return replay;
      }
      // Queue-owned Steers awaiting materialization may coexist; the provider
      // is still invoked serially, so an in-flight or uncertain one blocks.
      if (this.hasBlockingSteer(scope, threadId, "steer")) {
        throw new DomainError(
          "invalid_transition",
          "Wait for the previous steering input to reach the backend before steering again.",
        );
      }
      if (
        !hasDeliverableComposerInput({
          ...input,
          attachments: input.attachmentIds,
          taskContexts: input.taskContexts,
        }) ||
        input.queuedInputId.length < 1 ||
        input.queuedInputId.length > 128 ||
        (input.priorDiagnostic !== null &&
          (input.priorDiagnostic.length < 1 ||
            input.priorDiagnostic.length > 500))
      ) {
        throw new DomainError(
          "invalid_transition",
          "The queued-input Steer receipt is invalid.",
        );
      }
      const queued = prepareCached(this.database,
          `
            SELECT text, selected_skill_id AS selectedSkillId,
              context_excerpts_json AS contextExcerptsJson,
              task_contexts_json AS taskContextsJson
            FROM queued_inputs
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND application_thread_id = ? AND id = ?
              AND state = 'dispatching' AND delivery_mode = 'steer'
              AND reconciliation_token = ? AND trigger_kind = 'user'
              AND EXISTS (
                SELECT 1 FROM application_threads AS thread
                WHERE thread.tenant_id = queued_inputs.tenant_id
                  AND thread.owner_principal_id = queued_inputs.owner_principal_id
                  AND thread.id = queued_inputs.application_thread_id
                  AND thread.backing_state = 'bound'
                  AND thread.revision = ?
              )
          `,
        )
        .get(
          scope.tenantId,
          scope.principalId,
          threadId,
          input.queuedInputId,
          input.mutationId,
          input.expectedThreadRevision + 1,
        ) as
        | {
            readonly text: string;
            readonly selectedSkillId: string | null;
            readonly contextExcerptsJson: string;
            readonly taskContextsJson: string;
          }
        | undefined;
      if (
        !queued ||
        queued.text !== input.text ||
        queued.selectedSkillId !== (input.selectedSkillId ?? null) ||
        !sameContextExcerpts(
          parseStoredContextExcerpts(queued.contextExcerptsJson),
          input.contextExcerpts,
        ) ||
        !sameTaskContexts(
          parseStoredTaskContexts(queued.taskContextsJson),
          input.taskContexts,
        ) ||
        this.#attachments
          .descriptorsForOwner(scope, {
            kind: "queue",
            threadId,
            queuedInputId: input.queuedInputId,
          })
          .map(({ id }) => id)
          .join("\0") !== input.attachmentIds.join("\0")
      ) {
        throw new DomainError(
          "invalid_transition",
          "The queued input changed before its Steer receipt was prepared.",
        );
      }
      const result: QueuedInputSteerResult = {
        version: 5,
        source: "queued_input",
        applicationOperationId: input.mutationId,
        reconciliationToken: input.mutationId,
        expectedThreadRevision: input.expectedThreadRevision,
        selectedSkillId: input.selectedSkillId ?? null,
        contextExcerpts: contextExcerptArraySchema.parse(input.contextExcerpts),
        target: null,
        queuedInputId: input.queuedInputId,
        priorQueueState: input.priorQueueState,
        priorNextAttemptAt: input.priorNextAttemptAt,
        priorDiagnostic: input.priorDiagnostic,
      };
      this.#attachments.replaceOwnerLinks(
        scope,
        { kind: "operation", threadId, mutationId: input.mutationId },
        input.attachmentIds,
      );
      prepareCached(this.database,
          `
            INSERT INTO mutation_receipts(
              tenant_id, principal_id, thread_id, mutation_id,
              operation_kind, request_fingerprint, result_code, result_json,
              task_contexts_json, replayable, created_at
            )
            VALUES (?, ?, ?, ?, 'conversation_steer', ?, 'prepared', ?, ?, 1, ?)
          `,
        )
        .run(
          scope.tenantId,
          scope.principalId,
          threadId,
          input.mutationId,
          requestFingerprint,
          JSON.stringify(result),
          serializeTaskContexts(input.taskContexts),
          input.now,
        );
      const prepared = this.getSteer(scope, input.mutationId);
      if (prepared.source !== "queued_input") {
        throw new Error("queued_input_steer_receipt_source_mismatch");
      }
      return prepared;
    })();
  }

  markSteerSubmissionStarted(
    scope: RequestScope,
    mutationId: string,
    target: SteerTarget,
  ): SteerOperationRecord {
    if (!steerTargetSchema.safeParse(target).success) {
      throw new DomainError(
        "invalid_transition",
        "A steering operation requires an active turn.",
      );
    }
    return this.database.transaction(() => {
      const current = this.getSteer(scope, mutationId);
      if (current.state === "prepared") {
        const common: SteerResultBase = {
          version: 5,
          applicationOperationId: current.applicationOperationId,
          reconciliationToken: current.reconciliationToken,
          expectedThreadRevision: current.expectedThreadRevision,
          selectedSkillId: current.selectedSkillId,
          contextExcerpts: current.contextExcerpts,
          target,
        };
        const result: SteerResult =
          current.source === "draft"
            ? {
                ...common,
                source: "draft",
                expectedDraftRevision: current.expectedDraftRevision,
              }
            : {
                ...common,
                source: "queued_input",
                queuedInputId: current.queuedInputId,
                priorQueueState: current.priorQueueState,
                priorNextAttemptAt: current.priorNextAttemptAt,
                priorDiagnostic: current.priorDiagnostic,
              };
        prepareCached(this.database,
            `
              UPDATE mutation_receipts
              SET result_code = 'uncertain', result_json = ?, replayable = 0
              WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?
                AND operation_kind = 'conversation_steer'
                AND result_code = 'prepared'
            `,
          )
          .run(
            JSON.stringify(result),
            scope.tenantId,
            scope.principalId,
            mutationId,
          );
      }
      const started = this.getSteer(scope, mutationId);
      if (JSON.stringify(started.target) !== JSON.stringify(target)) {
        throw new DomainError(
          "conflict",
          "The steering operation targets another active turn.",
        );
      }
      return started;
    })();
  }

  /** Native staging remains proven even if a later observation can only confirm ownership. */
  markSteerInFlight(
    scope: RequestScope,
    mutationId: string,
    now: number,
    state: "dispatched" | "pending_materialization",
  ): SteerOperationRecord {
    return this.database.transaction(() => {
      const current = this.getSteer(scope, mutationId);
      if (current.state === state || current.state === "pending_materialization") return current;
      if (current.state !== "uncertain" && current.state !== "dispatched") {
        throw new DomainError(
          "invalid_transition",
          "The steering operation cannot await materialization from its current state.",
        );
      }
      const changed = prepareCached(this.database,
          `
            UPDATE mutation_receipts
            SET result_code = ?, replayable = 1
            WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?
              AND operation_kind = 'conversation_steer'
              AND result_code IN ('uncertain', 'dispatched')
          `,
        )
        .run(state, scope.tenantId, scope.principalId, mutationId);
      if (changed.changes !== 1) {
        throw new DomainError(
          "conflict",
          "The steering operation changed before materialization could be recorded.",
        );
      }
      if (current.source === "draft") {
        prepareCached(this.database,
            `
              UPDATE application_threads
              SET revision = revision + 1, updated_at = ?
              WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
            `,
          )
          .run(now, scope.tenantId, scope.principalId, current.threadId);
      }
      return this.getSteer(scope, mutationId);
    })();
  }

  markSteerMaterializationUncertain(
    scope: RequestScope,
    mutationId: string,
    now: number,
  ): SteerOperationRecord {
    return this.database.transaction(() => {
      const current = this.getSteer(scope, mutationId);
      if (current.state === "uncertain") return current;
      if (current.state !== "dispatched" && current.state !== "pending_materialization") {
        throw new DomainError(
          "invalid_transition",
          "Only a pending steering operation can require materialization recovery.",
        );
      }
      prepareCached(this.database, `
        UPDATE mutation_receipts
        SET result_code = 'uncertain', replayable = 0
        WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?
          AND operation_kind = 'conversation_steer'
          AND result_code IN ('dispatched', 'pending_materialization')
      `).run(scope.tenantId, scope.principalId, mutationId);
      if (current.source === "draft") {
        prepareCached(this.database, `
          UPDATE application_threads SET revision = revision + 1, updated_at = ?
          WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
        `).run(now, scope.tenantId, scope.principalId, current.threadId);
      }
      return this.getSteer(scope, mutationId);
    })();
  }

  failSteerUnknown(
    scope: RequestScope,
    mutationId: string,
    diagnostic: string,
    now: number,
  ): SteerOperationRecord {
    return this.database.transaction(() => {
      const current = this.getSteer(scope, mutationId);
      if (current.state === "failed_unknown") return current;
      if ((current.target?.kind !== "conversation" && current.source !== "queued_input") ||
          (current.state !== "pending_materialization" && current.state !== "dispatched" && current.state !== "uncertain") ||
          diagnostic.length < 1 || diagnostic.length > 500) {
        throw new DomainError("invalid_transition", "This steering operation cannot close with an unknown outcome.");
      }
      prepareCached(this.database, `
        UPDATE mutation_receipts
        SET result_code = 'failed_unknown', replayable = 1,
          result_json = json_set(result_json, '$.failureDiagnostic', ?)
        WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?
          AND operation_kind = 'conversation_steer'
          AND result_code IN ('dispatched', 'pending_materialization', 'uncertain')
      `).run(diagnostic, scope.tenantId, scope.principalId, mutationId);
      if (current.source === "draft") {
        prepareCached(this.database, `
          UPDATE application_threads SET revision = revision + 1, updated_at = ?
          WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
        `).run(now, scope.tenantId, scope.principalId, current.threadId);
      }
      return this.getSteer(scope, mutationId);
    })();
  }

  acceptSteer(
    scope: RequestScope,
    mutationId: string,
    now: number,
  ): SteerOperationRecord {
    return this.database.transaction(() => {
      const current = this.getSteer(scope, mutationId);
      if (current.state === "accepted") return current;
      if (current.state === "failed_unknown" && !this.#canAcceptFailedSteer(scope, current)) {
        throw new DomainError("invalid_transition", "The steering operation was closed with an unknown outcome.");
      }
      prepareCached(this.database,
          `
            UPDATE mutation_receipts
            SET result_code = 'accepted', replayable = 1,
              result_json = json_remove(result_json, '$.failureDiagnostic')
            WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?
              AND operation_kind = 'conversation_steer'
              AND result_code IN ('prepared', 'uncertain', 'dispatched', 'pending_materialization', 'failed_unknown')
          `,
        )
        .run(scope.tenantId, scope.principalId, mutationId);
      if (current.source === "draft") {
        this.#attachments.replaceOwnerLinks(
          scope,
          { kind: "draft", threadId: current.threadId },
          [],
        );
        prepareCached(this.database,
            `
              UPDATE thread_drafts
              SET text = '', selected_skill_id = NULL,
                context_excerpts_json = '[]', task_references_json = '[]',
                updated_at = ?,
                revision = revision + 1
              WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
                AND revision = ?
            `,
          )
          .run(
            now,
            scope.tenantId,
            scope.principalId,
            current.threadId,
            current.expectedDraftRevision,
          );
        prepareCached(this.database,
            `
              UPDATE application_threads
              SET revision = revision + 1, last_activity_at = ?, updated_at = ?
              WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
            `,
          )
          .run(now, now, scope.tenantId, scope.principalId, current.threadId);
      }
      activateParkedOrSettledThread(
        this.database,
        scope,
        current.threadId,
        now,
      );
      return this.getSteer(scope, mutationId);
    })();
  }

  rejectSteerBeforeAcceptance(scope: RequestScope, mutationId: string): void {
    this.database.transaction(() => {
      const current = this.getSteer(scope, mutationId);
      if (current.state === "accepted" || current.state === "failed_unknown") {
        throw new DomainError(
          "conflict",
          "A closed steering operation cannot be rejected.",
        );
      }
      prepareCached(this.database,
          `
            DELETE FROM mutation_receipts
            WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?
              AND operation_kind = 'conversation_steer'
          `,
        )
        .run(scope.tenantId, scope.principalId, mutationId);
    })();
  }

  rejectPendingMaterializationSteer(
    scope: RequestScope,
    mutationId: string,
    now: number,
  ): void {
    this.database.transaction(() => {
      const current = this.getSteer(scope, mutationId);
      if (current.state !== "dispatched" && current.state !== "pending_materialization") {
        throw new DomainError(
          "invalid_transition",
          "Only a pending steering operation can be closed as not materialized.",
        );
      }
      const deleted = prepareCached(this.database,
          `
            DELETE FROM mutation_receipts
            WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?
              AND operation_kind = 'conversation_steer'
              AND result_code IN ('dispatched', 'pending_materialization')
          `,
        )
        .run(scope.tenantId, scope.principalId, mutationId);
      if (deleted.changes !== 1) {
        throw new DomainError(
          "conflict",
          "The pending steering operation changed during reconciliation.",
        );
      }
      if (current.source === "draft") {
        prepareCached(this.database,
            `
              UPDATE application_threads
              SET revision = revision + 1, updated_at = ?
              WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
            `,
          )
          .run(now, scope.tenantId, scope.principalId, current.threadId);
      }
    })();
  }

  getSteer(scope: RequestScope, mutationId: string): SteerOperationRecord {
    const row = this.#findReceipt(scope, mutationId);
    if (!row || row.operationKind !== "conversation_steer") {
      throw new DomainError(
        "not_found",
        "The steering operation was not found.",
      );
    }
    return this.#parseSteer(scope, row);
  }

  findSteer(
    scope: RequestScope,
    mutationId: string,
  ): SteerOperationRecord | undefined {
    const row = this.#findReceipt(scope, mutationId);
    if (!row) return undefined;
    if (row.operationKind !== "conversation_steer") {
      throw new DomainError(
        "conflict",
        "The mutation ID is already used by another operation.",
      );
    }
    return this.#parseSteer(scope, row);
  }

  findUncertainSteer(
    scope: RequestScope,
    threadId: string,
  ): DraftSteerOperationRecord | undefined {
    const row = prepareCached(this.database,
        `
          SELECT ${rowColumns}
          FROM mutation_receipts
          WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
            AND operation_kind = 'conversation_steer'
            AND result_code = 'uncertain'
          ORDER BY created_at DESC, mutation_id DESC
          LIMIT 1
        `,
      )
      .get(scope.tenantId, scope.principalId, threadId) as
      ReceiptRow | undefined;
    if (!row) return undefined;
    const receipt = this.#parseSteer(scope, row);
    return receipt.source === "draft" ? receipt : undefined;
  }

  findPendingMaterializationSteer(
    scope: RequestScope,
    threadId: string,
  ): SteerOperationRecord | undefined {
    const row = prepareCached(this.database,
        `
          SELECT ${rowColumns}
          FROM mutation_receipts
          WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
            AND operation_kind = 'conversation_steer'
            AND result_code IN ('dispatched', 'pending_materialization')
          ORDER BY created_at, mutation_id
          LIMIT 1
        `,
      )
      .get(scope.tenantId, scope.principalId, threadId) as
      ReceiptRow | undefined;
    return row ? this.#parseSteer(scope, row) : undefined;
  }

  findAwaitingSteerSubmission(
    scope: RequestScope,
    threadId: string,
    applicationOperationId: string,
  ): SteerOperationRecord | undefined {
    const row = prepareCached(this.database,
        `
          SELECT ${rowColumns}
          FROM mutation_receipts
          WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
            AND mutation_id = ?
            AND operation_kind = 'conversation_steer'
            AND result_code IN ('uncertain', 'dispatched', 'pending_materialization', 'failed_unknown')
          LIMIT 1
        `,
      )
      .get(
        scope.tenantId,
        scope.principalId,
        threadId,
        applicationOperationId,
      ) as ReceiptRow | undefined;
    if (!row) return undefined;
    const receipt = this.#parseSteer(scope, row);
    if (receipt.state === "failed_unknown" && !this.#canAcceptFailedSteer(scope, receipt)) {
      return undefined;
    }
    return receipt.applicationOperationId === applicationOperationId
      ? receipt
      : undefined;
  }

  #canAcceptFailedSteer(scope: RequestScope, receipt: SteerOperationRecord): boolean {
    if (receipt.source !== "queued_input") return false;
    return prepareCached(this.database, `
      SELECT 1 FROM queued_inputs
      WHERE tenant_id = ? AND owner_principal_id = ?
        AND application_thread_id = ? AND id = ?
        AND state = 'failed' AND failure_acknowledged_at IS NULL
    `).get(scope.tenantId, scope.principalId, receipt.threadId, receipt.queuedInputId) !== undefined;
  }

  /**
   * A steering operation that blocks provider dispatch for the thread. For
   * `steer` dispatch, a queued Steer awaiting materialization does not block:
   * several may be unconfirmed at once, ordered by the durable queue. It still
   * blocks ordinary Submit dispatch, which must never race ahead of it. A
   * dispatched write with only host ownership evidence blocks both kinds.
   */
  hasBlockingSteer(
    scope: RequestScope,
    threadId: string,
    purpose: "submit" | "steer" = "submit",
    exceptSteerId?: string,
  ): boolean {
    const row = prepareCached(this.database,
        `
          SELECT 1
          FROM mutation_receipts
          WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
            AND operation_kind = 'conversation_steer'
            AND mutation_id IS NOT ?
            AND (
              result_code IN ('prepared', 'uncertain', 'dispatched')
              OR (
                result_code = 'pending_materialization'
                AND (
                  ? = 'submit'
                  OR json_extract(result_json, '$.source') <> 'queued_input'
                )
              )
            )
          LIMIT 1
        `,
      )
      .get(scope.tenantId, scope.principalId, threadId, exceptSteerId ?? null, purpose);
    return row !== undefined;
  }

  hasPendingMaterializationSteer(
    scope: RequestScope,
    threadId: string,
  ): boolean {
    return this.findPendingMaterializationSteer(scope, threadId) !== undefined;
  }

  /**
   * A legacy draft-source Steer (admitted before queue-owned Steer) awaiting
   * materialization. It keeps its exclusive delivery barrier; queue-owned
   * Steers do not.
   */
  hasPendingMaterializationDraftSteer(
    scope: RequestScope,
    threadId: string,
  ): boolean {
    return (
      prepareCached(this.database,
          `
            SELECT 1
            FROM mutation_receipts
            WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
              AND operation_kind = 'conversation_steer'
              AND result_code IN ('dispatched', 'pending_materialization')
              AND json_extract(result_json, '$.source') = 'draft'
            LIMIT 1
          `,
        )
        .get(scope.tenantId, scope.principalId, threadId) !== undefined
    );
  }

  listPendingMaterializationSteers(
    scope: RequestScope,
  ): SteerOperationRecord[] {
    return (
      prepareCached(this.database,
          `
            SELECT ${rowColumns}
            FROM mutation_receipts
            WHERE tenant_id = ? AND principal_id = ?
              AND operation_kind = 'conversation_steer'
              AND result_code IN ('dispatched', 'pending_materialization')
            ORDER BY created_at, mutation_id
          `,
        )
        .all(scope.tenantId, scope.principalId) as ReceiptRow[]
    ).map((row) => this.#parseSteer(scope, row));
  }

  hasBlockingThreadOperation(
    scope: RequestScope,
    threadId: string,
    purpose: "submit" | "steer" = "submit",
    exceptSteerId?: string,
  ): boolean {
    return (
      (exceptSteerId
        ? this.hasUncertainNonSteerOperation(scope, threadId)
        : this.findUncertainThreadOperation(scope, threadId) !== undefined) ||
      this.hasBlockingSteer(scope, threadId, purpose, exceptSteerId)
    );
  }

  findUncertainThreadOperation(
    scope: RequestScope,
    threadId: string,
    purpose: "all" | "manual_recovery" = "all",
  ): UncertainThreadOperationRecord | undefined {
    // A pending permission response must not be replayed through a newer
    // uncertain Stop. Surface the operation fencing that response first.
    const manual = purpose === "manual_recovery";
    const row = prepareCached(this.database,
        `
          SELECT ${rowColumns}
          FROM mutation_receipts AS receipt
          WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
            AND result_code = 'uncertain'
            ${manual ? `AND NOT ${automaticallyCheckedSteerSql}` : ""}
          ORDER BY ${manual ? "operation_kind = 'conversation_interaction_response'," : ""} created_at, mutation_id
          LIMIT 1
        `,
      )
      .get(scope.tenantId, scope.principalId, threadId) as
      ReceiptRow | undefined;
    return row ? parseUncertain(row) : undefined;
  }

  hasUncertainThreadOperation(scope: RequestScope, threadId: string): boolean {
    return this.findUncertainThreadOperation(scope, threadId) !== undefined;
  }

  listUncertainSteers(scope: RequestScope): DraftSteerOperationRecord[] {
    return (
      prepareCached(this.database,
          `
            SELECT ${rowColumns}
            FROM mutation_receipts
            WHERE tenant_id = ? AND principal_id = ?
              AND operation_kind = 'conversation_steer'
              AND result_code = 'uncertain'
            ORDER BY created_at, mutation_id
          `,
        )
        .all(scope.tenantId, scope.principalId) as ReceiptRow[]
    )
      .map((row) => this.#parseSteer(scope, row))
      .filter(
        (receipt): receipt is DraftSteerOperationRecord =>
          receipt.source === "draft",
      );
  }

  listPreparedDraftSteers(scope: RequestScope): DraftSteerOperationRecord[] {
    return (
      prepareCached(this.database,
          `
            SELECT ${rowColumns}
            FROM mutation_receipts
            WHERE tenant_id = ? AND principal_id = ?
              AND operation_kind = 'conversation_steer'
              AND result_code = 'prepared'
            ORDER BY created_at, mutation_id
          `,
        )
        .all(scope.tenantId, scope.principalId) as ReceiptRow[]
    )
      .map((row) => this.#parseSteer(scope, row))
      .filter(
        (receipt): receipt is DraftSteerOperationRecord =>
          receipt.source === "draft",
      );
  }

  listUncertainInterrupts(scope: RequestScope): InterruptOperationRecord[] {
    return (
      prepareCached(this.database,
          `
            SELECT ${rowColumns}
            FROM mutation_receipts
            WHERE tenant_id = ? AND principal_id = ?
              AND operation_kind = 'conversation_interrupt'
              AND result_code = 'uncertain'
            ORDER BY created_at, mutation_id
          `,
        )
        .all(scope.tenantId, scope.principalId) as ReceiptRow[]
    ).map(parseInterrupt);
  }

  listUncertainBackendActions(
    scope: RequestScope,
  ): BackendActionOperationRecord[] {
    return (
      prepareCached(this.database,
          `
            SELECT ${rowColumns}
            FROM mutation_receipts
            WHERE tenant_id = ? AND principal_id = ?
              AND operation_kind IN (
                'conversation_rename',
                'conversation_compact',
                'conversation_settings'
              )
              AND result_code = 'uncertain'
            ORDER BY created_at, mutation_id
          `,
        )
        .all(scope.tenantId, scope.principalId) as ReceiptRow[]
    ).map(parseBackendAction);
  }

  /** Release the public mutation ID for another explicit attempt. Keep the exact
   * rejected request as evidence when its independent native ACK is lost. */
  #rejectControl(scope: RequestScope, mutationId: string, kind: string): void {
    this.database.transaction(() => {
      const identity = [scope.tenantId, scope.principalId, mutationId, kind];
      prepareCached(this.database, `
        INSERT INTO rejected_conversation_operations
          (tenant_id, principal_id, thread_id, mutation_id, operation_kind, result_code, result_json, created_at)
        SELECT tenant_id, principal_id, thread_id, mutation_id, operation_kind, result_code, result_json, created_at
        FROM mutation_receipts WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?
          AND operation_kind = ? AND result_code IN ('prepared', 'uncertain')
        ON CONFLICT (tenant_id, principal_id, thread_id, mutation_id) DO UPDATE SET
          operation_kind = excluded.operation_kind, result_code = excluded.result_code,
          result_json = excluded.result_json, created_at = excluded.created_at
      `).run(...identity);
      prepareCached(this.database, `DELETE FROM mutation_receipts WHERE tenant_id = ? AND principal_id = ?
        AND mutation_id = ? AND operation_kind = ? AND result_code IN ('prepared', 'uncertain')`).run(...identity);
    })();
  }

  #rejectedControl(scope: RequestScope, threadId: string, mutationId: string): ControlReceiptRow | undefined {
    return prepareCached(this.database, `SELECT tenant_id AS tenantId, principal_id AS principalId,
      thread_id AS threadId, mutation_id AS mutationId, operation_kind AS operationKind,
      result_code AS resultCode, result_json AS resultJson, created_at AS createdAt
      FROM rejected_conversation_operations WHERE tenant_id = ? AND principal_id = ? AND thread_id = ? AND mutation_id = ?
    `).get(scope.tenantId, scope.principalId, threadId, mutationId) as ControlReceiptRow | undefined;
  }

  findRejectedInterrupt(scope: RequestScope, threadId: string, operationId: string): InterruptOperationRecord | undefined {
    const row = this.#rejectedControl(scope, threadId, operationId);
    return row?.operationKind === "conversation_interrupt" ? parseInterrupt(row) : undefined;
  }

  findRejectedInteractionResponse(scope: RequestScope, threadId: string, operationId: string): InteractionResponseOperationRecord | undefined {
    const row = this.#rejectedControl(scope, threadId, operationId);
    return row?.operationKind === "conversation_interaction_response" ? parseInteractionResponse(row) : undefined;
  }

  findRejectedBackendAction(scope: RequestScope, threadId: string, mutationId: string): BackendActionOperationRecord | undefined {
    const row = this.#rejectedControl(scope, threadId, mutationId);
    return row && backendActionOperationKinds.has(row.operationKind) ? parseBackendAction(row) : undefined;
  }

  #findReceipt(
    scope: RequestScope,
    mutationId: string,
  ): ReceiptRow | undefined {
    return prepareCached(this.database,
        `
          SELECT ${rowColumns}
          FROM mutation_receipts
          WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?
        `,
      )
      .get(scope.tenantId, scope.principalId, mutationId) as
      ReceiptRow | undefined;
  }

  #parseSteer(scope: RequestScope, row: ReceiptRow): SteerOperationRecord {
    return parseSteer(
      row,
      this.#attachments.descriptorsForOwner(scope, {
        kind: "operation",
        threadId: row.threadId,
        mutationId: row.mutationId,
      }),
    );
  }
}
