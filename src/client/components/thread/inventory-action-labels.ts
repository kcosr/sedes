import { Archive, ArrowDownToDot, ArrowUpFromDot, CircleCheck, Undo2, type LucideIcon } from "lucide-react";
import { threadParkAction } from "../../../shared/thread-parking.js";
import type { BulkInventoryAction } from "../../../shared/index.js";
import { useNativeVoice } from "../../voice/VoiceProvider.js";

export function useThreadParkDescription(parkUntilTurnEnd: boolean): string | undefined {
  const voice = useNativeVoice();
  if (!parkUntilTurnEnd) return undefined;
  const description = "Returns to Active when this turn ends.";
  return voice ? `${description} Mutes progress speech.` : description;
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
  parkUntilTurnEnd = false,
): string {
  switch (action) {
    case "park":
      return threadParkAction(parkUntilTurnEnd).label;
    case "unpark":
      return "Unpark";
    case "archive":
      return "Archive";
    case "wake":
      return "Wake";
    case "settle":
      return "Settle";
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
