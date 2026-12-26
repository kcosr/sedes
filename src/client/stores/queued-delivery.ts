import type { DeliveryModeDescriptor, QueuedInputSummary, ThreadRunState } from "../../shared/index.js";
import {
  blocksSteerAdmission,
  failedInputPausesAll,
  isNonBlockingFailure,
  isSteerRow,
  MAXIMUM_ACTIVE_QUEUED_INPUTS,
} from "../../shared/queued-input-order.js";

/** Queue events can arrive independently of runtime capabilities. Only new input needs a slot. */
export function composerDeliveryModes(
  modes: readonly DeliveryModeDescriptor[],
  queue: readonly QueuedInputSummary[],
): readonly DeliveryModeDescriptor[] {
  const full = queue.length >= MAXIMUM_ACTIVE_QUEUED_INPUTS;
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

export function canRetryAgentResult(item: QueuedInputSummary): boolean {
  return item.origin === "agent_result" && item.state === "failed" && item.failureReason === "not_sent";
}

/** Use admission order, before sorting for display. isHead includes reports kept for review. */
export function firstQueuedWork(queue: readonly QueuedInputSummary[]): QueuedInputSummary | undefined {
  return queue.find(item => !isNonBlockingFailure(item));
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
