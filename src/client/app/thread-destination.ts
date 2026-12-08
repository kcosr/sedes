import type { NormalizedApplicationThreadSummary } from "../../shared/protocol/application.js";

export function isAvailableThreadDestination(thread: NormalizedApplicationThreadSummary): boolean {
  const { available, inventoryState } = thread;
  return available && (inventoryState === "active" || inventoryState === "parked" || inventoryState === "settled");
}
