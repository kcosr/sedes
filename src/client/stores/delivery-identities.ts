import type { ConversationItem, QueuedInputSummary, UserMessageItem } from "../../shared/index.js";

/** Both the provider operation and the original admissions resolve the same delivery. */
export function deliveryOperationIds(row: QueuedInputSummary | UserMessageItem): string[] {
  if (!row.deliveryOperationId) return [];
  return row.batchMembers
    ? [row.deliveryOperationId, ...row.batchMembers.map(member => member.deliveryOperationId)]
    : [row.deliveryOperationId];
}

/** Keep the enclosing history item as the anchor used by the normalized turn. */
export function materializedDeliveries(items: Readonly<Record<string, ConversationItem>>): Map<string, string> {
  const deliveries = new Map<string, string>();
  for (const item of Object.values(items)) {
    if (item.kind !== "user_message") continue;
    for (const id of deliveryOperationIds(item)) deliveries.set(id, item.id);
  }
  return deliveries;
}

export function queuedDeliveries(queue: readonly QueuedInputSummary[]): Map<string, QueuedInputSummary> {
  const deliveries = new Map<string, QueuedInputSummary>();
  for (const row of queue) {
    for (const id of deliveryOperationIds(row)) deliveries.set(id, row);
  }
  return deliveries;
}
