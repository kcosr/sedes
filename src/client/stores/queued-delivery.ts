import type { DeliveryModeDescriptor, NormalizedThreadSnapshot, QueuedInputSummary, ThreadRunState } from "../../shared/index.js";
import {
  blocksSteerAdmission,
  failedInputPausesAll,
  isNonBlockingFailure,
  isSteerRow,
  MAXIMUM_ACTIVE_QUEUED_INPUTS,
  queuedMessageCount,
} from "../../shared/queued-input-order.js";

/** Queue events can arrive independently of runtime capabilities. Only new input needs a slot. */
export function composerDeliveryModes(
  modes: readonly DeliveryModeDescriptor[],
  queue: readonly QueuedInputSummary[],
): readonly DeliveryModeDescriptor[] {
  const full = queuedMessageCount(queue) >= MAXIMUM_ACTIVE_QUEUED_INPUTS;
  if (!full && !queue.some(blocksSteerAdmission)) return modes;
  return modes.map(mode => {
    if (!mode.available || (!full && mode.id !== "steer")) return mode;
    return {
      ...mode,
      available: false,
      unavailableReason: {
        text: full
          ? "The queue is full. Wait for delivery or remove a queued input."
          : "Resolve the pending delivery or failed input before steering.",
      },
    };
  });
}

/** Mixed deliveries keep a user's ordering protections and the reports' original authors. */
export function containsAgentResult(item: QueuedInputSummary): boolean {
  return item.origin === "agent_result" || item.batchMembers?.some(member => member.origin?.kind === "agent_result") === true;
}

export function canRetryAgentResult(item: QueuedInputSummary): boolean {
  return item.state === "failed" && item.failureReason === "not_sent" && containsAgentResult(item);
}

/** Use admission order, before sorting for display. isHead includes reports kept for review. */
export function firstQueuedWork(queue: readonly QueuedInputSummary[]): QueuedInputSummary | undefined {
  return queue.find(item => !isNonBlockingFailure(item));
}

/** A paused Send must not bypass a recovery action or consume an extra slot for an empty draft. */
export function canResumeQueue(snapshot: NormalizedThreadSnapshot, append: boolean): boolean {
  return snapshot.thread.queuePause?.canResume === true &&
    (snapshot.runState === "idle" || snapshot.runState === "failed") &&
    snapshot.capabilities.deliveryModes.some(mode => mode.id === "submit" && mode.available) &&
    !snapshot.recovery &&
    !pausingFailure(snapshot.queue) &&
    !snapshot.queue.some(item => item.state === "uncertain") &&
    snapshot.queue.some(item => item.state === "pending" || item.state === "retry_wait") &&
    (!append || queuedMessageCount(snapshot.queue) < MAXIMUM_ACTIVE_QUEUED_INPUTS);
}

/** An unused automated Steer lets the earlier prefix finish before it needs review. */
export function pausingFailure(queue: readonly QueuedInputSummary[]): QueuedInputSummary | undefined {
  const head = firstQueuedWork(queue);
  return queue.find(item => failedInputPausesAll(item, item.origin === "user")) ??
    (head?.state === "failed" ? head : undefined);
}

/** A pending Send remains actionable until it can start. A claimed Submit is already in flight. */
export function submitWaitsForQueue(
  item: QueuedInputSummary,
  queue: readonly QueuedInputSummary[],
  runState: ThreadRunState | undefined,
): boolean {
  if (item.state !== "pending") return false;
  // A conversation Steer can start a new turn, leaving an unclaimed Submit at the head.
  if (runState && runState !== "idle" && runState !== "failed") return true;
  if (firstQueuedWork(queue)?.id !== item.id || pausingFailure(queue)) return true;
  if (queue.some(row => row.state === "dispatching" || row.state === "uncertain")) return true;
  // A Steer past a failure or retry cannot hold up the runnable prefix.
  const first = queue.find(row => !isNonBlockingFailure(row) && (isSteerRow(row) || blocksSteerAdmission(row)));
  return (first?.state === "pending" || first?.state === "retry_wait") && isSteerRow(first);
}
