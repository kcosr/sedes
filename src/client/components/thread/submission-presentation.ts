import type {
  PendingComposerTransfer,
  PendingServerSubmission,
  ThreadClientState,
} from "../../stores/ThreadClientStore.js";
import { isOrdinaryPendingSubmission } from "../../stores/ServerSubmissionTracker.js";
import { submitWaitsForQueue } from "../../stores/queued-delivery.js";
import { materializedDeliveries, queuedDeliveries } from "../../stores/delivery-identities.js";

/** Delivery presentation stays separate from both composer ownership and history. */
export type TranscriptSubmission =
  | PendingComposerTransfer
  | PendingServerSubmission;

export function isServerSubmission(
  submission: TranscriptSubmission,
): submission is PendingServerSubmission {
  return "kind" in submission && submission.kind === "server";
}

export function isVisibleComposerSubmit(
  transfer: PendingComposerTransfer,
): boolean {
  return (
    transfer.mode === "submit" &&
    transfer.presentation === "transcript" &&
    transfer.authorityState === "client_only"
  );
}

/**
 * One ownership rule for transcript messages and the queue rows they replace.
 * An ordinary server submission owns its position while its full content loads.
 */
export function selectTranscriptSubmissions(
  state: Pick<
    ThreadClientState,
    "snapshot" | "pendingComposerTransfers" | "pendingServerSubmissions"
  >,
): TranscriptSubmission[] {
  if (
    state.pendingComposerTransfers.length === 0 &&
    state.pendingServerSubmissions.length === 0
  ) {
    return [];
  }
  const materialized = materializedDeliveries(state.snapshot?.itemsById ?? {});
  const queue = state.snapshot?.queue ?? [];
  const queueByOperation = queuedDeliveries(queue);
  const queueById = new Map(
    queue.map((item) => [item.id, item]),
  );
  const composer = state.pendingComposerTransfers.filter((transfer) => {
    if (!isVisibleComposerSubmit(transfer) || materialized.has(transfer.operationId)) return false;
    const item = queueByOperation.get(transfer.operationId);
    return !item || (!state.snapshot?.thread.queuePause && !item.batchMembers &&
      !submitWaitsForQueue(item, queue, state.snapshot?.runState));
  });
  const localOperations = new Set(composer.map(({ operationId }) => operationId));
  const server = state.pendingServerSubmissions.filter((submission) => {
    if (
      localOperations.has(submission.operationId) ||
      materialized.has(submission.operationId)
    ) {
      return false;
    }
    const queued = queueByOperation.get(submission.operationId) ??
      (submission.queuedInputId ? queueById.get(submission.queuedInputId) : undefined);
    // A missing row can be an accepted submission awaiting its provider item.
    // The server-submission tracker, rather than queue absence, owns retirement.
    return (
      !queued ||
      (!state.snapshot?.thread.queuePause &&
        (!submission.queuedInputId || queued.id === submission.queuedInputId) &&
        queued.deliveryOperationId === submission.operationId &&
        isOrdinaryPendingSubmission(queued) &&
        !submitWaitsForQueue(queued, queue, state.snapshot?.runState))
    );
  });
  return [...composer, ...server].sort(
    (left, right) => left.presentationSequence - right.presentationSequence,
  );
}
