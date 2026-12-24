import { queuedMessageCount } from "../../shared/queued-input-order.js";
import { settleWhenDone } from "../../shared/thread-parking.js";
import { settleOperation, settlementCapabilityRevision } from "../conversations/thread-settlement-capability.js";
import { threadPayloadTooLarge } from "../domain/errors.js";
import { randomUUID } from "node:crypto";
import {
  MAXIMUM_NORMALIZED_TIMELINE_ITEMS,
  MAXIMUM_NORMALIZED_TIMELINE_TURNS,
  conversationTurnSourceRevision,
  normalizedThreadEventSchema,
  threadCheckpointSchema,
  type NormalizedThreadEvent,
  type ThreadEventEnvelope,
  type NormalizedThreadSnapshot,
  type ThreadForkSourceCapability,
  type ThreadCheckpoint,
  type RuntimeNotice,
} from "../../shared/protocol/conversation.js";
import {
  EventHub,
  type EventHubOptions,
  type EventSubscription,
} from "./event-hub.js";
import {
  MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES,
  cachedSerializedUtf8Bytes,
  isValidatedConversationItem,
  serializedUtf8Bytes,
} from "../../shared/protocol/payload.js";
import { SerializedMailbox } from "../conversations/serialized-mailbox.js";
import { threadEventFrame } from "./thread-event-frames.js";
import { isDetailedActivityItem } from "../conversations/thread-activity-projection.js";
import { sameAgentToolPolicyRevision } from "../../shared/agent-tool-policy.js";
import type { DismissRuntimeNoticeRequest } from "../../shared/protocol/api.js";
import { fitApplicationItemsToSnapshot, isApplicationPublicationItem, type ApplicationPublicationItem, type ApplicationProjectionInput } from "../conversations/application-publication-projection.js";
import { turnSummaryReserveBytes } from "../conversations/turn-summary-budget.js";
import type { ScopedTurnSummaryProjection } from "../domain/turn-summary-service.js";
import { turnSummaryDescriptor, type TurnSummaryChange, type TurnSummaryDescriptor } from "../../shared/protocol/turn-summaries.js";

export interface ThreadEventSubscription {
  readonly watermark: number;
  readonly replay: readonly ThreadEventEnvelope[];
  close(): void;
}

export interface ThreadCheckpointSubscription extends ThreadEventSubscription {
  readonly checkpoint: ThreadCheckpoint | undefined;
}

type ItemTurnEvent = Extract<NormalizedThreadEvent, { type: "item_upsert" | "turn_upsert" }>;
type TurnUpsert = Extract<ItemTurnEvent, { type: "turn_upsert" }>;
export type SourceItemTurnEvent = Exclude<ItemTurnEvent, TurnUpsert> | (Omit<TurnUpsert, "summary"> & { summary?: TurnSummaryDescriptor | null });
type SourceEvent = Exclude<NormalizedThreadEvent, TurnUpsert> | SourceItemTurnEvent;
type SummarySource = Pick<NormalizedThreadSnapshot, "turnsById" | "itemsById">;

/** A thread stream always replays a suffix of at most this many bytes. */
export const THREAD_SSE_SMALL_REPLAY_BYTES = 64 * 1_024;

/**
 * What replaying one event costs any subscriber, at least. Summary-mode
 * subscribers receive snapshots, history pages and detailed activity items
 * with that activity reduced to summaries, so those events have no lower
 * bound; every other event is written unchanged in every activity mode.
 */
function replayCostFloor(type: string, data: unknown, bytes: number): number {
  const { event } = data as ThreadEventEnvelope;
  if (type === "snapshot" || type === "history_prepend") return 0;
  if (event.type === "item_upsert" && isDetailedActivityItem(event.item)) return 0;
  return bytes;
}

/**
 * Validated normalized thread publication boundary.
 *
 * The first event for every projection generation must be a complete snapshot.
 * Transport IDs remain owned by EventHub and are embedded into the browser
 * envelope rather than being confused with projection generations.
 */
export class ThreadEventHub {
  readonly #hub: EventHub<ThreadEventEnvelope>;
  readonly #applicationPublications = new SerializedMailbox();
  readonly #subscriberCountListeners = new Set<(count: number) => void>();
  #internalSubscriberCount = 0;
  #projectionGeneration?: string;
  #snapshot?: NormalizedThreadSnapshot;
  // Shares native item objects with the fitted view; only optional page
  // membership differs. This process-local source is never persisted.
  #sourceSnapshot?: NormalizedThreadSnapshot;
  #sourceAdmissionBytes = 0;
  #sourceItemCount = 0;
  #snapshotAdmissionBytes = 0;
  // Admission reserves future descriptor growth. Replay costing uses
  // actual wire bytes; zero entry costs denote member turns without a row.
  readonly #summaryEntryCosts = new Map<string, number>();
  #summaryReserve = 0;
  #summaryWireGrowth = 0;
  #summaryEntries = 0;
  #summaryDirty = false;
  #replayFloor = 0;
  readonly #invalidationListeners = new Set<() => void>();
  #recovery?: Promise<ThreadEventEnvelope>;
  #snapshotItemCount = 0;
  #visibleApplicationIds: ReadonlySet<string> = new Set();
  #sourcePages: ReadonlyMap<string, ApplicationPublicationItem> = new Map();
  #checkpoint?: ThreadCheckpoint;
  readonly #unreferencedItems = new Set<string>();
  #checkpointNeedsSchemaValidation = false;
  #notices: readonly RuntimeNotice[] = [];
  #noticeBytesFor?: readonly RuntimeNotice[];
  #noticeBytes = 0;
  #capabilityThreadRevision = 0;
  #queueThreadRevision = 0;
  #capabilityRunState: NormalizedThreadSnapshot["runState"] = "idle";

  constructor(options: EventHubOptions = {}, private readonly readSummaries?: ScopedTurnSummaryProjection) {
    this.#hub = new EventHub({
      ...options,
      supersedesReplay: (type) => type === "snapshot",
      servableReplay: {
        costFloor: replayCostFloor,
        servableBytes: () => this.#servableReplayBytes(),
      },
    });
  }

  /**
   * A thread stream replays a suffix only while it costs no more than a
   * checkpoint (or is small), so no subscriber can accept a suffix costing
   * twice the current snapshot and notices plus the small-replay allowance.
   * The margin covers snapshot growth from later events and frame overhead.
   */
  #servableReplayBytes(): number {
    if (this.#noticeBytesFor !== this.#notices) {
      this.#noticeBytesFor = this.#notices;
      this.#noticeBytes = serializedUtf8Bytes(this.#notices);
    }
    return THREAD_SSE_SMALL_REPLAY_BYTES + 2 * (this.#snapshotAdmissionBytes - this.#summaryReserve + this.#summaryWireGrowth + this.#noticeBytes);
  }

  get transportGeneration(): string {
    return this.#hub.generation;
  }

  get watermark(): number {
    return this.#hub.watermark;
  }

  get subscriberCount(): number {
    return Math.max(
      0,
      this.#hub.subscriberCount - this.#internalSubscriberCount,
    );
  }

  get retainedEventCount(): number {
    return this.#hub.retainedEventCount;
  }

  get retainedBytes(): number {
    return this.#hub.retainedBytes;
  }

  get projectionGeneration(): string | undefined {
    return this.#projectionGeneration;
  }

  get snapshot(): NormalizedThreadSnapshot | undefined {
    return this.#summaryDirty ? undefined : this.#snapshot;
  }

  /** Runtime admissions and detach decisions use the last published controls during summary recovery. */
  get retainedControls(): Pick<NormalizedThreadSnapshot, "capabilities" | "settings" | "recovery" | "interactions"> | undefined {
    return this.#snapshot;
  }

  get sourceSnapshot(): NormalizedThreadSnapshot | undefined {
    return this.#summaryDirty ? undefined : this.#sourceSnapshot;
  }

  onSummaryInvalidated(listener: () => void, watermark = this.watermark): () => void {
    this.#invalidationListeners.add(listener);
    if (this.#summaryDirty || watermark < this.#replayFloor) listener();
    return () => { this.#invalidationListeners.delete(listener); };
  }

  recoverSummaryProjection(capture: () => Promise<ThreadEventEnvelope>): Promise<ThreadEventEnvelope> {
    if (!this.#summaryDirty) return capture();
    this.#recovery ??= Promise.resolve().then(capture).finally(() => { this.#recovery = undefined; });
    return this.#recovery;
  }

  #invalidateSummaries(): void {
    if (this.#summaryDirty) return;
    this.#summaryDirty = true;
    this.#checkpoint = undefined;
    for (const listener of this.#invalidationListeners) listener();
  }

  /** Refresh the inventory-only gate without treating retained native controls as newly authorized. */
  refreshSettlementAvailability(readAvailable: () => boolean): void {
    const snapshot = this.snapshot;
    const generation = this.#projectionGeneration;
    if (!snapshot || !generation || this.subscriberCount === 0) return;
    const settle = snapshot.capabilities.operations.find(operation => operation.id === "settle");
    // Only a fresh foreground snapshot can authorize replacing a pending
    // action. A callback or background-work refresh can arrive during release.
    if (!settle || snapshot.thread.pendingAction || settle.label.text === settleWhenDone) return;
    const available = readAvailable();
    if (settle.available === available) return;
    this.publish({
      type: "capabilities_changed", generation, threadRevision: this.#capabilityThreadRevision,
      capabilities: {
        ...snapshot.capabilities, runState: this.#capabilityRunState,
        revision: settlementCapabilityRevision(snapshot.capabilities.revision, available),
        operations: snapshot.capabilities.operations.map(operation => operation === settle ? settleOperation(available) : operation),
      },
      providerFeatures: snapshot.providerFeatures,
    });
  }

  publishSummaryChange(summary: TurnSummaryChange): void {
    if (!this.#projectionGeneration || this.#summaryDirty) return;
    this.publish({ type: "turn_summary_changed", generation: this.#projectionGeneration, summary });
  }

  #projectSummaries(source: SummarySource, ids: readonly string[], sameGeneration = true): NormalizedThreadSnapshot["summariesByTurnId"] {
    if (!this.readSummaries || !ids.length) return {};
    try {
      const result = this.readSummaries(source, ids);
      for (const clear of result.clears) this.publishSummaryChange(clear);
      if (sameGeneration && this.#sourceSnapshot && !this.#summaryDirty) {
        for (const id of ids) assertSummaryRevision(this.#sourceSnapshot.summariesByTurnId[id], result.summariesByTurnId[id]);
      }
      return result.summariesByTurnId;
    } catch (error) {
      this.#invalidateSummaries();
      throw error;
    }
  }

  get threadSummary(): NormalizedThreadSnapshot["thread"] | undefined {
    return this.#snapshot?.thread;
  }

  eventIdAt(sequence: number): string {
    if (!Number.isSafeInteger(sequence) || sequence < 0) {
      throw new Error("thread_event_sequence_invalid");
    }
    return `${this.#hub.generation}.${sequence}`;
  }

  sequenceOf(eventId: string): number | undefined {
    const prefix = `${this.#hub.generation}.`;
    if (!eventId.startsWith(prefix)) return undefined;
    const rawSequence = eventId.slice(prefix.length);
    if (!/^(0|[1-9]\d*)$/.test(rawSequence)) return undefined;
    const sequence = Number(rawSequence);
    return Number.isSafeInteger(sequence) &&
      sequence >= 0 &&
      sequence <= this.#hub.watermark
      ? sequence
      : undefined;
  }

  /**
   * Order application capture through publication across actor replacements
   * and durable-state updates. The boundary belongs to the retained hub, so
   * replacing a runtime binding cannot start an independent publication queue.
   * Actor capture and provider catalog refresh must finish before entering;
   * queued captures use cached presentation. Synchronous runtime deltas remain
   * independent and are merged against the current snapshot.
   */
  serializeApplicationPublication<T>(operation: () => T | Promise<T>): Promise<T> {
    return this.#applicationPublications.enqueue(operation);
  }

  /** A native item and its owning turn must reach a capacity reset together. */
  publishBatch(events: readonly SourceItemTurnEvent[], assertCurrent?: (source: SummarySource, ids: readonly string[]) => void): readonly ThreadEventEnvelope[] {
    if (events.some(event => event.type !== "item_upsert" && event.type !== "turn_upsert")) throw new Error("thread_projection_item_turn_batch_required");
    if (!events.length) return [];
    return this.#publishItemTurnBatch(this.#prepareItemTurnBatch(events, assertCurrent));
  }

  #prepareItemTurnBatch(events: readonly SourceItemTurnEvent[], assertCurrent?: (source: SummarySource, ids: readonly string[]) => void): ItemTurnEvent[] {
    const source = this.#sourceSnapshot;
    if (!source || this.#summaryDirty) throw new Error("thread_projection_snapshot_required");
    const changedIds = new Set<string>();
    const turns = new Map<string, TurnUpsert["turn"]>();
    for (const event of events) {
      if (event.generation !== this.#projectionGeneration) throw new Error("thread_projection_snapshot_required");
      if (event.type === "turn_upsert") turns.set(event.turn.id, event.turn);
      changedIds.add(event.type === "turn_upsert" ? event.turn.id : event.item.turnId);
    }
    const ids = [...changedIds].filter(id => {
      const turn = turns.get(id) ?? source.turnsById[id];
      return turn && (!Object.hasOwn(source.turnsById, id) || turn.status !== "in_progress");
    });
    let summaries = source.summariesByTurnId;
    if (this.readSummaries && ids.length) {
      // Only settled edits and new admissions need the prospective batch source.
      // In-progress streaming takes no full-window copy, hash, or SQLite read here.
      let prospective = source;
      for (const raw of events) {
        const event = raw.type === "turn_upsert" ? { ...raw, summary: source.summariesByTurnId[raw.turn.id] ?? null } : raw;
        prospective = applyIncremental(prospective, event);
      }
      assertCurrent?.(prospective, ids);
      const projected = this.#projectSummaries(prospective, ids);
      summaries = { ...source.summariesByTurnId, ...projected };
    }
    return events.map(event => event.type === "item_upsert" ? event : { ...event, summary: summaries[event.turn.id] ?? null });
  }

  #publishItemTurnBatch(events: readonly ItemTurnEvent[]): readonly ThreadEventEnvelope[] {
    if (events.length < 2 || (this.#sourcePages.size === 0 && !events.some(event => event.type === "item_upsert" && isApplicationPublicationItem(event.item)))) {
      return events.map(event => this.#publishPrepared(event)!);
    }
    if (!this.#sourceSnapshot) throw new Error("thread_projection_snapshot_required");
    let source = this.#sourceSnapshot;
    let bytes = this.#sourceAdmissionBytes;
    let itemCount = this.#sourceItemCount;
    let pages = this.#sourcePages;
    let published = this.#snapshot!;
    let publishedBytes = this.#snapshotAdmissionBytes;
    let publishedCount = this.#snapshotItemCount;
    let prefixOverflow = false;
    let expectedPageIds = this.#visibleApplicationIds;
    for (const event of events) if (event.type === "item_upsert" && isApplicationPublicationItem(event.item) && !this.#sourcePages.has(event.item.id)) expectedPageIds = new Set([...expectedPageIds, event.item.id]);
    const allSourcePagesVisible = this.#sourcePages.size === this.#visibleApplicationIds.size;
    const pending: { event: ItemTurnEvent; source: NormalizedThreadSnapshot; bytes: number; itemCount: number;
      pages: ReadonlyMap<string, ApplicationPublicationItem>; published: NormalizedThreadSnapshot; publishedBytes: number; publishedCount: number }[] = [];
    for (const raw of events) {
      const event = normalizedThreadEventSchema.parse(raw);
      if ((event.type !== "item_upsert" && event.type !== "turn_upsert") || event.generation !== this.#projectionGeneration) throw new Error("thread_projection_item_turn_batch_required");
      const next = applyIncremental(source, event);
      const nextCount = nextItemCount(source, event, itemCount);
      bytes += snapshotFieldByteDelta(source, next, event, itemCount, nextCount);
      itemCount = nextCount;
      source = next;
      pages = nextApplicationPublicationItems(pages, event);
      const visibleEvent = allSourcePagesVisible ? event : visibleTurnEvent(event, pages, expectedPageIds);
      if (allSourcePagesVisible) {
        published = source;
        publishedBytes = bytes;
        publishedCount = itemCount;
      } else {
        const nextPublished = applyIncremental(published, visibleEvent);
        const nextPublishedCount = nextItemCount(published, visibleEvent, publishedCount);
        publishedBytes += snapshotFieldByteDelta(published, nextPublished, visibleEvent, publishedCount, nextPublishedCount);
        publishedCount = nextPublishedCount;
        published = nextPublished;
      }
      if (publishedBytes > MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES || publishedCount > MAXIMUM_NORMALIZED_TIMELINE_ITEMS) {
        prefixOverflow = true;
      }
      pending.push({ event: visibleEvent, source, bytes, itemCount, pages, published, publishedBytes, publishedCount });
    }
    const fitted = fitApplicationItemsToSnapshot(source, bytes, pages, itemCount);
    if (fitted.serializedBytes > MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES ||
      itemCount - pages.size + fitted.applicationIds.size > MAXIMUM_NORMALIZED_TIMELINE_ITEMS) throw threadPayloadTooLarge();
    const omittedPageEvent = events.some(event => event.type === "item_upsert" && isApplicationPublicationItem(event.item) && !fitted.applicationIds.has(event.item.id));
    if (prefixOverflow || omittedPageEvent || !samePageIds(fitted.applicationIds, expectedPageIds)) {
      const event = normalizedThreadEventSchema.parse({ type: "snapshot", generation: events[0]!.generation, snapshot: fitted.snapshot });
      this.#sourceSnapshot = source;
      this.#sourceAdmissionBytes = bytes;
      this.#sourceItemCount = itemCount;
      this.#sourcePages = pages;
      this.#visibleApplicationIds = fitted.applicationIds;
      this.#snapshot = fitted.snapshot;
      this.#snapshotAdmissionBytes = fitted.serializedBytes;
      this.#snapshotItemCount = itemCount - pages.size + fitted.applicationIds.size;
      this.#checkpoint = undefined;
      return [this.#publishEnvelope(event)];
    }
    return pending.map(step => {
      this.#sourceSnapshot = step.source;
      this.#sourceAdmissionBytes = step.bytes;
      this.#sourceItemCount = step.itemCount;
      this.#sourcePages = step.pages;
      this.#snapshot = step.published;
      this.#snapshotAdmissionBytes = step.publishedBytes;
      this.#snapshotItemCount = step.publishedCount;
      if (step.event.type === "item_upsert" && isApplicationPublicationItem(step.event.item) && !this.#visibleApplicationIds.has(step.event.item.id)) {
        this.#visibleApplicationIds = new Set([...this.#visibleApplicationIds, step.event.item.id]);
      }
      this.#checkpoint = undefined;
      return this.#publishEnvelope(step.event);
    });
  }

  publish(rawEvent: Exclude<SourceEvent, { type: "notice" }>, sourceTimeline?: ApplicationProjectionInput): ThreadEventEnvelope;
  publish(rawEvent: SourceEvent, sourceTimeline?: ApplicationProjectionInput): ThreadEventEnvelope | undefined;
  publish(rawEvent: SourceEvent, sourceTimeline?: ApplicationProjectionInput): ThreadEventEnvelope | undefined {
    if (rawEvent.type === "turn_upsert" || rawEvent.type === "item_upsert") {
      return this.#publishPrepared(this.#prepareItemTurnBatch([rawEvent])[0]!);
    }
    return this.#publishPrepared(rawEvent, sourceTimeline);
  }

  #publishPrepared(rawEvent: NormalizedThreadEvent, sourceTimeline?: ApplicationProjectionInput): ThreadEventEnvelope | undefined {
    const priorGeneration = this.#projectionGeneration;
    const priorCapabilityRevision = this.#snapshot?.capabilities.revision;
    let event: NormalizedThreadEvent;
    if (rawEvent.type === "snapshot") {
      const timeline = sourceTimeline ?? rawEvent.snapshot;
      const summariesByTurnId = this.#projectSummaries(timeline, timeline.orderedTurnIds, rawEvent.generation === priorGeneration);
      const sourceSnapshot = {
        ...rawEvent.snapshot,
        orderedTurnIds: [...timeline.orderedTurnIds],
        turnsById: timeline.turnsById,
        itemsById: timeline.itemsById,
        summariesByTurnId,
      };
      const bytes = serializedUtf8Bytes({ ...sourceSnapshot, summariesByTurnId: {} }) + turnSummaryReserveBytes(timeline.orderedTurnIds);
      const itemCount = Object.keys(sourceSnapshot.itemsById).length;
      const pages = new Map(Object.entries(sourceSnapshot.itemsById).filter((entry): entry is [string, ApplicationPublicationItem] => isApplicationPublicationItem(entry[1])));
      const fitted = fitApplicationItemsToSnapshot(sourceSnapshot, bytes, pages, itemCount);
      if (fitted.serializedBytes > MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES) throw threadPayloadTooLarge();
      event = normalizedThreadEventSchema.parse({ ...rawEvent, snapshot: fitted.snapshot });
      this.#sourceSnapshot = fitted.snapshot === sourceSnapshot && event.type === "snapshot" ? event.snapshot : sourceSnapshot;
      this.#sourceAdmissionBytes = bytes;
      this.#sourceItemCount = itemCount;
      this.#snapshotAdmissionBytes = fitted.serializedBytes;
      this.#snapshotItemCount = itemCount - pages.size + fitted.applicationIds.size;
      this.#visibleApplicationIds = fitted.applicationIds;
      this.#sourcePages = pages;
    } else if (this.#summaryDirty || rawEvent.generation !== priorGeneration) {
      throw new Error("thread_projection_snapshot_required");
    } else if (rawEvent.type === "turn_summary_changed") {
      try {
        const changed = normalizedThreadEventSchema.parse(rawEvent);
        if (changed.type !== "turn_summary_changed") throw new Error("thread_projection_summary_event_required");
        return this.#publishChangedSummary(changed);
      } catch (error) {
        this.#invalidateSummaries();
        throw error;
      }
    } else if (rawEvent.type === "history_prepend") {
      if (rawEvent.page.orderedTurnIds.some(id => Object.hasOwn(this.#sourceSnapshot!.turnsById, id))) {
        throw new Error("thread_projection_history_overlap");
      }
      const summariesByTurnId = this.#projectSummaries(rawEvent.page, rawEvent.page.orderedTurnIds);
      event = normalizedThreadEventSchema.parse({ ...rawEvent, page: { ...rawEvent.page, summariesByTurnId } });
    } else if (
      rawEvent.type === "item_upsert" &&
      isValidatedConversationItem(rawEvent.item) &&
      Object.keys(rawEvent).length === 3
    ) {
      event = rawEvent;
    } else {
      event = normalizedThreadEventSchema.parse(rawEvent);
    }
    if (event.type === "snapshot") {
      if (this.#summaryDirty) {
        this.#replayFloor = this.watermark + 1;
        this.#summaryDirty = false;
      }
      const sameGeneration = event.generation === priorGeneration;
      this.#projectionGeneration = event.generation;
      this.#snapshot = event.snapshot;
      this.#unreferencedItems.clear();
      this.#checkpointNeedsSchemaValidation = false;
      if (!sameGeneration) this.#notices = [];
      if (!sameGeneration || event.snapshot.capabilities.revision !== priorCapabilityRevision) {
        this.#capabilityThreadRevision = event.snapshot.thread.threadRevision;
        this.#capabilityRunState = event.snapshot.capabilities.runState;
      }
    } else if (event.generation !== this.#projectionGeneration) {
      throw new Error("thread_projection_snapshot_required");
    } else {
      // Repeated provider warnings are one visible occurrence. Preserve its
      // identity and timestamp without advancing replay or notifying viewers.
      if (event.type === "notice") {
        const incoming = event.notice;
        if (this.#notices.some(notice => notice.tone === incoming.tone && notice.message.text === incoming.message.text)) return undefined;
        // Provider IDs can be reused for different diagnostics. Each accepted
        // application occurrence owns a unique identity for rendering/dismissal.
        event = { ...event, notice: { ...incoming, id: randomUUID() } };
      }
      if (
        event.type === "capabilities_changed" &&
        event.threadRevision < this.#capabilityThreadRevision
      ) {
        throw new Error("thread_projection_thread_revision_regressed");
      }
      const source = this.#sourceSnapshot ?? this.#snapshot;
      if (event.type === "queue_changed" && source) {
        if (event.threadRevision < source.thread.threadRevision) {
          throw new Error("thread_projection_thread_revision_regressed");
        }
        // Capabilities may already carry the revision of an append-and-resume
        // before the matching queue reaches this hub. Compare content only
        // against a projection that actually included the queue.
        if (event.threadRevision === this.#queueThreadRevision && !sameValue(source.queue, event.items)) {
          throw new Error("thread_projection_queue_revision_conflict");
        }
      }
      const nextSource = applyIncremental(source, event);
      const itemCount = nextItemCount(source!, event, this.#sourceItemCount);
      const sourceBytes = this.#sourceAdmissionBytes + snapshotFieldByteDelta(source!, nextSource, event, this.#sourceItemCount, itemCount);
      const pages = nextApplicationPublicationItems(this.#sourcePages, event);
      const unchangedVisiblePages = event.type === "item_upsert" && !isApplicationPublicationItem(event.item) &&
        Object.hasOwn(source!.itemsById, event.item.id) && pages === this.#sourcePages && pages.size === this.#visibleApplicationIds.size &&
        sourceBytes <= MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES && itemCount <= MAXIMUM_NORMALIZED_TIMELINE_ITEMS;
      const fitted = unchangedVisiblePages
        ? { snapshot: nextSource, serializedBytes: sourceBytes, applicationIds: this.#visibleApplicationIds }
        : fitApplicationItemsToSnapshot(nextSource, sourceBytes, pages, itemCount);
      if (fitted.serializedBytes > MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES ||
        itemCount - pages.size + fitted.applicationIds.size > MAXIMUM_NORMALIZED_TIMELINE_ITEMS) {
        throw threadPayloadTooLarge();
      }
      let expectedPageIds = this.#visibleApplicationIds;
      if (event.type === "history_prepend") {
        const added = Object.values(event.page.itemsById).filter(item => isApplicationPublicationItem(item));
        if (added.length) expectedPageIds = new Set([...expectedPageIds, ...added.map(item => item.id)]);
      }
      const membershipChanged = !samePageIds(fitted.applicationIds, expectedPageIds);
      const hiddenApplicationPublicationItem = event.type === "item_upsert" && isApplicationPublicationItem(event.item) && !fitted.applicationIds.has(event.item.id);
      if (membershipChanged || hiddenApplicationPublicationItem) {
        // A complete reset clears removed items, and includes both newly
        // admitted page items and every changed turn in one consistent frame.
        event = normalizedThreadEventSchema.parse({ type: "snapshot", generation: event.generation, snapshot: fitted.snapshot });
      } else if (
        event.type === "turn_upsert" &&
        fitted.snapshot.turnsById[event.turn.id] !== event.turn
      ) {
        event = normalizedThreadEventSchema.parse({ ...event, turn: fitted.snapshot.turnsById[event.turn.id] });
      }
      this.#sourceSnapshot = nextSource;
      this.#sourceAdmissionBytes = sourceBytes;
      this.#sourceItemCount = itemCount;
      this.#snapshotAdmissionBytes = fitted.serializedBytes;
      this.#snapshotItemCount = itemCount - pages.size + fitted.applicationIds.size;
      this.#visibleApplicationIds = fitted.applicationIds;
      this.#sourcePages = pages;
      this.#snapshot = fitted.snapshot;
      if (event.type === "snapshot") {
        this.#unreferencedItems.clear();
        this.#checkpointNeedsSchemaValidation = false;
      } else if (event.type === "item_upsert") {
        if (!Object.hasOwn(source!.itemsById, event.item.id)) {
          this.#unreferencedItems.add(event.item.id);
        }
        if (event.item.providerFeatures?.length) {
          this.#checkpointNeedsSchemaValidation = true;
        }
      } else if (event.type === "turn_upsert") {
        for (const itemId of event.turn.orderedItemIds) {
          this.#unreferencedItems.delete(itemId);
        }
      } else if (
        event.type === "capabilities_changed" ||
        event.type === "application_state_changed" ||
        event.type === "run_state"
      ) {
        this.#checkpointNeedsSchemaValidation = true;
      }
      if (event.type === "snapshot") {
        if (event.snapshot.capabilities.revision !== priorCapabilityRevision) {
          this.#capabilityThreadRevision = event.snapshot.thread.threadRevision;
          this.#capabilityRunState = event.snapshot.capabilities.runState;
        }
      }
      if (event.type === "capabilities_changed")
        this.#capabilityThreadRevision = event.threadRevision;
      if (event.type === "application_state_changed")
        this.#capabilityThreadRevision = event.state.thread.threadRevision;
      if (event.type === "capabilities_changed")
        this.#capabilityRunState = event.capabilities.runState;
      if (event.type === "application_state_changed")
        this.#capabilityRunState = event.state.capabilities.runState;
      if (event.type === "notice")
        this.#notices = [...this.#notices, event.notice].slice(-100);
      if (event.type === "notice_dismissed") {
        const dismissedId = event.noticeId;
        this.#notices = this.#notices.filter(notice => notice.id !== dismissedId);
      }
    }
    if (event.type === "snapshot") this.#queueThreadRevision = event.snapshot.thread.threadRevision;
    if (event.type === "application_state_changed") this.#queueThreadRevision = event.state.thread.threadRevision;
    if (event.type === "queue_changed") this.#queueThreadRevision = event.threadRevision;
    this.#checkpoint = undefined;
    return this.#publishEnvelope(event);
  }

  #publishChangedSummary(event: Extract<NormalizedThreadEvent, { type: "turn_summary_changed" }>): ThreadEventEnvelope {
    const { turnId, revision } = event.summary;
    const source = this.#sourceSnapshot!;
    if (Object.hasOwn(source.turnsById, turnId)) {
      const previous = source.summariesByTurnId[turnId];
      assertSummaryRevision(previous, event.summary);
      if (previous?.revision !== revision) {
        const summariesByTurnId = { ...source.summariesByTurnId, [turnId]: turnSummaryDescriptor(event.summary) };
        this.#sourceSnapshot = { ...source, summariesByTurnId };
        this.#snapshot = source === this.#snapshot ? this.#sourceSnapshot : { ...this.#snapshot!, summariesByTurnId };
      }
    }
    this.#checkpoint = undefined;
    return this.#publishEnvelope(event);
  }

  /**
   * Validation happens once, before this point. Every subscriber receives the
   * same immutable envelope, and the full-detail frame encoded here for replay
   * accounting is shared with the publication's full-detail subscribers.
   */
  #publishEnvelope(event: NormalizedThreadEvent): ThreadEventEnvelope {
    this.#recordSummaryCosts(event);
    const envelope: ThreadEventEnvelope = Object.freeze({
      eventId: this.eventIdAt(this.#hub.watermark + 1),
      projectionGeneration: event.generation,
      event,
    });
    let bytes: number;
    if (
      this.subscriberCount === 0 &&
      event.type === "item_upsert" &&
      Object.keys(event).length === 3
    ) {
      const itemBytes = cachedSerializedUtf8Bytes(event.item);
      if (itemBytes !== undefined) {
        const prefix = `id: ${envelope.eventId}\nevent: thread\ndata: {"eventId":${JSON.stringify(envelope.eventId)},"projectionGeneration":${JSON.stringify(envelope.projectionGeneration)},"event":{"type":"item_upsert","generation":${JSON.stringify(event.generation)},"item":`;
        bytes = Buffer.byteLength(prefix, "utf8") + itemBytes + 4; // "}}\n\n"
      } else {
        bytes = threadEventFrame(envelope, "full").bytes;
      }
    } else {
      bytes = threadEventFrame(envelope, "full").bytes;
    }
    return this.#hub.publish(event.type, envelope, { bytes, retain: true }).data;
  }

  #recordSummaryCosts(event: NormalizedThreadEvent): void {
    if (event.type === "snapshot") {
      this.#summaryEntryCosts.clear();
      this.#summaryReserve = this.#summaryWireGrowth = this.#summaryEntries = 0;
      for (const id of event.snapshot.orderedTurnIds) this.#recordSummaryCost(id, event.snapshot.summariesByTurnId[id]);
    } else if (event.type === "history_prepend") {
      for (const id of event.page.orderedTurnIds) this.#recordSummaryCost(id, event.page.summariesByTurnId[id]);
    } else if (event.type === "turn_upsert") {
      this.#recordSummaryCost(event.turn.id, event.summary ?? undefined);
    } else if (event.type === "turn_summary_changed" && this.#summaryEntryCosts.has(event.summary.turnId)) {
      this.#recordSummaryCost(event.summary.turnId, this.#snapshot!.summariesByTurnId[event.summary.turnId]);
    }
  }

  #recordSummaryCost(id: string, descriptor: TurnSummaryDescriptor | undefined): void {
    const old = this.#summaryEntryCosts.get(id);
    if (old === undefined) this.#summaryReserve += turnSummaryReserveBytes([id], this.#summaryEntryCosts.size);
    const bytes = descriptor ? serializedUtf8Bytes({ [id]: descriptor }) - 2 : 0;
    const previousCommas = Math.max(0, this.#summaryEntries - 1);
    this.#summaryEntries += Number(bytes > 0) - Number((old ?? 0) > 0);
    const commas = Math.max(0, this.#summaryEntries - 1);
    this.#summaryWireGrowth += bytes - (old ?? 0) + commas - previousCommas;
    this.#summaryEntryCosts.set(id, bytes);
  }

  /** Does not attach a provider or retain an acknowledgement after removal. */
  dismissNotice(request: DismissRuntimeNoticeRequest): void {
    if (request.generation !== this.#projectionGeneration) return;
    if (!this.#notices.some(notice => notice.id === request.noticeId)) return;
    this.publish({ type: "notice_dismissed", generation: request.generation, noticeId: request.noticeId });
  }

  subscribe(
    listener: (event: ThreadEventEnvelope) => void,
    lastEventId?: string,
  ): ThreadEventSubscription {
    const subscription = this.#subscribe(listener, lastEventId);
    this.#notifySubscriberCountChanged();
    let closed = false;
    return {
      watermark: subscription.watermark,
      replay: subscription.replay,
      close: () => {
        if (closed) return;
        closed = true;
        subscription.close();
        this.#notifySubscriberCountChanged();
      },
    };
  }

  /** Process-local observers do not own or keep a backend runtime alive. */
  subscribeInternal(
    listener: (event: ThreadEventEnvelope) => void,
    lastEventId?: string,
  ): ThreadEventSubscription {
    const subscription = this.#subscribe(listener, lastEventId);
    this.#internalSubscriberCount += 1;
    let closed = false;
    return {
      watermark: subscription.watermark,
      replay: subscription.replay,
      close: () => {
        if (closed) return;
        closed = true;
        this.#internalSubscriberCount = Math.max(
          0,
          this.#internalSubscriberCount - 1,
        );
        subscription.close();
      },
    };
  }

  onSubscriberCountChanged(listener: (count: number) => void): () => void {
    this.#subscriberCountListeners.add(listener);
    return () => this.#subscriberCountListeners.delete(listener);
  }

  #subscribe(
    listener: (event: ThreadEventEnvelope) => void,
    lastEventId?: string,
  ): ThreadEventSubscription {
    const subscription: EventSubscription<ThreadEventEnvelope> =
      this.#hub.subscribe((event) => listener(event.data), lastEventId && this.canReplay(lastEventId) ? lastEventId : undefined);
    return {
      watermark: subscription.watermark,
      replay: subscription.replay.map((event) => event.data),
      close: () => subscription.close(),
    };
  }

  #notifySubscriberCountChanged(): void {
    const count = this.subscriberCount;
    for (const listener of [...this.#subscriberCountListeners]) {
      try {
        listener(count);
      } catch {
        // Runtime retention observers cannot interrupt stream ownership.
      }
    }
  }

  /** Captures only already-published state; never reads or publishes provider state. */
  currentCheckpoint(): ThreadCheckpoint | undefined {
    if (this.#summaryDirty || !this.#snapshot || !this.#projectionGeneration) return undefined;
    if (!this.#checkpoint) {
      const mustValidate =
        this.#checkpointNeedsSchemaValidation ||
        this.#unreferencedItems.size > 0 ||
        this.#capabilityThreadRevision > this.#snapshot.thread.threadRevision;
      if (mustValidate) {
        this.#checkpoint = threadCheckpointSchema.parse({
          eventId: this.eventIdAt(this.watermark),
          projectionGeneration: this.#projectionGeneration,
          snapshot: this.#snapshot,
          notices: this.#notices,
          capabilityThreadRevision: this.#capabilityThreadRevision,
          capabilityRunState: this.#capabilityRunState,
        });
        this.#checkpointNeedsSchemaValidation = false;
      } else {
        // Every constituent (snapshot, notices, revisions, runState, eventId,
        // turn/item counts, references, and byte limits) is enforced on admission.
        this.#checkpoint = {
          eventId: this.eventIdAt(this.watermark),
          projectionGeneration: this.#projectionGeneration,
          snapshot: this.#snapshot,
          notices: [...this.#notices],
          capabilityThreadRevision: this.#capabilityThreadRevision,
          capabilityRunState: this.#capabilityRunState,
        };
      }
    }
    return this.#checkpoint;
  }

  /** Capture and subscribe before retention callbacks can publish newer events. */
  subscribeFromCurrentSnapshot(
    listener: (event: ThreadEventEnvelope) => void,
  ): ThreadCheckpointSubscription {
    const checkpoint = this.currentCheckpoint();
    const subscription = this.subscribe(listener);
    return {
      ...subscription,
      checkpoint,
    };
  }

  canReplay(lastEventId: string | undefined): boolean {
    return !this.#summaryDirty && (!this.#replayFloor || (this.sequenceOf(lastEventId ?? "") ?? -1) >= this.#replayFloor) &&
      this.#hub.canReplay(lastEventId);
  }

  replayBytesAfter(lastEventId: string | undefined): number | undefined {
    return this.canReplay(lastEventId) ? this.#hub.replayBytesAfter(lastEventId) : undefined;
  }

  replayCostExceeds(
    lastEventId: string,
    budget: number,
    cost: (event: ThreadEventEnvelope) => number,
  ): boolean | undefined {
    return this.canReplay(lastEventId) ? this.#hub.replayCostExceeds(lastEventId, budget, (event) => cost(event.data)) : undefined;
  }
}

function assertSummaryRevision(previous: TurnSummaryDescriptor | undefined, next: TurnSummaryDescriptor | undefined): void {
  if (previous && (!next || next.revision < previous.revision || (next.revision === previous.revision &&
    (previous.origin !== next.origin || previous.available !== next.available)))) {
    throw new Error("thread_projection_summary_revision_conflict");
  }
}

/** Count only changed metadata or map entries; never serialize retained text. */
function samePageIds(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left === right) return true;
  return left.size === right.size && [...left].every(id => right.has(id));
}

function nextItemCount(snapshot: NormalizedThreadSnapshot, event: Exclude<NormalizedThreadEvent, { type: "snapshot" }>, count: number): number {
  if (event.type === "item_upsert") return count + (Object.hasOwn(snapshot.itemsById, event.item.id) ? 0 : 1);
  if (event.type === "history_prepend") return count + Object.keys(event.page.itemsById).length;
  return count;
}

function nextApplicationPublicationItems(pages: ReadonlyMap<string, ApplicationPublicationItem>, event: Exclude<NormalizedThreadEvent, { type: "snapshot" }>): ReadonlyMap<string, ApplicationPublicationItem> {
  if (event.type === "item_upsert" && (isApplicationPublicationItem(event.item) || pages.has(event.item.id))) {
    const next = new Map(pages);
    if (isApplicationPublicationItem(event.item)) next.set(event.item.id, event.item);
    else next.delete(event.item.id);
    return next;
  }
  if (event.type === "history_prepend") {
    const added = Object.values(event.page.itemsById).filter((item): item is ApplicationPublicationItem => isApplicationPublicationItem(item));
    return added.length ? new Map([...pages, ...added.map(item => [item.id, item] as const)]) : pages;
  }
  return pages;
}

function visibleTurnEvent(event: ItemTurnEvent, pages: ReadonlyMap<string, ApplicationPublicationItem>, visible: ReadonlySet<string>): ItemTurnEvent {
  if (event.type !== "turn_upsert") return event;
  const orderedItemIds = event.turn.orderedItemIds.filter(id => !pages.has(id) || visible.has(id));
  const removed = event.turn.orderedItemIds.length - orderedItemIds.length;
  return removed === 0 ? event : { ...event, turn: { ...event.turn, orderedItemIds, revision: event.turn.revision - removed } };
}

function snapshotFieldByteDelta(
  previous: NormalizedThreadSnapshot,
  next: NormalizedThreadSnapshot,
  event: Exclude<NormalizedThreadEvent, { type: "snapshot" }>,
  previousItemCount: number,
  nextItemCount: number,
): number {
  let delta = event.type === "history_prepend" ? turnSummaryReserveBytes(event.page.orderedTurnIds, previous.orderedTurnIds.length) :
    event.type === "turn_upsert" && !Object.hasOwn(previous.turnsById, event.turn.id) ? turnSummaryReserveBytes([event.turn.id], previous.orderedTurnIds.length) : 0;
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]) as Set<keyof NormalizedThreadSnapshot>;
  for (const key of keys) {
    if (key === "summariesByTurnId" || previous[key] === next[key]) continue;
    if (key === "itemsById" || key === "turnsById" || key === "forksByTurnId") {
      const changedId = event.type === "item_upsert" && key === "itemsById" ? event.item.id :
        event.type === "turn_upsert" && (key === "turnsById" || key === "forksByTurnId") ? event.turn.id : undefined;
      const previousCount = key === "itemsById" ? previousItemCount : previous.orderedTurnIds.length;
      const nextCount = key === "itemsById" ? nextItemCount : next.orderedTurnIds.length;
      delta += recordMapByteDelta(previous[key], next[key], changedId, previousCount, nextCount);
      continue;
    }
    if (previous[key] !== undefined) delta -= serializedUtf8Bytes({ [key]: previous[key] }) - 1;
    if (next[key] !== undefined) delta += serializedUtf8Bytes({ [key]: next[key] }) - 1;
  }
  return delta;
}

function recordMapByteDelta(previous: Readonly<Record<string, unknown>>, next: Readonly<Record<string, unknown>>, changedId: string | undefined, previousCount: number, nextCount: number): number {
  if (changedId !== undefined) {
    if (previous[changedId] !== undefined && next[changedId] !== undefined) return serializedUtf8Bytes(next[changedId]) - serializedUtf8Bytes(previous[changedId]);
    return Math.max(0, nextCount - 1) - Math.max(0, previousCount - 1) +
      (next[changedId] === undefined ? 0 : serializedUtf8Bytes({ [changedId]: next[changedId] }) - 2) -
      (previous[changedId] === undefined ? 0 : serializedUtf8Bytes({ [changedId]: previous[changedId] }) - 2);
  }
  const previousKeys = Object.keys(previous);
  const nextKeys = Object.keys(next);
  let delta = Math.max(0, nextKeys.length - 1) - Math.max(0, previousKeys.length - 1);
  for (const key of previousKeys) if (previous[key] !== next[key]) delta -= serializedUtf8Bytes({ [key]: previous[key] }) - 2;
  for (const key of nextKeys) if (previous[key] !== next[key]) delta += serializedUtf8Bytes({ [key]: next[key] }) - 2;
  return delta;
}

function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Entity revisions are monotonic within one projection generation (the
 * projector bumps a revision on every change and emits nothing for identical
 * content). A regression — or different content at the same revision — is
 * therefore only possible when two publication streams interleave into one
 * hub, which would poison the retained replay suffix for every future
 * attach. Fail closed so the publisher's recovery path replaces the
 * projection instead of retaining a corrupted history.
 * Independently changing runtime fields must be excluded by a caller-supplied
 * equality function; they are not governed by a saved policy revision.
 */
function assertRevisionMonotonic<T extends { readonly revision: number }>(
  prior: T | undefined,
  next: T,
  regressedCode: string,
  conflictCode: string,
  equal: (left: T, right: T) => boolean = sameValue,
): void {
  if (!prior) return;
  if (next.revision < prior.revision) throw new Error(regressedCode);
  if (next.revision === prior.revision && !equal(prior, next)) {
    throw new Error(conflictCode);
  }
}

function assertThreadSummaryMonotonic(
  prior: NormalizedThreadSnapshot["thread"],
  next: NormalizedThreadSnapshot["thread"],
): void {
  if (
    next.inventoryRevision < prior.inventoryRevision ||
    next.threadRevision < prior.threadRevision
  ) {
    throw new Error("thread_projection_thread_revision_regressed");
  }
}

function assertProviderFeatureProjectionMonotonic(
  prior: Pick<NormalizedThreadSnapshot, "capabilities" | "providerFeatures">,
  next: Pick<NormalizedThreadSnapshot, "capabilities" | "providerFeatures">,
): void {
  for (const capability of next.capabilities.providerFeatures) {
    const priorCapability = prior.capabilities.providerFeatures.find(
      ({ ref }) =>
        ref.featureId === capability.ref.featureId &&
        ref.schemaVersion === capability.ref.schemaVersion,
    );
    if (!priorCapability) continue;
    if (capability.revision < priorCapability.revision) {
      throw new Error("thread_projection_provider_feature_revision_regressed");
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
      throw new Error("thread_projection_provider_feature_revision_conflict");
    }
  }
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

function applyIncremental(
  snapshot: NormalizedThreadSnapshot | undefined,
  event: Exclude<NormalizedThreadEvent, { readonly type: "snapshot" }>,
): NormalizedThreadSnapshot {
  if (!snapshot) throw new Error("thread_projection_snapshot_required");
  let next: NormalizedThreadSnapshot;
  switch (event.type) {
    case "history_prepend": {
      if (
        event.page.orderedTurnIds.some((turnId) =>
          Object.hasOwn(snapshot.turnsById, turnId),
        ) ||
        Object.keys(event.page.itemsById).some((itemId) =>
          Object.hasOwn(snapshot.itemsById, itemId),
        )
      ) {
        throw new Error("thread_projection_history_overlap");
      }
      const forksByTurnId = {
        ...forkCapabilities(event.page.turnsById, event.page.itemsById, snapshot.forkSource),
        ...snapshot.forksByTurnId,
      };
      next = {
        ...snapshot,
        orderedTurnIds: [
          ...event.page.orderedTurnIds,
          ...snapshot.orderedTurnIds,
        ],
        turnsById: { ...event.page.turnsById, ...snapshot.turnsById },
        summariesByTurnId: { ...snapshot.summariesByTurnId, ...event.page.summariesByTurnId },
        forksByTurnId,
        itemsById: { ...event.page.itemsById, ...snapshot.itemsById },
        history: event.page.previousCursor
          ? { hasOlder: true, olderCursor: event.page.previousCursor }
          : { hasOlder: false },
      };
      if (
        next.orderedTurnIds.length > MAXIMUM_NORMALIZED_TIMELINE_TURNS
      ) {
        throw threadPayloadTooLarge();
      }
      break;
    }
    case "turn_upsert":
      for (const id of event.turn.orderedItemIds) {
        if (snapshot.itemsById[id]?.turnId !== event.turn.id) throw new Error("thread_projection_turn_item_reference_invalid");
      }
      if (event.fork.expectedTurnRevision !== conversationTurnSourceRevision(event.turn, snapshot.itemsById)) {
        throw new Error("thread_projection_turn_fork_revision_invalid");
      }
      assertRevisionMonotonic(
        snapshot.turnsById[event.turn.id],
        event.turn,
        "thread_projection_turn_revision_regressed",
        "thread_projection_turn_revision_conflict",
      );
      next = {
        ...snapshot,
        orderedTurnIds: Object.hasOwn(snapshot.turnsById, event.turn.id)
          ? snapshot.orderedTurnIds
          : [...snapshot.orderedTurnIds, event.turn.id],
        turnsById: { ...snapshot.turnsById, [event.turn.id]: event.turn },
        ...(event.summary && event.summary.revision !== snapshot.summariesByTurnId[event.turn.id]?.revision
          ? { summariesByTurnId: { ...snapshot.summariesByTurnId, [event.turn.id]: event.summary } } : {}),
        forksByTurnId: {
          ...snapshot.forksByTurnId,
          [event.turn.id]: clampTurnFork(event.fork, snapshot.forkSource),
        },
      };
      if (next.orderedTurnIds.length > MAXIMUM_NORMALIZED_TIMELINE_TURNS) {
        throw threadPayloadTooLarge();
      }
      break;
    case "fork_source_state_changed":
      next = {
        ...snapshot,
        forkSource: event.forkSource,
        forksByTurnId: forkCapabilities(snapshot.turnsById, snapshot.itemsById, event.forkSource),
      };
      break;
    case "item_upsert":
      assertRevisionMonotonic(
        snapshot.itemsById[event.item.id],
        event.item,
        "thread_projection_item_revision_regressed",
        "thread_projection_item_revision_conflict",
      );
      next = {
        ...snapshot,
        itemsById: { ...snapshot.itemsById, [event.item.id]: event.item },
      };
      break;
    case "run_state":
      next = {
        ...snapshot,
        thread: { ...snapshot.thread, runState: event.state },
        capabilities: { ...snapshot.capabilities, runState: event.state },
        runState: event.state,
        ...(event.activeTurnId
          ? { activeTurnId: event.activeTurnId }
          : { activeTurnId: undefined }),
      };
      break;
    case "queue_changed":
      next = {
        ...snapshot,
        thread: {
          ...snapshot.thread,
          threadRevision: event.threadRevision,
          queuePause: event.queuePause,
          queuedInputCount: queuedMessageCount(event.items),
        },
        queue: event.items,
      };
      break;
    case "capabilities_changed":
      assertProviderFeatureProjectionMonotonic(snapshot, event);
      next = {
        ...snapshot,
        thread: {
          ...snapshot.thread,
          threadRevision: Math.max(
            snapshot.thread.threadRevision,
            event.threadRevision,
          ),
        },
        capabilities: { ...event.capabilities, runState: snapshot.runState },
        providerFeatures: event.providerFeatures,
      };
      break;
    case "interaction_opened": {
      const existingIndex = snapshot.interactions.findIndex(
        ({ id }) => id === event.interaction.id,
      );
      const interactions = [...snapshot.interactions];
      if (existingIndex === -1) interactions.push(event.interaction);
      else interactions[existingIndex] = event.interaction;
      next = {
        ...snapshot,
        interactions,
      };
      break;
    }
    case "interaction_resolved":
      next = {
        ...snapshot,
        interactions: snapshot.interactions.filter(
          ({ id }) => id !== event.interactionId,
        ),
      };
      break;
    case "usage_revision_changed":
      next = snapshot;
      break;
    case "usage_changed":
      next = { ...snapshot, usage: event.usage };
      break;
    case "background_activity_changed":
      next = { ...snapshot, backgroundActivity: event.activity };
      break;
    case "thread_changed":
      next = { ...snapshot, thread: event.thread };
      break;
    case "draft_changed":
      next = { ...snapshot, draft: event.draft };
      break;
    case "stashes_changed":
      next = { ...snapshot, stashes: event.stashes };
      break;
    case "settings_changed":
      next = { ...snapshot, settings: event.settings };
      break;
    case "attention_changed":
      next = { ...snapshot, attention: event.attention };
      break;
    case "application_state_changed":
      assertThreadSummaryMonotonic(snapshot.thread, event.state.thread);
      assertRevisionMonotonic(
        snapshot.draft,
        event.state.draft,
        "thread_projection_draft_revision_regressed",
        "thread_projection_draft_revision_conflict",
      );
      assertRevisionMonotonic(
        snapshot.settings,
        event.state.settings,
        "thread_projection_settings_revision_regressed",
        "thread_projection_settings_revision_conflict",
      );
      assertRevisionMonotonic(
        snapshot.agentTools,
        event.state.agentTools,
        "thread_projection_agent_tool_revision_regressed",
        "thread_projection_agent_tool_revision_conflict",
        sameAgentToolPolicyRevision,
      );
      assertProviderFeatureProjectionMonotonic(snapshot, event.state);
      next = {
        ...snapshot,
        ...event.state,
        ...(event.state.recovery
          ? { recovery: event.state.recovery }
          : { recovery: undefined }),
        forksByTurnId: forkCapabilities(
          snapshot.turnsById,
          snapshot.itemsById,
          event.state.forkSource,
        ),
      };
      break;
    case "turn_summary_changed":
    case "questions_changed":
    case "notice":
    case "notice_dismissed":
      return snapshot;
  }
  return next;
}

function forkCapabilities(
  turnsById: NormalizedThreadSnapshot["turnsById"],
  itemsById: NormalizedThreadSnapshot["itemsById"],
  forkSource: ThreadForkSourceCapability,
): NormalizedThreadSnapshot["forksByTurnId"] {
  return Object.fromEntries(
    Object.values(turnsById).map((turn) => {
      const turnEligible =
        turn.status === "completed" && turn.endedBy === "agent_settled";
      const available =
        turnEligible && forkSource.selectedCompletedTurn.available;
      return [
        turn.id,
        {
          sourceTurnId: turn.id,
          expectedTurnRevision: conversationTurnSourceRevision(turn, itemsById),
          available,
          ...(available
            ? {}
            : {
                unavailableReason: turnEligible
                  ? forkSource.selectedCompletedTurn.unavailableReason!
                  : {
                      text: "Only a successfully completed turn can be forked.",
                    },
              }),
        },
      ];
    }),
  );
}

function clampTurnFork(
  fork: NormalizedThreadSnapshot["forksByTurnId"][string],
  forkSource: ThreadForkSourceCapability,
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
