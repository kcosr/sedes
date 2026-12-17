import { settleWhenDone } from "../../shared/thread-parking.js";
import type { ThreadCapabilityDocument } from "../../shared/protocol/conversation.js";
import { threadSettlementUnavailableReason } from "../../shared/thread-settlement.js";

/** Keep the inventory gate in the revision alongside the hash of the other authority inputs.
 * A retained viewer can update just this component without recomposing native capabilities. */
export function settlementCapabilityRevision(authorityRevision: string, available: boolean): string {
  return `${authorityRevision.split(".", 1)[0]}.${available ? "1" : "0"}`;
}

export function settleOperation(available: boolean, whenDone = false): ThreadCapabilityDocument["operations"][number] {
  return {
    id: "settle", label: { text: whenDone ? settleWhenDone : "Settle" }, destructive: false, available,
    ...(available ? {} : { unavailableReason: { text: threadSettlementUnavailableReason } }),
    parameters: { kind: "none" },
  };
}
