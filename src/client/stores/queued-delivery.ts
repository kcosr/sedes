import type { DeliveryModeDescriptor, QueuedInputSummary, ThreadRunState } from "../../shared/index.js";
import {
  blocksSteerAdmission,
  failedInputPausesAll,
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

/** An unused automated Steer lets the earlier prefix finish before it needs review. */
export function pausingFailure(queue: readonly QueuedInputSummary[]): QueuedInputSummary | undefined {
  return queue.find(item => failedInputPausesAll(item, item.origin === "user")) ??
    queue.find(item => item.isHead && item.state === "failed");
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
  if (!item.isHead || pausingFailure(queue)) return true;
  if (queue.some(row => row.state === "dispatching" || row.state === "uncertain")) return true;
  // A Steer past a failure or retry cannot hold up the runnable prefix.
  const first = queue.find(row => isSteerRow(row) || blocksSteerAdmission(row));
  return first?.state === "pending" && isSteerRow(first);
}
