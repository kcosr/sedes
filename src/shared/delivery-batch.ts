import type { DeliveryBatchMember, UserMessageItem } from "./protocol/conversation.js";

/** Provider text and the admission byte budget must include the same separators. */
export function deliveryBatchSeparator(previous: DeliveryBatchMember | undefined, current: DeliveryBatchMember): string {
  if (!previous) return "";
  return previous.origin || current.origin ? "\n\n---\n\n" : "\n\n";
}

export function renderBatchText(members: readonly DeliveryBatchMember[]): string {
  return members.map((input, index) => deliveryBatchSeparator(members[index - 1], input) + input.text).join("");
}

/** Any human contribution keeps the parent subject to user-input protections. */
export function deliveryBatchOrigin(
  members: readonly Pick<DeliveryBatchMember, "origin">[],
): "user" | "agent_result" {
  return members.every(member => member.origin?.kind === "agent_result") ? "agent_result" : "user";
}

/**
 * Expand only for presentation. The actor's ordered items, provider receipts
 * and turn revisions still refer to the one parent. The immutable member order
 * and the parent operation identify each displayed message across live and
 * historical projections, even when both linked Steer attempts were consumed.
 * Original operations still resolve pending messages.
 */
export function expandDeliveryBatch(item: UserMessageItem): UserMessageItem[] {
  if (!item.batchMembers) return [item];
  const { batchMembers, ...parent } = item;
  return batchMembers.map((member, index) => ({
    ...parent,
    id: `batch_member_${parent.deliveryOperationId}_${index}`,
    deliveryOperationId: member.deliveryOperationId,
    content: [{ kind: "text", text: { text: member.text } }],
    ...(member.origin ? { origin: member.origin } : {}),
  }));
}
