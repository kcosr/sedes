import {
  backendItemSchema,
  backendTurnSchema,
  type BackendConversationSnapshot,
  type BackendItem,
} from "../../../shared/protocol/backend.js";
import {
  MAXIMUM_BACKEND_SNAPSHOT_OR_PAGE_BYTES,
  MAXIMUM_MESSAGE_ITEM_BYTES,
  serializedUtf8Bytes,
} from "../../../shared/protocol/payload.js";
import { MAXIMUM_PROVIDER_FRAME_BYTES } from "../../provider-protocol/transport/framed-message-limits.js";
import {
  CODEX_C1_MAX_ITEMS_PER_TURN,
  refineCodexThreadItem,
  type CodexItemLifecycleTimestamps,
  type CodexThreadItem,
  type CodexTurn,
} from "./codex-c1-protocol.js";
import {
  codexBackendTurnId,
  codexNativeItemCoordinate,
  projectCodexItemSlice,
  type CodexGeneratedImageProjectionContext,
  type CodexHistoryItemTimestamps,
  type CodexProjectedItemCoordinate,
} from "./codex-history-projector.js";
import type { CodexLiveProjectionSeed } from "./codex-live-projection-overlay.js";
import type { CodexSubmissionCorrelationScope } from "./codex-submission-correlation.js";

// Only these one-to-one items have no cross-item authority or publication
// side effects. In particular a hook can hide a turn and a user message can
// change authenticated completion correlations anywhere in the window.
function independentItem(item: CodexThreadItem): boolean {
  return item.type === "commandExecution" || item.type === "mcpToolCall" ||
    item.type === "plan" || item.type === "reasoning" || item.type === "agentMessage";
}

/**
 * Plan an atomic append or streaming replacement on a validated active head.
 * The C2 codec has already applied the same native item refinements as history.
 * Keep every other open stream in the plan: a lifecycle boundary also publishes
 * pending deltas, in native order, before resetting their overlay timers.
 * Undefined requests the canonical projection (including adaptive paging).
 */
export function planCodexLiveItem(input: {
  readonly snapshot: BackendConversationSnapshot;
  readonly turn: CodexTurn;
  readonly item: CodexThreadItem;
  readonly starting: boolean;
  readonly appending: boolean;
  readonly timestamps: CodexItemLifecycleTimestamps;
  readonly itemTimestamps: CodexHistoryItemTimestamps;
  readonly coordinates: ReadonlyMap<string, CodexProjectedItemCoordinate>;
  readonly otherStreams: readonly CodexLiveProjectionSeed[];
  readonly correlationScope: CodexSubmissionCorrelationScope;
  readonly images: CodexGeneratedImageProjectionContext;
  readonly snapshotBytes: number;
  readonly itemCount: number;
  readonly reservedImageBytes: number;
  readonly reservedTurnImages: number;
  readonly fixedNativeBytes: number;
}) {
  const { snapshot, turn, item, starting, appending, coordinates, otherStreams } = input;
  const id = snapshot.activeBackendTurnId;
  const previousTurn = id && snapshot.turnsById[id];
  if (!id || !previousTurn || previousTurn.status !== "in_progress" ||
      id !== codexBackendTurnId(input.correlationScope.nativeThreadId, turn.id) ||
      turn.status !== "inProgress" || turn.items.length > CODEX_C1_MAX_ITEMS_PER_TURN ||
      !independentItem(item)) return;

  const key = codexNativeItemCoordinate(turn.id, item.id);
  const existing = coordinates.get(key);
  let ordinal: number;
  let sourceOrder: number;
  if (appending) {
    if (existing || previousTurn.orderedBackendItemIds.length + input.reservedTurnImages >=
        CODEX_C1_MAX_ITEMS_PER_TURN) return;
    ordinal = turn.items.length - 1;
    const prior = turn.items[ordinal - 1];
    const tail = prior && coordinates.get(codexNativeItemCoordinate(turn.id, prior.id));
    if (prior && (!tail || tail.nativeOrdinal !== ordinal - 1)) return;
    // A pending viewed image already owns its second source position.
    sourceOrder = tail
      ? tail.sourceOrder + (tail.itemType === "imageView" ? 2 : tail.orderedBackendItemIds.length)
      : 0;
  } else {
    if (!existing || existing.itemType !== item.type || starting) return;
    ordinal = existing.nativeOrdinal;
    sourceOrder = existing.sourceOrder;
  }
  if (turn.items[ordinal] !== item) return;

  // The fixed part includes the thread envelope, settled items and all
  // delimiters. Open values are measured from their current materialization.
  let fixedNativeBytes = input.fixedNativeBytes + (appending && ordinal > 0 ? 1 : 0);
  const itemBytes = serializedUtf8Bytes(item);
  let nativeBytes = fixedNativeBytes + itemBytes;
  if (!starting) fixedNativeBytes += itemBytes;
  for (const stream of otherStreams) {
    if (stream.coordinate.nativeTurnId !== turn.id || !independentItem(stream.item)) return;
    nativeBytes += serializedUtf8Bytes(refineCodexThreadItem(stream.item));
  }
  if (nativeBytes > MAXIMUM_PROVIDER_FRAME_BYTES) return;

  const changes: BackendItem[] = [];
  let snapshotBytes = input.snapshotBytes;
  const project = (value: CodexThreadItem, index: number, order: number,
    streaming: boolean, times: CodexItemLifecycleTimestamps | undefined) => {
    const projected = projectCodexItemSlice(input.correlationScope.nativeThreadId, turn,
      value, id, index, order, streaming, input.correlationScope, undefined, undefined,
      input.images, [], times);
    if (projected.length !== 1) return;
    const result = backendItemSchema.parse(projected[0]);
    if (result.semanticKind === "assistant_message" &&
        serializedUtf8Bytes(result) > MAXIMUM_MESSAGE_ITEM_BYTES) return;
    return result;
  };
  const replace = (value: BackendItem, coordinate: CodexProjectedItemCoordinate) => {
    const old = snapshot.itemsById[value.backendItemId];
    if (!old || coordinate.backendTurnId !== id || coordinate.orderedBackendItemIds.length !== 1 ||
        coordinate.orderedBackendItemIds[0] !== value.backendItemId || old.backendTurnId !== id ||
        old.sourceOrder !== value.sourceOrder) return false;
    const before = JSON.stringify(old);
    const after = JSON.stringify(value);
    if (before !== after) {
      snapshotBytes += Buffer.byteLength(after) - Buffer.byteLength(before);
      changes.push(value);
    }
    return true;
  };
  for (const { coordinate, item: streamItem } of otherStreams) {
    const next = project(streamItem, coordinate.nativeOrdinal, coordinate.sourceOrder,
      true, input.itemTimestamps.get(codexNativeItemCoordinate(turn.id, streamItem.id)));
    if (!next || !replace(next, coordinate)) return;
  }
  const next = project(item, ordinal, sourceOrder, starting, input.timestamps);
  if (!next) return;
  let projectedTurn = previousTurn;
  if (existing) {
    if (!replace(next, existing)) return;
  } else {
    if (snapshot.itemsById[next.backendItemId]) return;
    projectedTurn = backendTurnSchema.parse({
      ...previousTurn,
      orderedBackendItemIds: [...previousTurn.orderedBackendItemIds, next.backendItemId],
    });
    snapshotBytes += serializedUtf8Bytes(projectedTurn) - serializedUtf8Bytes(previousTurn) +
      serializedRecordAdditionBytes(next.backendItemId, next, input.itemCount > 0);
    changes.push(next);
  }
  if (snapshotBytes + input.reservedImageBytes > MAXIMUM_BACKEND_SNAPSHOT_OR_PAGE_BYTES) return;
  const coordinate = existing ?? {
    nativeTurnId: turn.id, nativeItemId: item.id, nativeOrdinal: ordinal, itemType: item.type,
    backendTurnId: id, sourceOrder, orderedBackendItemIds: [next.backendItemId],
  };
  return {
    changes: changes.sort((a, b) => a.sourceOrder - b.sourceOrder),
    coordinate,
    projectedTurn,
    seeds: starting ? [...otherStreams, { item, coordinate }] : otherStreams,
    snapshotBytes,
    fixedNativeBytes,
  };
}

export function serializedRecordAdditionBytes(
  key: string,
  value: unknown,
  recordAlreadyHasEntries: boolean,
): number {
  return (
    serializedUtf8Bytes({ [key]: value }) -
    serializedUtf8Bytes({}) +
    (recordAlreadyHasEntries ? 1 : 0)
  );
}
