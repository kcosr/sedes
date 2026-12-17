import { Archive, ArrowDownToDot, ArrowUpFromDot, CircleCheck, Undo2, type LucideIcon } from "lucide-react";
import { threadParkAction, settleWhenDone } from "../../../shared/thread-parking.js";
import type { BulkInventoryAction } from "../../../shared/index.js";
import { useNativeVoice } from "../../voice/VoiceProvider.js";

export const settleWhenDoneDescription = "Moves to Settled if this turn succeeds and no work remains.";

export function useThreadParkDescription(whenDone: boolean): string | undefined {
  const voice = useNativeVoice();
  if (!whenDone) return undefined;
  const description = "Moves to Parked if this turn succeeds.";
  return voice ? `${description} Speech continues as usual.` : description;
}

const stackActionIcons = {
  archive: Archive,
  park: ArrowDownToDot,
  unpark: ArrowUpFromDot,
  settle: CircleCheck,
  unsettle: Undo2,
} satisfies Record<BulkInventoryAction, LucideIcon>;

export function inventoryActionIcon(action: BulkInventoryAction): LucideIcon {
  return stackActionIcons[action];
}

/** Labels for the inventory actions a row or stack offers. */
export function inventoryActionLabel(
  action: BulkInventoryAction | "wake",
  whenDone = false,
): string {
  switch (action) {
    case "park":
      return threadParkAction(whenDone).label;
    case "unpark":
      return "Unpark";
    case "archive":
      return "Archive";
    case "wake":
      return "Wake";
    case "settle":
      return whenDone ? settleWhenDone : "Settle";
    case "unsettle":
      return "Unsettle";
  }
}

/** The pending form of a stack action, as in "Parking…". */
export function inventoryActionProgress(action: BulkInventoryAction): string {
  switch (action) {
    case "park":
      return "Parking";
    case "unpark":
      return "Unparking";
    case "archive":
      return "Archiving";
    case "settle":
      return "Settling";
    case "unsettle":
      return "Unsettling";
  }
}
