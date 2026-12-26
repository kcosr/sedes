import type { QueuedInputSummary } from "./protocol/conversation.js";

export const MAXIMUM_ACTIVE_QUEUED_INPUTS = 500;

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

/** Only a proven-unsent report can be left visible outside the dispatch order. */
export function isNonBlockingFailure(row: Failure): boolean {
  return row.state === "failed" && row.failureReason === "not_sent" &&
    (row.nonBlockingFailure === true || row.nonBlockingFailure === 1);
}

/** Active rows only. The server additionally verifies private claim and receipt state. */
export function blocksSteerAdmission(row: Delivery & Failure & {
  readonly inputOrigin?: { readonly kind: string } | null | undefined;
}): boolean {
  if (isNonBlockingFailure(row)) return false;
  return row.state === "failed" ||
    (!isSteerRow(row) && (row.state !== "pending" || row.inputOrigin?.kind === "automatic_retry"));
}

/** Only a proven-unused automated Steer can release the work it passed. */
export function failedInputPausesAll(row: Delivery & {
  readonly state: string;
  readonly failureReason?: QueuedInputSummary["failureReason"] | null;
}, isUserInput: boolean): boolean {
  return row.state === "failed" && row.resolvedDeliveryMode === "steer" &&
    (isUserInput || row.failureReason !== "not_sent");
}
