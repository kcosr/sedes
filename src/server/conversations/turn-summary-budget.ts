import { serializedUtf8Bytes } from "../../shared/protocol/payload.js";

const maximumDescriptorBytes = serializedUtf8Bytes({
  revision: Number.MAX_SAFE_INTEGER, available: false, origin: "automatic",
});

/** Worst-case sparse map growth beyond its empty braces, including escaped keys. */
export function turnSummaryReserveBytes(turnIds: readonly string[], priorTurnCount = 0): number {
  let bytes = 0;
  for (const id of turnIds) {
    bytes += serializedUtf8Bytes(id) + 1 + maximumDescriptorBytes;
    if (priorTurnCount++ > 0) bytes++;
  }
  return bytes;
}
