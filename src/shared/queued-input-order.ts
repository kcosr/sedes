import type { QueuedInputSummary } from "./protocol/conversation.js";

export const MAXIMUM_ACTIVE_QUEUED_INPUTS = 500;

/** A batch occupies one dispatch position, but each waiting message still counts. */
export function queuedMessageCount(queue: readonly QueuedInputSummary[]): number {
  return queue.reduce((count, row) => count + (row.batchMembers?.length ?? 1), 0);
}

/** Both stored rows and their normalized summaries carry these delivery facts. */
type Delivery = {
  readonly resolvedDeliveryMode: QueuedInputSummary["resolvedDeliveryMode"];
  readonly deliveryMode?: QueuedInputSummary["deliveryMode"] | null;
};

/** A manual promotion sets the active delivery mode on an ordinary queue row. */
export function isSteerRow(row: Delivery): boolean {
  return row.resolvedDeliveryMode === "steer" || row.deliveryMode === "steer";
}

type Failure = {
  readonly state: string;
  readonly failureReason?: QueuedInputSummary["failureReason"] | null;
  readonly nonBlockingFailure?: boolean | number | undefined;
};

/** Terminal unconfirmed Steers and unsent agent reports can stay visible outside dispatch order. */
export function isNonBlockingFailure(row: Failure): boolean {
  return row.state === "failed" && (row.nonBlockingFailure === true || row.nonBlockingFailure === 1);
}

/** Active rows only. The server additionally verifies private claim and receipt state. */
export function blocksSteerAdmission(row: Delivery & Failure & {
  readonly inputOrigin?: { readonly kind: string } | null | undefined;
}): boolean {
  if (isNonBlockingFailure(row)) return false;
  return row.state === "failed" ||
    (!isSteerRow(row) && (row.state !== "pending" || row.inputOrigin?.kind === "automatic_retry"));
}

/** A withdrawn automated Steer lets earlier work finish before it needs review. */
export function failedInputPausesAll(row: Delivery & Failure, isUserInput: boolean): boolean {
  return row.state === "failed" && !isNonBlockingFailure(row) && row.resolvedDeliveryMode === "steer" &&
    (isUserInput || row.failureReason !== "not_sent");
}
