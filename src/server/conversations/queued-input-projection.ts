import { batchMemberDisplayText, deliveryBatchOrigin } from "../../shared/delivery-batch.js";
import { threadReferenceMessagePart } from "../../shared/thread-references.js";
import type { QueuedInputSummary } from "../../shared/protocol/conversation.js";
import { threadReferencePreview } from "../../shared/thread-reference-preview.js";
import {
  queuedInputPresentationSchema,
  type QueuedInputPresentation,
} from "../../shared/protocol/api.js";
import type { QueuedInputRecord } from "../db/repositories/queued-input-repository.js";
import { presentMessageTaskContext } from "../domain/materialized-task-contexts.js";
import {
  boundDisplayText,
  DEFAULT_PAYLOAD_LIMITS,
  preserveMessageText,
} from "./payload-policy.js";

const QUEUE_PREVIEW_LIMITS = {
  ...DEFAULT_PAYLOAD_LIMITS,
  maximumDisplayTextBytes: 240,
};

const projectedQueueStates = new Set<QueuedInputRecord["state"]>([
  "pending",
  "retry_wait",
  "dispatching",
  "uncertain",
  "failed",
]);

function queuedInputPreview(item: QueuedInputRecord) {
  if (item.batchMembers) {
    const label = deliveryBatchOrigin(item.batchMembers) === "agent_result" ? "agent results" : "messages";
    return boundDisplayText(`${item.batchMembers.length} ${label}`, QUEUE_PREVIEW_LIMITS);
  }
  const text = queuedInputOrigin(item) === "user" && item.inputOrigin === null
    ? threadReferencePreview(item.text, item.hasThreadReferenceBody === 1 ? "authored" : "legacy")
    : item.text.trim();
  if (text) return boundDisplayText(text, QUEUE_PREVIEW_LIMITS);
  const taskCount = item.taskContexts.length;
  if (taskCount > 0) {
    const firstTitle = item.taskContexts[0]!.title.trim();
    const additional = taskCount - 1;
    const suffix =
      additional === 0
        ? ""
        : ` · +${additional} task${additional === 1 ? "" : "s"}`;
    return boundDisplayText(
      firstTitle.length > 0
        ? `${firstTitle}${suffix}`
        : `${taskCount} attached task${taskCount === 1 ? "" : "s"}`,
      QUEUE_PREVIEW_LIMITS,
    );
  }
  const contextCount = item.contextExcerpts.length;
  const contextLabel = `${contextCount} context excerpt${contextCount === 1 ? "" : "s"}`;
  const fallback = item.selectedSkillId
    ? contextCount > 0
      ? `Selected skill · ${contextLabel}`
      : "Selected skill"
    : contextCount > 0
      ? contextLabel
      : "Queued input";
  return boundDisplayText(fallback, QUEUE_PREVIEW_LIMITS);
}

function queuedInputDeliveryMode(
  item: QueuedInputRecord,
): Pick<QueuedInputSummary, "deliveryMode"> | Record<string, never> {
  const requiresDeliveryMode =
    item.state === "dispatching" || item.state === "uncertain";
  if (requiresDeliveryMode && item.deliveryMode === null) {
    throw new Error("queued_input_delivery_mode_missing");
  }
  if (!requiresDeliveryMode && item.deliveryMode !== null) {
    throw new Error("queued_input_delivery_mode_unexpected");
  }
  return item.deliveryMode === null ? {} : { deliveryMode: item.deliveryMode };
}

function queuedInputOrigin(item: QueuedInputRecord): QueuedInputSummary["origin"] {
  if (item.batchMembers) return deliveryBatchOrigin(item.batchMembers);
  return item.inputOrigin?.kind === "automatic_retry" || item.inputOrigin?.kind === "thread_notification"
    ? item.inputOrigin.kind
    : item.inputOrigin?.kind === "agent_result"
    ? "agent_result"
    : item.initiatingAgentThreadId !== null
      ? "agent_control"
      : item.initiatingToolClientId !== null
        ? "principal_client_control"
        : item.triggerKind;
}

/** Full application-owned input, including terminal records omitted from the pending queue. */
export function projectQueuedInputPresentation(
  item: QueuedInputRecord,
  threadRevision: number,
  deliveryOperationId: string,
): QueuedInputPresentation {
  const parsed = queuedInputPresentationSchema.safeParse({
    threadId: item.applicationThreadId,
    threadRevision,
    queuedInputId: item.id,
    deliveryOperationId,
    ...(item.parentDeliveryOperationId ? { parentDeliveryOperationId: item.parentDeliveryOperationId } : {}),
    ...(item.batchMembers ? { batchMembers: item.batchMembers } : {}),
    createdAt: new Date(item.createdAt).toISOString(),
    state: item.state,
    resolvedDeliveryMode: item.resolvedDeliveryMode,
    origin: queuedInputOrigin(item),
    ...(item.inputOrigin === null ? {} : { inputOrigin: item.inputOrigin }),
    content: item.batchMembers ? [] : [
      // The queue stores the selected ID, not a display name. Never present an
      // opaque, potentially provider-owned ID as if it were the skill's name.
      ...(item.selectedSkillId === null
        ? []
        : [{ kind: "skill", name: { text: "Selected skill" } }]),
      ...item.attachments.map((attachment) => ({ kind: "attachment", attachment })),
      ...item.taskContexts.map((task) => ({
        kind: "task_context",
        task: presentMessageTaskContext(task),
      })),
      ...item.contextExcerpts.map((excerpt) => ({ kind: "context_excerpt", excerpt })),
      ...(item.text.trim().length === 0
        ? []
        : [item.hasThreadReferenceBody ? threadReferenceMessagePart(item.text)
          : { kind: "text", text: preserveMessageText(item.text) }]),
    ],
  });
  // Invalid retained data is a server fault, not a refusal of the admitted input.
  if (!parsed.success) {
    throw new Error("queued_input_presentation_unpresentable", { cause: parsed.error });
  }
  return parsed.data;
}

function queueDiagnostic(item: QueuedInputRecord) {
  if (item.nonBlockingFailure && item.failureReason === null) return boundDisplayText("Delivery not confirmed.");
  // Provider recovery text can direct a human to restore a draft. An agent
  // result keeps its author and cannot be restored to the user's composer.
  if (item.state === "failed" && !item.nonBlockingFailure && item.batchMembers?.some(member => member.origin)) {
    return boundDisplayText(item.failureReason === "not_sent"
      ? "The agent did not use these messages. Nothing was resent."
      : "Delivery could not be confirmed. Review the conversation before dismissing these messages.");
  }
  if (item.inputOrigin?.kind === "agent_result" && item.state === "failed" && !item.nonBlockingFailure) {
    return boundDisplayText(item.failureReason === "not_sent"
      ? "The agent did not use this result. Nothing was resent."
      : "Delivery could not be confirmed. Review the conversation before dismissing this result.");
  }
  return boundDisplayText(item.diagnostic!);
}

/** One normalized projection for both snapshots and queue change events. */
export function projectQueuedInputSummaries(
  records: readonly QueuedInputRecord[],
): QueuedInputSummary[] {
  const active = records.filter(
    (item) =>
      projectedQueueStates.has(item.state) &&
      !(item.state === "failed" && item.failureAcknowledgedAt !== null),
  );
  return active.slice(0, 500).map((item, index) => ({
    id: item.id,
    deliveryOperationId:
      item.deliveryMode === "steer"
        ? (item.reconciliationToken ?? item.mutationId)
        : item.nonBlockingFailure ? item.steerOriginalOperationId ?? item.mutationId : item.mutationId,
    sequence: item.sequence,
    origin: queuedInputOrigin(item),
    ...(item.inputOrigin === null ? {} : { inputOrigin: item.inputOrigin }),
    ...(item.initiatingAgentThreadId === null
      ? {}
      : { initiatingAgentThreadId: item.initiatingAgentThreadId }),
    ...(item.initiatingToolClientId === null
      ? {}
      : { initiatingToolClientId: item.initiatingToolClientId }),
    isHead: index === 0,
    state: item.state as QueuedInputSummary["state"],
    resolvedDeliveryMode: item.nonBlockingFailure && item.failureReason === null ? "steer" : item.resolvedDeliveryMode,
    attachmentCount: item.attachments.length,
    taskCount: item.taskContexts.length,
    ...(item.requestedDeliveryMode === null
      ? {}
      : {
          requestedDeliveryMode: item.requestedDeliveryMode,
        }),
    ...queuedInputDeliveryMode(item),
    preview: queuedInputPreview(item),
    ...(item.batchMembers ? {
      batchMembers: item.batchMembers.map(member => ({
        queuedInputId: member.queuedInputId,
        deliveryOperationId: member.deliveryOperationId,
        ...(member.origin ? { origin: member.origin } : {}),
        preview: boundDisplayText(batchMemberDisplayText(member).trim() || member.text.trim(), QUEUE_PREVIEW_LIMITS),
      })),
    } : {}),
    createdAt: new Date(item.createdAt).toISOString(),
    ...(item.nextAttemptAt === null
      ? {}
      : { nextAttemptAt: new Date(item.nextAttemptAt).toISOString() }),
    ...(item.diagnostic === null
      ? {}
      : { diagnostic: queueDiagnostic(item) }),
    ...(item.state === "failed" && item.failureReason !== null
      ? { failureReason: item.failureReason }
      : {}),
    ...(item.nonBlockingFailure === 1 ? { nonBlockingFailure: true as const } : {}),
    ...(item.steerOriginalOperationId && item.resolvedDeliveryMode === "queue" &&
      (item.state === "pending" || item.state === "retry_wait") ? { queueOnly: true as const } : {}),
  }));
}
