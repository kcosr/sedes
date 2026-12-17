import { ArrowDownToDot, ArrowUpFromDot, CircleCheck, Undo2 } from "lucide-react";
import type { RefObject } from "react";
import type { NormalizedApplicationThreadSummary, ThreadArchiveImpact } from "../../../shared/index.js";
import { canSettleThread, threadSettlementUnavailableReason } from "../../../shared/thread-settlement.js";
import { messageFrom, type ApplicationClientStore } from "../../stores/ApplicationClientStore.js";
import { inventoryActionLabel } from "./inventory-action-labels.js";
import { parkNeedsConfirmation } from "./ParkImpactDialog.js";

const actionIcons = {
  park: ArrowDownToDot,
  unpark: ArrowUpFromDot,
  settle: CircleCheck,
  unsettle: Undo2,
};
type QuickAction = keyof typeof actionIcons | "wake";

export function ThreadRowInventoryActions({
  thread,
  store,
  pending,
  pendingRef,
  onPendingChange,
  onError,
  onConfirmPark,
}: {
  readonly thread: NormalizedApplicationThreadSummary;
  readonly store: ApplicationClientStore;
  readonly pending: boolean;
  readonly pendingRef: RefObject<boolean>;
  readonly onPendingChange: (pending: boolean) => void;
  readonly onError: (message: string) => void;
  readonly onConfirmPark: (impact: ThreadArchiveImpact) => void;
}): React.JSX.Element | null {
  async function apply(action: QuickAction | "cancel_when_done"): Promise<void> {
    if (pendingRef.current) return;
    pendingRef.current = true;
    onPendingChange(true);
    onError("");
    try {
      if (action === "park") {
        const impact = await store.getThreadArchiveImpact(thread.id);
        if (parkNeedsConfirmation(impact)) {
          onConfirmPark(impact);
        } else {
          await store.mutateInventory(thread, action, { expectedStashedPromptCount: 0 });
        }
      } else {
        await store.mutateInventory(thread, action);
      }
    } catch (error) {
      onError(messageFrom(error));
    } finally {
      pendingRef.current = false;
      onPendingChange(false);
    }
  }

  function button(action: QuickAction) {
    const cancel = thread.pendingAction === action;
    const label = (cancel ? "Cancel " : "") + inventoryActionLabel(action, cancel || !!thread.inventoryTurnId);
    const Icon = cancel ? Undo2 : action === "wake" ? undefined : actionIcons[action];
    const blocked = !cancel && ((action === "settle" && !canSettleThread(thread)) ||
      (action === "park" && thread.pendingAction !== undefined && !thread.inventoryTurnId));
    return (
      <button
        type="button"
        className={Icon ? "thread-quick-action thread-quick-action-icon" : "thread-quick-action"}
        aria-label={`${label} ${thread.title.text}`}
        aria-description={blocked ? threadSettlementUnavailableReason : undefined}
        title={blocked ? threadSettlementUnavailableReason : label}
        disabled={pending || blocked}
        onClick={() => void apply(cancel ? "cancel_when_done" : action)}
      >
        {Icon ? <Icon size={15} strokeWidth={1.8} aria-hidden="true" /> : label}
      </button>
    );
  }

  if (thread.inventoryState === "archived") return null;
  if (thread.inventoryState === "snoozed") return button("wake");
  return (
    <>
      {button(thread.inventoryState === "parked" ? "unpark" : "park")}
      {button(thread.inventoryState === "settled" ? "unsettle" : "settle")}
    </>
  );
}
