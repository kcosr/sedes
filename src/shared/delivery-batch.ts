import type { UserMessageItem } from "./protocol/conversation.js";

/**
 * Expand only for presentation. The actor's ordered items, provider receipts
 * and turn revisions still refer to the one parent. Original operations resolve
 * pending messages. Immutable queue IDs survive the transition from provisional
 * live items to provider history and do not depend on message text.
 */
export function expandDeliveryBatch(item: UserMessageItem): UserMessageItem[] {
  if (!item.batchMembers) return [item];
  const { batchMembers, ...parent } = item;
  return batchMembers.map(member => ({
    ...parent,
    id: `batch_member_${member.queuedInputId}`,
    deliveryOperationId: member.deliveryOperationId,
    content: [{ kind: "text", text: { text: member.text } }],
    ...(member.origin ? { origin: member.origin } : {}),
  }));
}
