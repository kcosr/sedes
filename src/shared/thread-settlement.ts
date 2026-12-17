import type { NormalizedApplicationThreadSummary } from "./protocol/application.js";

export const threadSettlementUnavailableReason = "Finish or resolve the thread’s outstanding work before settling it.";

type SettlementSummary = Pick<NormalizedApplicationThreadSummary,
  "inventoryState" | "backingState" | "runState" | "queuedInputCount" |
  "pendingQuestionCount" | "inventoryTurnId" | "pendingAction" | "backgroundWork" | "settlementBlockedByAutomation">;

/** Facts available on a sidebar row. The server also checks scoped runtime and durable work at commit. */
export function canSettleThread(thread: SettlementSummary): boolean {
  if (thread.inventoryTurnId) return thread.inventoryState === "active";
  if (thread.pendingAction) return false;
  const background = thread.backgroundWork;
  return (thread.inventoryState === "active" || thread.inventoryState === "parked") &&
    (thread.backingState === "bound" || thread.backingState === "unbound") &&
    (thread.runState === "idle" || thread.runState === "failed") &&
    !thread.settlementBlockedByAutomation &&
    thread.pendingQuestionCount === 0 && thread.queuedInputCount === 0 &&
    (!background || background.agents + background.commands + background.other === 0);
}
