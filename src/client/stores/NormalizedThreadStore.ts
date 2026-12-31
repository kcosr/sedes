import { queuedMessageCount } from "../../shared/queued-input-order.js";
import { turnSummaryDescriptor, type TurnSummaryDescriptor } from "../../shared/protocol/turn-summaries.js";
import {
  MAXIMUM_NORMALIZED_TIMELINE_ITEMS,
  MAXIMUM_NORMALIZED_TIMELINE_TURNS,
  conversationTurnSourceRevision,
  threadEventEnvelopeSchema,
  threadCheckpointSchema,
  type ConversationItem,
  type ConversationTurn,
  type NormalizedDraft,
  type NormalizedThreadSnapshot,
  type QueuedInputSummary,
  type QueuePause,
  type RuntimeNotice,
  type ThreadEventEnvelope,
} from "../../shared/index.js";
import {
  MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES,
  serializedUtf8Bytes,
} from "../../shared/protocol/payload.js";
import { sameAgentToolPolicyRevision } from "../../shared/agent-tool-policy.js";

export interface NormalizedThreadState {
  readonly authoritative: boolean;
  readonly generation?: string;
  readonly snapshot?: NormalizedThreadSnapshot;
  readonly notices: readonly RuntimeNotice[];
}

export type NormalizedThreadApplyResult =
  | { readonly kind: "applied" }
  | { readonly kind: "ignored" }
  | { readonly kind: "resnapshot_required"; readonly reason: string };

type QueueProjection = {
  readonly threadRevision: number;
  readonly queue: NormalizedThreadSnapshot["queue"];
  readonly queuePause?: QueuePause;
};

type StreamApplicationProjection = QueueProjection & {
  readonly draft: NormalizedDraft;
};

type TransportCursor = {
  readonly generation: string;
  readonly sequence: number;
};

function transportCursor(eventId: string): TransportCursor {
  const separator = eventId.lastIndexOf(".");
  return {
    generation: eventId.slice(0, separator),
    sequence: Number(eventId.slice(separator + 1)),
  };
}

function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  return JSON.stringify(left) === JSON.stringify(right);
}

// These capabilities are props of memoized turns. Keep equal values stable
// when a run transition republishes them alongside other changes.
function reuseCapability<T>(previous: T | undefined, next: T): T {
  return previous !== undefined && sameValue(previous, next) ? previous : next;
}

const entitySerializedBytes = new WeakMap<object, number>();

function cachedEntityBytes(value: object): number {
  let bytes = entitySerializedBytes.get(value);
  if (bytes === undefined) {
    bytes = serializedUtf8Bytes(value);
    entitySerializedBytes.set(value, bytes);
  }
  return bytes;
}

function cachedRecordEntryBytes(key: string, value: object): number {
  // Byte length of `"<key>":<value>` without allocating a wrapper object.
  return serializedUtf8Bytes(key) + 1 + cachedEntityBytes(value);
}

function mapById<T extends { readonly id: string }>(
  values: readonly T[],
): Map<string, T> {
  return new Map(values.map((value) => [value.id, value]));
}

export class NormalizedThreadStore {
  #state: NormalizedThreadState = {
    authoritative: false,
    notices: [],
  };
  #transport?: TransportCursor;
  #replayCursor?: string;
  #recovery: "current" | "catching_up" | "replacement_required" =
    "replacement_required";
  #snapshotBytes = 0;
  #summaryCount = 0;
  #capabilityThreadRevision = 0;
  #capabilityRunState?: NormalizedThreadSnapshot["runState"];
  #checkpointHandshake = false;
  #batchDepth = 0;
  #batchDirty = false;
  #batchItemsById?: Record<string, ConversationItem>;
  // Validate ordered SSE against its own queue/draft baseline. HTTP receipts
  // can advance the rendered fields while earlier events are still in flight.
  #streamApplication?: StreamApplicationProjection;
  // Snapshot summary revisions can include capabilities published ahead of
  // their queue. Only queue/application events establish an exact queue revision.
  #streamQueueRevision = 0;
  #streamQueueRevisionExact = false;
  #queueReceipt?: QueueProjection;
  #draftReceipt?: NormalizedDraft;
  // HTTP receipts may be newer than a connection's published watermark.
  // Checkpoints discard receipt view overlays but retain freshness evidence.
  #receiptThreadRevision?: number;
  #receiptDraftRevision?: number;
  #receiptNeedsConfirmation = false;
  readonly #resolvedInteractionReceipts = new Set<string>();
  readonly #listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  getSnapshot = (): NormalizedThreadState => this.#state;

  get state(): NormalizedThreadState {
    return this.#state;
  }

  /** Opaque SSE resume token for the last envelope accepted by this store. */
  get replayCursor(): string | undefined {
    return this.#replayCursor;
  }

  /** Current serialized snapshot size, maintained as normalized events apply. */
  get snapshotSerializedBytes(): number {
    return this.#snapshotBytes;
  }

  get capabilityThreadRevision(): number {
    return this.#capabilityThreadRevision;
  }

  /** A live run-state update can precede the matching action capabilities. */
  get awaitingRunStateCapabilities(): boolean {
    const snapshot = this.#state.snapshot;
    return this.#recovery === "current" && snapshot !== undefined &&
      this.#capabilityRunState !== snapshot.runState &&
      !this.#receiptNeedsConfirmation &&
      snapshot.thread.threadRevision >= (this.#receiptThreadRevision ?? 0) &&
      snapshot.draft.revision >= (this.#receiptDraftRevision ?? 0) &&
      !snapshot.interactions.some(({ id }) => this.#resolvedInteractionReceipts.has(id));
  }

  /**
   * Discards an entire browser projection before changing its server-selected
   * representation. Cursors and generations from one representation must
   * never be reused with another.
   */
  resetProjection(): void {
    this.#transport = undefined;
    this.#replayCursor = undefined;
    this.#recovery = "replacement_required";
    this.#snapshotBytes = 0;
    this.#streamApplication = undefined;
    this.#streamQueueRevision = 0;
    this.#streamQueueRevisionExact = false;
    this.#checkpointHandshake = false;
    this.#clearReceiptFences();
    this.#replaceState({ authoritative: false, notices: [] });
  }

  prepareForReconnect(): void {
    // A transport retry can safely replay a contiguous suffix over the
    // retained projection. Do not let a later connection callback downgrade a
    // hard protocol failure into this softer catch-up state.
    if (this.#recovery === "replacement_required") return;
    this.#recovery = "catching_up";
    if (this.#state.authoritative) {
      this.#replaceState({ ...this.#state, authoritative: false });
    }
  }

  requireReplacement(): void {
    this.#recovery = "replacement_required";
    // A replacement snapshot is a new baseline: the retained transport cursor
    // belongs to the discarded projection and must not gate it (a reused
    // anchor carries an older sequence, so keeping the cursor would either
    // ignore the anchor or wedge recovery behind a poisoned suffix).
    this.#transport = undefined;
    this.#replayCursor = undefined;
    if (this.#state.authoritative) {
      this.#replaceState({ ...this.#state, authoritative: false });
    }
  }

  confirmReplayCaughtUp(): void {
    if (
      this.#recovery !== "catching_up" ||
      this.#state.authoritative ||
      !this.#state.snapshot ||
      !this.#transport
    ) {
      return;
    }
    this.#recovery = "current";
    this.#checkpointHandshake = false;
    this.#replaceState({
      ...this.#state,
      authoritative: this.#authorityReady(this.#state.snapshot),
    });
  }

  applyQueueMutationProjection(input: {
    readonly generation: string;
    readonly threadRevision: number;
    readonly queue: readonly QueuedInputSummary[];
    readonly queuePause?: QueuePause;
    readonly draft?: NormalizedDraft;
  }): NormalizedThreadApplyResult {
    const snapshot = this.#state.snapshot;
    if (
      !snapshot ||
      this.#recovery === "replacement_required" ||
      input.generation !== this.#state.generation
    ) {
      return { kind: "ignored" };
    }
    if (input.threadRevision < snapshot.thread.threadRevision) {
      return { kind: "ignored" };
    }
    if (input.threadRevision === snapshot.thread.threadRevision) {
      if (!sameValue(snapshot.queue, input.queue)) {
        return this.#invalidate("queue_revision_conflict");
      }
      if (
        input.draft === undefined ||
        input.draft.revision < snapshot.draft.revision ||
        sameValue(snapshot.draft, input.draft)
      ) {
        return { kind: "ignored" };
      }
      if (input.draft.revision === snapshot.draft.revision) {
        return this.#invalidate("draft_revision_conflict");
      }
      this.#receiptThreadRevision = Math.max(
        this.#receiptThreadRevision ?? 0,
        input.threadRevision,
      );
      this.#draftReceipt = input.draft;
      this.#receiptDraftRevision = Math.max(
        this.#receiptDraftRevision ?? 0,
        input.draft.revision,
      );
      return this.#publishSnapshot({ ...snapshot, draft: input.draft });
    }
    if (
      input.draft &&
      input.draft.revision === snapshot.draft.revision &&
      !sameValue(snapshot.draft, input.draft)
    ) {
      return this.#invalidate("draft_revision_conflict");
    }
    this.#receiptThreadRevision = Math.max(
      this.#receiptThreadRevision ?? 0,
      input.threadRevision,
    );
    this.#queueReceipt = {
      threadRevision: input.threadRevision,
      queue: [...input.queue],
      queuePause: input.queuePause,
    };
    if (input.draft && input.draft.revision > snapshot.draft.revision) {
      this.#draftReceipt = input.draft;
      this.#receiptDraftRevision = Math.max(
        this.#receiptDraftRevision ?? 0,
        input.draft.revision,
      );
    }
    return this.#publishSnapshot({
      ...snapshot,
      thread: {
        ...snapshot.thread,
        threadRevision: input.threadRevision,
        queuedInputCount: queuedMessageCount(input.queue),
        queuePause: input.queuePause,
      },
      queue: this.#queueReceipt.queue,
      draft:
        input.draft && input.draft.revision > snapshot.draft.revision
          ? input.draft
          : snapshot.draft,
    });
  }

  /**
   * Applies the authoritative completion receipt for a blocking interaction.
   * The HTTP mutation and SSE event are two delivery paths for the same
   * resolution; either may arrive first, so this operation is idempotent and
   * deliberately leaves the transport cursor unchanged.
   */
  applyInteractionResolution(
    interactionId: string,
    generation = this.#state.generation,
  ): NormalizedThreadApplyResult {
    const snapshot = this.#state.snapshot;
    if (
      !snapshot ||
      generation !== this.#state.generation ||
      !snapshot.interactions.some(({ id }) => id === interactionId)
    ) {
      return { kind: "ignored" };
    }
    // At most the supported open-interaction window can await confirmation.
    // A broken stream must recover before another receipt can exceed it.
    if (
      this.#resolvedInteractionReceipts.size >= 32 &&
      !this.#resolvedInteractionReceipts.has(interactionId)
    ) {
      return this.#invalidate("interaction_receipt_limit_exceeded");
    }
    this.#resolvedInteractionReceipts.add(interactionId);
    return this.#publishSnapshot({
      ...snapshot,
      interactions: snapshot.interactions.filter(
        ({ id }) => id !== interactionId,
      ),
    });
  }

  /**
   * Runs a synchronous batch of envelope applications while reusing a single
   * scratch copy of `itemsById` for consecutive `item_upsert` deltas. Listener
   * notifications are deferred until the outermost batch completes and the
   * scratch reference is released, so subscribers never observe a snapshot
   * whose `itemsById` map is subsequently mutated.
   */
  runBatch<T>(operation: () => T): T {
    this.#batchDepth += 1;
    let notify = false;
    try {
      return operation();
    } finally {
      this.#batchDepth -= 1;
      if (this.#batchDepth === 0) {
        this.#batchItemsById = undefined;
        notify = this.#batchDirty;
        this.#batchDirty = false;
      }
      if (notify) {
        for (const listener of this.#listeners) listener();
      }
    }
  }

  apply(rawEnvelope: unknown): NormalizedThreadApplyResult {
    const parsed = threadEventEnvelopeSchema.safeParse(rawEnvelope);
    if (!parsed.success) {
      return this.#invalidate("invalid_thread_event");
    }
    const envelope = parsed.data;
    const cursor = transportCursor(envelope.eventId);
    const cursorResult = this.#acceptCursor(cursor, envelope);
    if (cursorResult) return cursorResult;

    if (envelope.event.type === "snapshot") {
      const invalid = validateSnapshotDerivedState(envelope.event.snapshot);
      if (invalid) return this.#invalidate(invalid);
      this.#batchItemsById = undefined;
      const sameGeneration = envelope.event.generation === this.#state.generation;
      const sameCapabilityRevision = envelope.event.snapshot.capabilities.revision === this.#state.snapshot?.capabilities.revision;
      if (!sameGeneration) {
        this.#clearReceiptFences();
      }
      this.#confirmReceiptProjection(envelope.event.snapshot, true);
      this.#replaceStreamApplication(envelope.event.snapshot);
      this.#transport = cursor;
      this.#replayCursor = envelope.eventId;
      this.#recovery = this.#checkpointHandshake ? "catching_up" : "current";
      this.#snapshotBytes = serializedUtf8Bytes(envelope.event.snapshot);
      this.#summaryCount = Object.keys(envelope.event.snapshot.summariesByTurnId).length;
      if (!sameGeneration || !sameCapabilityRevision) {
        this.#capabilityThreadRevision = envelope.event.snapshot.thread.threadRevision;
        this.#capabilityRunState = envelope.event.snapshot.capabilities.runState;
      }
      this.#replaceState({
        authoritative:
          !this.#checkpointHandshake &&
          this.#authorityReady(envelope.event.snapshot),
        generation: envelope.event.generation,
        snapshot: envelope.event.snapshot,
        notices: sameGeneration ? this.#state.notices : [],
      });
      return { kind: "applied" };
    }

    const snapshot = this.#state.snapshot;
    if (
      this.#recovery === "replacement_required" ||
      !snapshot ||
      envelope.event.generation !== this.#state.generation
    ) {
      return this.#invalidate("projection_generation_missing");
    }

    const result = this.#applyIncremental(envelope);
    if (result.kind !== "resnapshot_required") {
      this.#transport = cursor;
      this.#replayCursor = envelope.eventId;
      const event = envelope.event;
      if (event.type === "interaction_resolved") {
        this.#resolvedInteractionReceipts.delete(event.interactionId);
      } else if (event.type === "application_state_changed") {
        this.#confirmReceiptProjection(event.state);
      } else if (event.type === "draft_changed") {
        this.#confirmReceiptDraftRevision(event.draft.revision);
      } else if (
        event.type === "queue_changed" &&
        event.threadRevision === this.#streamQueueRevision &&
        sameValue(event.items, this.#streamApplication!.queue)
      ) {
        this.#confirmReceiptRevision(event.threadRevision);
      }
      const authoritative =
        this.#recovery === "current" &&
        this.#authorityReady(this.#state.snapshot!);
      if (authoritative !== this.#state.authoritative) {
        this.#replaceState({ ...this.#state, authoritative });
      }
    }
    return result;
  }

  /**
   * A connection-local checkpoint replaces the complete retained projection.
   * Its watermark is not a published snapshot event. Newer events may apply,
   * but only this connection's live marker restores mutation authority.
   */
  applyCheckpoint(rawCheckpoint: unknown): NormalizedThreadApplyResult {
    const parsed = threadCheckpointSchema.safeParse(rawCheckpoint);
    if (!parsed.success) return this.#invalidate("invalid_thread_checkpoint");
    const checkpoint = parsed.data;
    const cursor = transportCursor(checkpoint.eventId);
    if (
      this.#checkpointHandshake &&
      this.#transport?.generation === cursor.generation &&
      this.#transport.sequence === cursor.sequence &&
      this.#state.generation === checkpoint.projectionGeneration
    ) {
      return { kind: "ignored" };
    }
    const cursorResult = this.#acceptCursor(cursor, {
      eventId: checkpoint.eventId,
      projectionGeneration: checkpoint.projectionGeneration,
      event: {
        type: "snapshot",
        generation: checkpoint.projectionGeneration,
        snapshot: checkpoint.snapshot,
      },
    });
    if (cursorResult) return cursorResult;
    const invalid = validateSnapshotDerivedState(checkpoint.snapshot);
    if (invalid) return this.#invalidate(invalid);
    this.#batchItemsById = undefined;
    if (checkpoint.projectionGeneration !== this.#state.generation) {
      this.#clearReceiptFences();
    }
    this.#confirmReceiptProjection(checkpoint.snapshot, true);
    this.#replaceStreamApplication(checkpoint.snapshot);
    this.#transport = cursor;
    this.#replayCursor = checkpoint.eventId;
    this.#recovery = "catching_up";
    this.#snapshotBytes = serializedUtf8Bytes(checkpoint.snapshot);
    this.#summaryCount = Object.keys(checkpoint.snapshot.summariesByTurnId).length;
    this.#capabilityThreadRevision = checkpoint.capabilityThreadRevision;
    this.#capabilityRunState = checkpoint.capabilityRunState;
    this.#checkpointHandshake = true;
    this.#replaceState({
      authoritative: false,
      generation: checkpoint.projectionGeneration,
      snapshot: checkpoint.snapshot,
      notices: checkpoint.notices,
    });
    return { kind: "applied" };
  }

  #acceptCursor(
    cursor: TransportCursor,
    envelope: ThreadEventEnvelope,
  ): NormalizedThreadApplyResult | undefined {
    const previous = this.#transport;
    if (!previous) {
      return envelope.event.type === "snapshot"
        ? undefined
        : this.#invalidate("initial_snapshot_missing");
    }
    if (cursor.generation !== previous.generation) {
      return envelope.event.type === "snapshot"
        ? undefined
        : this.#invalidate("transport_generation_changed");
    }
    if (cursor.sequence < previous.sequence) {
      return { kind: "ignored" };
    }
    if (
      cursor.sequence === previous.sequence &&
      envelope.event.type !== "snapshot"
    ) {
      return { kind: "ignored" };
    }
    if (
      cursor.sequence === previous.sequence &&
      envelope.event.type === "snapshot" &&
      this.#state.authoritative
    ) {
      return { kind: "ignored" };
    }
    if (
      cursor.sequence !== previous.sequence + 1 &&
      envelope.event.type !== "snapshot"
    ) {
      return this.#invalidate("transport_sequence_gap");
    }
    return undefined;
  }

  #applyIncremental(
    envelope: ThreadEventEnvelope,
  ): NormalizedThreadApplyResult {
    const event = envelope.event;
    const visible = this.#state.snapshot!;
    const stream = this.#streamApplication!;
    const snapshot = this.#queueReceipt || this.#draftReceipt
      ? {
          ...visible,
          thread: {
            ...visible.thread,
            threadRevision: stream.threadRevision,
            queuedInputCount: queuedMessageCount(stream.queue),
            queuePause: stream.queuePause,
          },
          queue: stream.queue,
          draft: stream.draft,
        }
      : visible;
    switch (event.type) {
      case "history_prepend": {
        if (historyPageAlreadyApplied(snapshot, event.page)) {
          return { kind: "applied" };
        }
        const error = validateHistoryPrepend(snapshot, event.page);
        if (error) return this.#invalidate(error);
        const pageForks = forkCapabilitiesForTurns(
          event.page.turnsById,
          event.page.itemsById,
          snapshot.forkSource,
        );
        const addedSummaryCount = Object.keys(event.page.summariesByTurnId).length;
        const merged: NormalizedThreadSnapshot = {
          ...snapshot,
          orderedTurnIds: [
            ...event.page.orderedTurnIds,
            ...snapshot.orderedTurnIds,
          ],
          turnsById: { ...event.page.turnsById, ...snapshot.turnsById },
          forksByTurnId: {
            ...pageForks,
            ...snapshot.forksByTurnId,
          },
          itemsById: { ...event.page.itemsById, ...snapshot.itemsById },
          summariesByTurnId: addedSummaryCount
            ? { ...event.page.summariesByTurnId, ...snapshot.summariesByTurnId }
            : snapshot.summariesByTurnId,
          history: event.page.previousCursor
            ? {
                hasOlder: true,
                olderCursor: event.page.previousCursor,
              }
            : { hasOlder: false },
        };
        const result = this.#setSnapshot(merged, "history_window_limit_exceeded");
        if (result.kind === "applied") this.#summaryCount += addedSummaryCount;
        return result;
      }
      case "turn_upsert":
        return this.#upsertTurn(
          snapshot,
          event.turn,
          clampTurnFork(event.fork, snapshot.forkSource),
          event.summary,
        );
      case "fork_source_state_changed": {
        // This is an application-normalized event. Its availability has
        // already been clamped against inventory and recovery state at the
        // server boundary, so both positive and negative transitions are
        // authoritative here.
        const forksByTurnId = forkCapabilitiesForTurns(
          snapshot.turnsById,
          snapshot.itemsById,
          event.forkSource,
          snapshot.forksByTurnId,
        );
        return this.#setSnapshot({
          ...snapshot,
          forkSource: event.forkSource,
          forksByTurnId,
        });
      }
      case "item_upsert":
        return this.#upsertItem(snapshot, event.item);
      case "run_state":
        if (
          event.activeTurnId &&
          !Object.hasOwn(snapshot.turnsById, event.activeTurnId)
        ) {
          return this.#invalidate("active_turn_missing");
        }
        return this.#setSnapshot({
          ...snapshot,
          thread: { ...snapshot.thread, runState: event.state },
          capabilities: { ...snapshot.capabilities, runState: event.state },
          runState: event.state,
          ...(event.activeTurnId
            ? { activeTurnId: event.activeTurnId }
            : { activeTurnId: undefined }),
        });
      case "background_activity_changed":
        return this.#setSnapshot({
          ...snapshot,
          backgroundActivity: event.activity,
        });
      case "queue_changed": {
        if (event.threadRevision < this.#streamQueueRevision) {
          return { kind: "ignored" };
        }
        if (
          event.threadRevision === this.#streamQueueRevision &&
          !sameValue(snapshot.queue, event.items)
        ) {
          return this.#invalidate("queue_revision_conflict");
        }
        const conflict = this.#confirmQueueReceipt(
          event.threadRevision,
          event.items,
        );
        if (conflict) return this.#invalidate(conflict);
        const visibleUnchanged =
          event.threadRevision <= visible.thread.threadRevision &&
          sameValue(visible.thread.queuePause, event.queuePause) &&
          (this.#queueReceipt !== undefined ||
            sameValue(visible.queue, event.items));
        this.#streamQueueRevision = event.threadRevision;
        this.#streamQueueRevisionExact = true;
        const result = this.#setSnapshot({
          ...snapshot,
          thread: {
            ...snapshot.thread,
            threadRevision: Math.max(
              snapshot.thread.threadRevision,
              event.threadRevision,
            ),
            queuedInputCount: queuedMessageCount(event.items),
            queuePause: event.queuePause,
          },
          queue: event.items,
        });
        return result.kind === "applied" && visibleUnchanged
          ? { kind: "ignored" }
          : result;
      }
      case "capabilities_changed": {
        if (event.threadRevision < this.#capabilityThreadRevision) {
          return this.#invalidate("thread_revision_regressed");
        }
        const revision = providerFeatureProjectionRevisionResult(
          snapshot,
          event,
        );
        if (revision) return this.#invalidate(revision);
        this.#capabilityThreadRevision = event.threadRevision;
        this.#capabilityRunState = event.capabilities.runState;
        return this.#setSnapshot({
          ...snapshot,
          thread: {
            ...snapshot.thread,
            threadRevision: Math.max(
              snapshot.thread.threadRevision,
              event.threadRevision,
            ),
          },
          capabilities: {
            ...event.capabilities,
            runState: snapshot.runState,
            providerFeatures: reuseCapability(
              snapshot.capabilities.providerFeatures,
              event.capabilities.providerFeatures,
            ),
          },
          providerFeatures: event.providerFeatures,
        });
      }
      case "interaction_opened": {
        const interactions = mapById(snapshot.interactions);
        interactions.set(event.interaction.id, event.interaction);
        if (interactions.size > 32) {
          return this.#invalidate("interaction_limit_exceeded");
        }
        return this.#setSnapshot({
          ...snapshot,
          interactions: [...interactions.values()],
        });
      }
      case "interaction_resolved":
        return this.#setSnapshot({
          ...snapshot,
          interactions: snapshot.interactions.filter(
            ({ id }) => id !== event.interactionId,
          ),
        });
      case "turn_summary_changed": {
        const { turnId } = event.summary;
        if (!Object.hasOwn(snapshot.turnsById, turnId)) return { kind: "applied" };
        const update = this.#summaryUpdate(snapshot, turnId, turnSummaryDescriptor(event.summary));
        if (update === "conflict") return this.#invalidate("turn_summary_revision_conflict");
        if (!update) return { kind: "applied" };
        const result = this.#setSnapshot({ ...snapshot, summariesByTurnId: update.map },
          "snapshot_window_limit_exceeded", this.#snapshotBytes + update.bytes);
        if (result.kind === "applied" && update.added) this.#summaryCount++;
        return result;
      }
      case "usage_revision_changed":
        return { kind: "applied" };
      case "usage_changed":
        return this.#setSnapshot({ ...snapshot, usage: event.usage });
      case "thread_changed":
        if (
          event.thread.inventoryRevision < snapshot.thread.inventoryRevision ||
          event.thread.threadRevision < snapshot.thread.threadRevision
        ) {
          return this.#invalidate("thread_revision_regressed");
        }
        if (
          event.thread.runState !== snapshot.runState ||
          event.thread.queuedInputCount !== queuedMessageCount(snapshot.queue)
        ) {
          return this.#invalidate("thread_derived_state_conflict");
        }
        return this.#setSnapshot({ ...snapshot, thread: event.thread });
      case "draft_changed": {
        const revision = revisionResult(snapshot.draft, event.draft);
        if (revision) {
          return this.#invalidate(
            revision === "entity_revision_regressed"
              ? "draft_revision_regressed"
              : "draft_revision_conflict",
          );
        }
        const conflict = this.#confirmDraftReceipt(event.draft);
        if (conflict) return this.#invalidate(conflict);
        return this.#setSnapshot({ ...snapshot, draft: event.draft });
      }
      case "stashes_changed":
        return this.#setSnapshot({ ...snapshot, stashes: event.stashes });
      case "settings_changed":
        if (event.settings.revision < snapshot.settings.revision) {
          return this.#invalidate("settings_revision_regressed");
        }
        return this.#setSnapshot({ ...snapshot, settings: event.settings });
      case "attention_changed":
        return this.#setSnapshot({ ...snapshot, attention: event.attention });
      case "application_state_changed": {
        if (
          event.state.thread.inventoryRevision <
            snapshot.thread.inventoryRevision ||
          event.state.thread.threadRevision < snapshot.thread.threadRevision
        ) {
          return this.#invalidate("thread_revision_regressed");
        }
        const draftRevision = revisionResult(snapshot.draft, event.state.draft);
        if (draftRevision) {
          return this.#invalidate(
            draftRevision === "entity_revision_regressed"
              ? "draft_revision_regressed"
              : "draft_revision_conflict",
          );
        }
        const settingsRevision = revisionResult(
          snapshot.settings,
          event.state.settings,
        );
        if (settingsRevision) {
          return this.#invalidate(
            settingsRevision === "entity_revision_regressed"
              ? "settings_revision_regressed"
              : "settings_revision_conflict",
          );
        }
        const agentToolRevision = revisionResult(
          snapshot.agentTools,
          event.state.agentTools,
          sameAgentToolPolicyRevision,
        );
        if (agentToolRevision) {
          return this.#invalidate(
            agentToolRevision === "entity_revision_regressed"
              ? "agent_tool_policy_revision_regressed"
              : "agent_tool_policy_revision_conflict",
          );
        }
        const revision = providerFeatureProjectionRevisionResult(
          snapshot,
          event.state,
        );
        if (revision) return this.#invalidate(revision);
        if (
          this.#streamQueueRevisionExact &&
          event.state.thread.threadRevision === this.#streamQueueRevision &&
          !sameValue(event.state.queue, snapshot.queue)
        ) {
          return this.#invalidate("queue_revision_conflict");
        }
        const receiptConflict =
          this.#confirmQueueReceipt(
            event.state.thread.threadRevision,
            event.state.queue,
          ) ?? this.#confirmDraftReceipt(event.state.draft);
        if (receiptConflict) return this.#invalidate(receiptConflict);
        this.#streamQueueRevision = event.state.thread.threadRevision;
        this.#streamQueueRevisionExact = true;
        this.#capabilityThreadRevision = event.state.thread.threadRevision;
        this.#capabilityRunState = event.state.capabilities.runState;
        return this.#setSnapshot({
          ...snapshot,
          ...event.state,
          capabilities: {
            ...event.state.capabilities,
            providerFeatures: reuseCapability(
              snapshot.capabilities.providerFeatures,
              event.state.capabilities.providerFeatures,
            ),
          },
          ...(event.state.recovery
            ? { recovery: event.state.recovery }
            : { recovery: undefined }),
          forksByTurnId: forkCapabilitiesForTurns(
            snapshot.turnsById,
            snapshot.itemsById,
            event.state.forkSource,
            snapshot.forksByTurnId,
          ),
        });
      }
      case "questions_changed":
        return { kind: "applied" };
      case "notice":
        this.#replaceState({
          ...this.#state,
          notices: [...this.#state.notices, event.notice].slice(-100),
        });
        return { kind: "applied" };
      case "notice_dismissed":
        this.#replaceState({
          ...this.#state,
          notices: this.#state.notices.filter(notice => notice.id !== event.noticeId),
        });
        return { kind: "applied" };
      case "snapshot":
        throw new Error("snapshot handled before incremental dispatch");
    }
  }

  #summaryUpdate(snapshot: NormalizedThreadSnapshot, id: string, summary: TurnSummaryDescriptor | null) {
    const map = snapshot.summariesByTurnId;
    const prior = Object.hasOwn(map, id) ? map[id] : undefined;
    if (!summary) return prior ? "conflict" : undefined;
    if (prior && summary.revision <= prior.revision) {
      if (summary.revision !== prior.revision || summary.available !== prior.available || summary.origin !== prior.origin)
        return "conflict";
      return;
    }
    const bytes = prior ? cachedEntityBytes(summary) - cachedEntityBytes(prior)
      : cachedRecordEntryBytes(id, summary) + (this.#summaryCount > 0 ? 1 : 0);
    return { map: { ...map, [id]: summary }, bytes, added: !prior };
  }

  #upsertTurn(
    snapshot: NormalizedThreadSnapshot,
    turn: ConversationTurn,
    fork: NormalizedThreadSnapshot["forksByTurnId"][string],
    summary: TurnSummaryDescriptor | null,
  ): NormalizedThreadApplyResult {
    const update = this.#summaryUpdate(snapshot, turn.id, summary);
    if (update === "conflict") return this.#invalidate("turn_summary_revision_conflict");
    const prior = snapshot.turnsById[turn.id];
    const revision = revisionResult(prior, turn);
    if (revision) return this.#invalidate(revision);
    // revisionResult already confirmed deep equality when prior.revision === turn.revision;
    // when turn.revision > prior.revision the turns cannot be equal.
    if (
      prior &&
      prior.revision === turn.revision &&
      !update && sameValue(snapshot.forksByTurnId[turn.id], fork)
    ) {
      return { kind: "ignored" };
    }
    for (const itemId of turn.orderedItemIds) {
      const item = snapshot.itemsById[itemId];
      if (!item || item.turnId !== turn.id) {
        return this.#invalidate("turn_item_reference_invalid");
      }
    }
    if (fork.expectedTurnRevision !== conversationTurnSourceRevision(turn, snapshot.itemsById)) {
      return this.#invalidate("turn_fork_revision_invalid");
    }
    const next = {
      ...snapshot,
      orderedTurnIds: prior
        ? snapshot.orderedTurnIds
        : [...snapshot.orderedTurnIds, turn.id],
      summariesByTurnId: update?.map ?? snapshot.summariesByTurnId,
      turnsById: { ...snapshot.turnsById, [turn.id]: turn },
      forksByTurnId: { ...snapshot.forksByTurnId, [turn.id]: fork },
    };
    // Only the turn, its fork capability, and (for a new turn) its ID change.
    // Serializing retained message bodies here makes each turn revision scale
    // with the entire loaded history instead of the changed entities.
    const priorFork = snapshot.forksByTurnId[turn.id];
    const snapshotBytes =
      this.#snapshotBytes +
      (update?.bytes ?? 0) +
      (prior
        ? cachedEntityBytes(turn) - cachedEntityBytes(prior)
        : cachedRecordEntryBytes(turn.id, turn) +
          (hasEntries(snapshot.turnsById) ? 1 : 0) +
          serializedUtf8Bytes(turn.id) +
          (snapshot.orderedTurnIds.length > 0 ? 1 : 0)) +
      (priorFork
        ? cachedEntityBytes(fork) - cachedEntityBytes(priorFork)
        : cachedRecordEntryBytes(turn.id, fork) +
          (hasEntries(snapshot.forksByTurnId) ? 1 : 0));
    if (
      next.orderedTurnIds.length > MAXIMUM_NORMALIZED_TIMELINE_TURNS ||
      snapshotBytes > MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES
    ) {
      return this.#invalidate("timeline_window_limit_exceeded");
    }
    const result = this.#setSnapshot(
      next,
      "timeline_window_limit_exceeded",
      snapshotBytes,
    );
    if (result.kind === "applied" && update?.added) this.#summaryCount++;
    return result;
  }

  #upsertItem(
    snapshot: NormalizedThreadSnapshot,
    item: ConversationItem,
  ): NormalizedThreadApplyResult {
    if (!snapshot.turnsById[item.turnId]) {
      return this.#invalidate("item_turn_missing");
    }
    const prior = snapshot.itemsById[item.id];
    const revision = revisionResult(prior, item);
    if (revision) return this.#invalidate(revision);
    // revisionResult already proved equality when prior.revision === item.revision;
    // when item.revision > prior.revision the items cannot be equal.
    if (prior && prior.revision === item.revision) return { kind: "ignored" };
    const priorItemCount = itemCount(snapshot.itemsById);
    const nextItemCount = prior ? priorItemCount : priorItemCount + 1;
    const snapshotBytes =
      this.#snapshotBytes +
      (prior
        ? cachedEntityBytes(item) - cachedEntityBytes(prior)
        : cachedRecordEntryBytes(item.id, item) +
          (priorItemCount > 0 ? 1 : 0));
    if (
      nextItemCount > MAXIMUM_NORMALIZED_TIMELINE_ITEMS ||
      snapshotBytes > MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES
    ) {
      return this.#invalidate("timeline_window_limit_exceeded");
    }
    let itemsById: Record<string, ConversationItem>;
    if (this.#batchDepth > 0) {
      if (!this.#batchItemsById || this.#batchItemsById !== snapshot.itemsById) {
        this.#batchItemsById = { ...snapshot.itemsById };
      }
      itemsById = this.#batchItemsById;
      itemsById[item.id] = item;
    } else {
      itemsById = { ...snapshot.itemsById, [item.id]: item };
    }
    itemCounts.set(itemsById, nextItemCount);
    const next = { ...snapshot, itemsById };
    return this.#setSnapshot(
      next,
      "timeline_window_limit_exceeded",
      snapshotBytes,
    );
  }

  #replaceStreamApplication(snapshot: NormalizedThreadSnapshot): void {
    this.#streamQueueRevision = snapshot.thread.threadRevision;
    this.#streamQueueRevisionExact = false;
    this.#streamApplication = {
      threadRevision: snapshot.thread.threadRevision,
      queue: snapshot.queue,
      queuePause: snapshot.thread.queuePause,
      draft: snapshot.draft,
    };
    this.#queueReceipt = undefined;
    this.#draftReceipt = undefined;
  }

  #confirmQueueReceipt(
    threadRevision: number,
    queue: readonly QueuedInputSummary[],
  ): string | undefined {
    const receipt = this.#queueReceipt;
    if (!receipt || threadRevision < receipt.threadRevision) return;
    if (
      threadRevision === receipt.threadRevision &&
      !sameValue(queue, receipt.queue)
    ) {
      return "queue_revision_conflict";
    }
    this.#queueReceipt = undefined;
  }

  #confirmDraftReceipt(draft: NormalizedDraft): string | undefined {
    const receipt = this.#draftReceipt;
    if (!receipt || draft.revision < receipt.revision) return;
    if (draft.revision === receipt.revision && !sameValue(draft, receipt)) {
      return "draft_revision_conflict";
    }
    this.#draftReceipt = undefined;
  }

  #setSnapshot(
    snapshot: NormalizedThreadSnapshot,
    limitReason = "snapshot_window_limit_exceeded",
    knownSerializedBytes?: number,
  ): NormalizedThreadApplyResult {
    const receipt = this.#queueReceipt;
    const projected = receipt || this.#draftReceipt
      ? {
          ...snapshot,
          ...(receipt
            ? {
                thread: {
                  ...snapshot.thread,
                  threadRevision: Math.max(
                    snapshot.thread.threadRevision,
                    receipt.threadRevision,
                  ),
                  queuedInputCount: queuedMessageCount(receipt.queue),
                  queuePause: receipt.queuePause,
                },
                queue: receipt.queue,
              }
            : {}),
          draft: this.#draftReceipt ?? snapshot.draft,
        }
      : snapshot;
    return this.#publishSnapshot(
      projected,
      limitReason,
      knownSerializedBytes,
      {
        threadRevision: snapshot.thread.threadRevision,
        queue: snapshot.queue,
        queuePause: snapshot.thread.queuePause,
        draft: snapshot.draft,
      },
    );
  }

  #publishSnapshot(
    snapshot: NormalizedThreadSnapshot,
    limitReason = "snapshot_window_limit_exceeded",
    knownSerializedBytes?: number,
    streamApplication?: StreamApplicationProjection,
  ): NormalizedThreadApplyResult {
    let snapshotBytes = knownSerializedBytes;
    if (snapshotBytes === undefined) {
      const previous = this.#state.snapshot;
      snapshotBytes = previous
        ? this.#snapshotBytes + snapshotFieldByteDelta(previous, snapshot)
        : serializedUtf8Bytes(snapshot);
    }
    if (snapshotBytes > MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES) {
      return this.#invalidate(limitReason);
    }
    this.#snapshotBytes = snapshotBytes;
    if (streamApplication) this.#streamApplication = streamApplication;
    this.#replaceState({
      ...this.#state,
      snapshot,
      authoritative:
        this.#recovery === "current" && this.#authorityReady(snapshot),
    });
    return { kind: "applied" };
  }

  #invalidate(reason: string): NormalizedThreadApplyResult {
    this.#recovery = "replacement_required";
    // See requireReplacement: recovery starts from the next snapshot, not
    // from the discarded projection's transport cursor.
    this.#transport = undefined;
    this.#replayCursor = undefined;
    if (this.#state.authoritative) {
      this.#replaceState({ ...this.#state, authoritative: false });
    }
    return { kind: "resnapshot_required", reason };
  }

  #authorityReady(snapshot: NormalizedThreadSnapshot): boolean {
    return (
      this.#capabilityRunState === snapshot.runState &&
      !this.#receiptNeedsConfirmation &&
      snapshot.thread.threadRevision >= (this.#receiptThreadRevision ?? 0) &&
      snapshot.draft.revision >= (this.#receiptDraftRevision ?? 0) &&
      !snapshot.interactions.some(({ id }) =>
        this.#resolvedInteractionReceipts.has(id),
      )
    );
  }

  #confirmReceiptRevision(revision: number): void {
    if (
      this.#receiptThreadRevision !== undefined &&
      revision >= this.#receiptThreadRevision
    ) {
      this.#receiptThreadRevision = undefined;
      if (this.#receiptDraftRevision === undefined) {
        this.#receiptNeedsConfirmation = false;
      }
    }
  }

  #confirmReceiptDraftRevision(revision: number): void {
    if (
      this.#receiptDraftRevision !== undefined &&
      revision >= this.#receiptDraftRevision
    ) {
      this.#receiptDraftRevision = undefined;
      if (this.#receiptThreadRevision === undefined) {
        this.#receiptNeedsConfirmation = false;
      }
    }
  }

  #confirmReceiptProjection(
    snapshot: Pick<NormalizedThreadSnapshot, "thread" | "draft" | "interactions">,
    replacement = false,
  ): void {
    if (
      replacement &&
      (snapshot.thread.threadRevision < (this.#receiptThreadRevision ?? 0) ||
        snapshot.draft.revision < (this.#receiptDraftRevision ?? 0))
    ) {
      this.#receiptNeedsConfirmation = true;
    }
    this.#confirmReceiptRevision(snapshot.thread.threadRevision);
    this.#confirmReceiptDraftRevision(snapshot.draft.revision);
    const open = new Set(snapshot.interactions.map(({ id }) => id));
    for (const id of this.#resolvedInteractionReceipts) {
      if (!open.has(id)) this.#resolvedInteractionReceipts.delete(id);
    }
  }

  #clearReceiptFences(): void {
    this.#queueReceipt = undefined;
    this.#draftReceipt = undefined;
    this.#receiptThreadRevision = undefined;
    this.#receiptDraftRevision = undefined;
    this.#receiptNeedsConfirmation = false;
    this.#resolvedInteractionReceipts.clear();
  }

  #replaceState(state: NormalizedThreadState): void {
    this.#state = state;
    if (this.#batchDepth > 0) {
      this.#batchDirty = true;
      return;
    }
    for (const listener of this.#listeners) listener();
  }
}

/**
 * Entry counts of item maps. Maps are immutable, so a count is measured at
 * most once per map; each upsert derives its new map's count from the prior.
 */
const itemCounts = new WeakMap<
  Readonly<Record<string, ConversationItem>>,
  number
>();

function itemCount(
  itemsById: Readonly<Record<string, ConversationItem>>,
): number {
  let count = itemCounts.get(itemsById);
  if (count === undefined) {
    count = Object.keys(itemsById).length;
    itemCounts.set(itemsById, count);
  }
  return count;
}

function hasEntries(record: object): boolean {
  for (const key in record) {
    if (Object.hasOwn(record, key)) return true;
  }
  return false;
}

function snapshotFieldByteDelta(
  previous: NormalizedThreadSnapshot,
  next: NormalizedThreadSnapshot,
): number {
  let delta = 0;
  const keys = new Set([
    ...Object.keys(previous),
    ...Object.keys(next),
  ]) as Set<keyof NormalizedThreadSnapshot>;
  for (const key of keys) {
    if (previous[key] === next[key]) continue;
    if (key === "itemsById" || key === "turnsById" || key === "forksByTurnId" || key === "summariesByTurnId") {
      delta += recordMapByteDelta(previous[key], next[key]);
      continue;
    }
    // Snapshots are immutable and always nonempty. Count each present field
    // with one comma; the single missing trailing comma cancels in the delta.
    // JSON omits undefined fields, including cleared activeTurnId/recovery.
    // Shared timeline maps therefore need no traversal for metadata updates.
    if (previous[key] !== undefined) {
      delta -= serializedUtf8Bytes({ [key]: previous[key] }) - 1;
    }
    if (next[key] !== undefined) {
      delta += serializedUtf8Bytes({ [key]: next[key] }) - 1;
    }
  }
  return delta;
}

function recordMapByteDelta(
  previous: Readonly<Record<string, unknown>>,
  next: Readonly<Record<string, unknown>>,
): number {
  const previousKeys = Object.keys(previous);
  const nextKeys = Object.keys(next);
  let delta = Math.max(0, nextKeys.length - 1) - Math.max(0, previousKeys.length - 1);
  for (const key of previousKeys) {
    if (previous[key] !== next[key]) delta -= serializedUtf8Bytes({ [key]: previous[key] }) - 2;
  }
  for (const key of nextKeys) {
    if (previous[key] !== next[key]) delta += serializedUtf8Bytes({ [key]: next[key] }) - 2;
  }
  return delta;
}

function revisionResult<T extends { readonly revision: number }>(
  prior: T | undefined,
  next: T,
  equal: (left: T, right: T) => boolean = sameValue,
): string | undefined {
  if (!prior) return undefined;
  if (next.revision < prior.revision) {
    return "entity_revision_regressed";
  }
  if (next.revision === prior.revision && !equal(prior, next)) {
    return "entity_revision_conflict";
  }
  return undefined;
}

function providerFeatureProjectionRevisionResult(
  prior: Pick<NormalizedThreadSnapshot, "capabilities" | "providerFeatures">,
  next: Pick<NormalizedThreadSnapshot, "capabilities" | "providerFeatures">,
): string | undefined {
  for (const capability of next.capabilities.providerFeatures) {
    const priorCapability = prior.capabilities.providerFeatures.find(
      ({ ref }) =>
        ref.featureId === capability.ref.featureId &&
        ref.schemaVersion === capability.ref.schemaVersion,
    );
    if (!priorCapability) continue;
    if (capability.revision < priorCapability.revision) {
      return "provider_feature_revision_regressed";
    }
    if (capability.revision !== priorCapability.revision) continue;
    const stateFor = (
      projection: Pick<
        NormalizedThreadSnapshot,
        "capabilities" | "providerFeatures"
      >,
    ) =>
      projection.providerFeatures.find(
        ({ ref }) =>
          ref.featureId === capability.ref.featureId &&
          ref.schemaVersion === capability.ref.schemaVersion,
      );
    if (
      !sameProviderFeatureRevisionProjection(
        priorCapability,
        capability,
        stateFor(prior),
        stateFor(next),
      )
    ) {
      return "provider_feature_revision_conflict";
    }
  }
  return undefined;
}

function sameProviderFeatureRevisionProjection(
  priorCapability: NormalizedThreadSnapshot["capabilities"]["providerFeatures"][number],
  nextCapability: NormalizedThreadSnapshot["capabilities"]["providerFeatures"][number],
  priorState: NormalizedThreadSnapshot["providerFeatures"][number] | undefined,
  nextState: NormalizedThreadSnapshot["providerFeatures"][number] | undefined,
): boolean {
  if (!sameValue(priorState, nextState)) return false;
  if (sameValue(priorCapability, nextCapability)) return true;
  if (
    priorCapability.availability === "unavailable" ||
    nextCapability.availability === "unavailable"
  ) {
    return false;
  }
  const {
    availability: _priorAvailability,
    unavailableReason: _priorReason,
    operations: priorOperations,
    ...priorProviderCapability
  } = priorCapability;
  const {
    availability: _nextAvailability,
    unavailableReason: _nextReason,
    operations: nextOperations,
    ...nextProviderCapability
  } = nextCapability;
  if (!sameValue(priorProviderCapability, nextProviderCapability)) return false;
  if (!sameOperationProjection(priorOperations, nextOperations)) return false;
  return (
    priorCapability.availability !== nextCapability.availability ||
    sameValue(
      priorCapability.unavailableReason,
      nextCapability.unavailableReason,
    )
  );
}

function sameOperationProjection(
  prior: readonly unknown[],
  next: readonly unknown[],
): boolean {
  if (sameValue(prior, next)) return true;
  if (prior.length === 0 || next.length === 0) return false;
  const orderedSubset = (
    subset: readonly unknown[],
    superset: readonly unknown[],
  ): boolean => {
    let subsetIndex = 0;
    for (const operation of superset) {
      if (sameValue(subset[subsetIndex], operation)) subsetIndex += 1;
    }
    return subsetIndex === subset.length;
  };
  return orderedSubset(prior, next) || orderedSubset(next, prior);
}

function validateSnapshotDerivedState(
  snapshot: NormalizedThreadSnapshot,
): string | undefined {
  if (
    snapshot.thread.runState !== snapshot.runState ||
    snapshot.thread.queuedInputCount !== queuedMessageCount(snapshot.queue)
  ) {
    return "snapshot_derived_state_conflict";
  }
  return undefined;
}

function historyPageAlreadyApplied(
  snapshot: NormalizedThreadSnapshot,
  page: {
    readonly orderedTurnIds: readonly string[];
    readonly turnsById: Readonly<Record<string, ConversationTurn>>;
    readonly forksByTurnId: NormalizedThreadSnapshot["forksByTurnId"];
    readonly itemsById: Readonly<Record<string, ConversationItem>>;
  },
): boolean {
  if (
    page.orderedTurnIds.length === 0 ||
    page.orderedTurnIds.some(
      (id, index) => snapshot.orderedTurnIds[index] !== id,
    )
  ) {
    return false;
  }
  return (
    Object.entries(page.turnsById).every(
      ([id, turn]) =>
        JSON.stringify(snapshot.turnsById[id]) === JSON.stringify(turn),
    ) &&
    Object.entries(page.itemsById).every(
      ([id, item]) =>
        JSON.stringify(snapshot.itemsById[id]) === JSON.stringify(item),
    )
  );
}

function validateHistoryPrepend(
  snapshot: NormalizedThreadSnapshot,
  page: {
    readonly orderedTurnIds: readonly string[];
    readonly turnsById: Readonly<Record<string, ConversationTurn>>;
    readonly forksByTurnId: NormalizedThreadSnapshot["forksByTurnId"];
    readonly itemsById: Readonly<Record<string, ConversationItem>>;
    readonly previousCursor?: string;
  },
): string | undefined {
  const merged = {
    ...snapshot,
    orderedTurnIds: [...page.orderedTurnIds, ...snapshot.orderedTurnIds],
    turnsById: { ...page.turnsById, ...snapshot.turnsById },
    forksByTurnId: {
      ...forkCapabilitiesForTurns(page.turnsById, page.itemsById, snapshot.forkSource),
      ...snapshot.forksByTurnId,
    },
    itemsById: { ...page.itemsById, ...snapshot.itemsById },
    history: page.previousCursor
      ? {
          hasOlder: true as const,
          olderCursor: page.previousCursor,
        }
      : { hasOlder: false as const },
  };
  if (
    merged.orderedTurnIds.length > MAXIMUM_NORMALIZED_TIMELINE_TURNS ||
    Object.keys(merged.itemsById).length > MAXIMUM_NORMALIZED_TIMELINE_ITEMS
  ) {
    return "history_window_limit_exceeded";
  }
  // #setSnapshot enforces the exact byte budget from immutable field deltas
  // before publishing this merge. Do not serialize all retained text here.
  if (
    page.orderedTurnIds.some((id) => Object.hasOwn(snapshot.turnsById, id)) ||
    Object.keys(page.itemsById).some((id) =>
      Object.hasOwn(snapshot.itemsById, id),
    )
  ) {
    return "history_page_overlap";
  }
  return validateSnapshotDerivedState(merged);
}

function forkCapabilitiesForTurns(
  turnsById: NormalizedThreadSnapshot["turnsById"],
  itemsById: NormalizedThreadSnapshot["itemsById"],
  forkSource: NormalizedThreadSnapshot["forkSource"],
  previous?: NormalizedThreadSnapshot["forksByTurnId"],
): NormalizedThreadSnapshot["forksByTurnId"] {
  return Object.fromEntries(
    Object.entries(turnsById).map(([turnId, turn]) => {
      const completed =
        turn.status === "completed" && turn.endedBy === "agent_settled";
      const unavailableReason = !completed
        ? { text: "Only a successfully completed turn can be forked." }
        : (turn.forkUnavailableReason ??
          (forkSource.selectedCompletedTurn.available
            ? undefined
            : forkSource.selectedCompletedTurn.unavailableReason!));
      return [
        turnId,
        reuseCapability(previous?.[turnId], {
          sourceTurnId: turnId,
          expectedTurnRevision: conversationTurnSourceRevision(turn, itemsById),
          available: unavailableReason === undefined,
          ...(unavailableReason ? { unavailableReason } : {}),
        }),
      ];
    }),
  );
}

function clampTurnFork(
  fork: NormalizedThreadSnapshot["forksByTurnId"][string],
  forkSource: NormalizedThreadSnapshot["forkSource"],
): NormalizedThreadSnapshot["forksByTurnId"][string] {
  if (!fork.available || forkSource.selectedCompletedTurn.available) {
    return fork;
  }
  return {
    sourceTurnId: fork.sourceTurnId,
    expectedTurnRevision: fork.expectedTurnRevision,
    available: false,
    unavailableReason: forkSource.selectedCompletedTurn.unavailableReason!,
  };
}
