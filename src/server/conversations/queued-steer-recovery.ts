import type { SteerTarget } from "../../shared/protocol/conversation.js";
import type { SubmissionReconciliation } from "../backends/contracts.js";
import type { MaterializedComposerAttachmentDelivery } from "../composer-attachments/composer-attachment-delivery-service.js";
import type { QueuedInputSteerOperationRecord } from "../db/repositories/conversation-operation-repository.js";
import type { QueuedInputRecord } from "../db/repositories/queued-input-repository.js";
import type { ApplicationSteerTurnInput } from "./delivery-input-projection.js";

export const STEER_RESEND_AFTER_MS = 30_000;
export const STEER_CONFIRMATION_WINDOW_MS = 60_000;

export function queuedSteerInput(
  receipt: QueuedInputSteerOperationRecord,
  item: QueuedInputRecord,
  target: SteerTarget,
  delivery: MaterializedComposerAttachmentDelivery,
  resend?: { operationId: string; assertCurrent: () => void },
): ApplicationSteerTurnInput {
  return {
    applicationOperationId: resend?.operationId ?? receipt.applicationOperationId,
    mutationId: resend?.operationId ?? receipt.mutationId,
    reconciliationToken: resend?.operationId ?? receipt.reconciliationToken,
    ...(resend ? { steerResendOf: receipt.applicationOperationId, assertSteerResendCurrent: resend.assertCurrent } : {}),
    target,
    text: item.text,
    ...(item.hasThreadReferenceBody ? { hasThreadReferenceBody: true } : {}),
    ...(receipt.selectedSkillId === null ? {} : { selectedSkillId: receipt.selectedSkillId }),
    contextExcerpts: receipt.contextExcerpts,
    attachments: delivery.attachments,
    ...(delivery.attachments.length > 0 ? {
      attachmentBytes: delivery.canonicalBytes,
      attachmentEvidence: delivery.canonicalEvidence,
    } : {}),
    taskContexts: receipt.taskContexts,
    ...(item.inputOrigin === null ? {} : { inputOrigin: item.inputOrigin }),
  };
}

export const missingSteerEvidence = {
  status: "unresolved", diagnostic: { text: "The backend could not confirm the status of this steering message." },
} as const;

/** A linked attempt is not a second queue entry. Positive evidence from
 * either ID wins. Neither ID alone can prove that the message was unused. */
export function combineSteerEvidence(
  first: SubmissionReconciliation,
  second: SubmissionReconciliation,
): SubmissionReconciliation {
  for (const status of ["accepted", "pending_materialization", "dispatched"]) {
    if (first.status === status) return first;
    if (second.status === status) return second;
  }
  if (first.status === "not_accepted" && second.status === "not_accepted") {
    // A withdrawal of either copy vetoes automatic next-turn delivery.
    return {
      status: "not_accepted", retryable: false, delivery: "not_sent",
      ...(first.unusedCompletedTurn && second.unusedCompletedTurn ? { unusedCompletedTurn: true } : {}),
    };
  }
  if (first.status === "unresolved" || second.status === "unresolved") return missingSteerEvidence;
  return { status: "failed_unknown", diagnostic: missingSteerEvidence.diagnostic };
}
