import { settleOperation, settlementCapabilityRevision } from "../../src/server/conversations/thread-settlement-capability.js";
import { normalizedThreadSnapshot as snapshot } from "../support/normalized-thread-snapshot.js";
import { turnSummaryReserveBytes } from "../../src/server/conversations/turn-summary-budget.js";
import { describe, expect, it, vi } from "vitest";
import type {
  NormalizedThreadEvent,
  NormalizedThreadSnapshot,
  ThreadEventEnvelope,
} from "../../src/shared/protocol/conversation.js";
import { MAXIMUM_NORMALIZED_TIMELINE_TURNS, normalizedThreadSnapshotSchema, pageItemSchema, threadCheckpointSchema, threadEventEnvelopeSchema, type PageItem } from "../../src/shared/protocol/conversation.js";
import { ConversationProjector } from "../../src/server/conversations/conversation-projector.js";
import { ScopedThreadEventHubRegistry } from "../../src/server/events/thread-runtime-coordinator.js";
import { ThreadEventHub, THREAD_SSE_SMALL_REPLAY_BYTES } from "../../src/server/events/thread-event-hub.js";
import { threadEventFrame } from "../../src/server/events/thread-event-frames.js";
import type { ScopedTurnSummaryProjection } from "../../src/server/domain/turn-summary-service.js";
import type { TurnSummaryDescriptor } from "../../src/shared/protocol/turn-summaries.js";
import { showAutomaticModelRetryNotice } from "../../src/server/events/automatic-model-retry-notice.js";
import { fitApplicationItemsToSnapshot } from "../../src/server/conversations/application-publication-projection.js";
import * as pageProjection from "../../src/server/conversations/application-publication-projection.js";
import { MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES, serializedUtf8Bytes } from "../../src/shared/protocol/payload.js";
import * as payload from "../../src/shared/protocol/payload.js";
import { NormalizedThreadStore } from "../../src/client/stores/NormalizedThreadStore.js";
import {
  projectThreadEventEnvelopeActivity,
  projectThreadSnapshotActivity,
} from "../../src/server/conversations/thread-activity-projection.js";

function previewItem(): PageItem {
  return { id: "page-preview", turnId: "preview-turn", kind: "page", status: "completed", revision: 0, page: {
    pageId: "22222222-2222-4222-8222-222222222222", threadId: "thread-1", revision: 1, title: "Preview", viewport: {},
    createdAt: "2026-10-11T00:00:00.000Z", sha256: "a".repeat(64), byteSize: 123,
  } };
}

function snapshotAtPageBoundary(): { native: NormalizedThreadSnapshot; source: NormalizedThreadSnapshot } {
  const native = snapshot();
  native.stashes = Array.from({ length: 120 }, (_, index) => ({ id: `padding-${index}`, text: "s".repeat(200_000),
    contextExcerpts: [], attachments: [], taskReferences: [], createdAt: "2026-10-11T00:00:00.000Z" }));
  const item = { id: "native-answer", turnId: "preview-turn", kind: "assistant_message" as const,
    status: "completed" as const, revision: 0, markdown: { text: "" } };
  native.orderedTurnIds = ["preview-turn"];
  native.turnsById = { "preview-turn": { id: "preview-turn", status: "completed", endedBy: "agent_settled", revision: 0,
    orderedItemIds: [item.id] } };
  native.itemsById = { [item.id]: item };
  native.forksByTurnId = { "preview-turn": { sourceTurnId: "preview-turn", expectedTurnRevision: 0, available: false,
    unavailableReason: { text: "Unavailable" } } };
  item.markdown.text = "x".repeat(MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES - 100 - serializedUtf8Bytes(native) - turnSummaryReserveBytes(native.orderedTurnIds));
  const page = previewItem();
  return { native, source: { ...native, itemsById: { ...native.itemsById, [page.id]: page }, turnsById: {
    "preview-turn": { ...native.turnsById["preview-turn"]!, revision: 1, orderedItemIds: [item.id, page.id] },
  } } };
}

it("fits shown images at snapshot limits and reveals their retained descriptor on capacity recovery", () => {
  const { native, source } = snapshotAtPageBoundary();
  const page = previewItem();
  const shown = { id: "shown-image", turnId: page.turnId, kind: "image" as const, revision: 0, status: "completed" as const,
    origin: { kind: "shown" as const }, image: { representation: "artifact" as const,
      artifactId: "33333333-3333-4333-8333-333333333333", mimeType: "image/png" as const, byteSize: 25, sha256: "b".repeat(64) } };
  delete source.itemsById[page.id]; source.itemsById[shown.id] = shown;
  source.turnsById[page.turnId] = { ...source.turnsById[page.turnId]!, orderedItemIds: ["native-answer", shown.id] };
  const fitted = fitApplicationItemsToSnapshot(source).snapshot;
  expect(fitted.itemsById).toEqual(native.itemsById);
  const hub = new ThreadEventHub();
  hub.publish({ type: "snapshot", generation: "shown", snapshot: fitted }, source);
  const recovered = hub.publish({ type: "stashes_changed", generation: "shown", stashes: [] });
  expect(recovered.event.type).toBe("snapshot");
  expect(hub.snapshot!.itemsById[shown.id]).toEqual(shown);
  expect(hub.snapshot!.turnsById[page.turnId]!.orderedItemIds).toEqual(["native-answer", shown.id]);
});

function replacement(
  generation: string,
): Extract<NormalizedThreadEvent, { readonly type: "snapshot" }> {
  return {
    type: "snapshot",
    generation,
    snapshot: snapshot(),
  };
}

function applicationState(
  value: NormalizedThreadSnapshot,
): Extract<
  NormalizedThreadEvent,
  { readonly type: "application_state_changed" }
>["state"] {
  const {
    backendSessionId: _backendSessionId,
    orderedTurnIds: _orderedTurnIds,
    turnsById: _turnsById,
    itemsById: _itemsById,
    summariesByTurnId: _summariesByTurnId,
    forksByTurnId: _forksByTurnId,
    history: _history,
    runState: _runState,
    activeTurnId: _activeTurnId,
    usage: _usage,
    ...state
  } = value;
  return state;
}

describe("ThreadEventHub", () => {
  function addCompletedTurns(source: NormalizedThreadSnapshot, ids: string[]): void {
    for (const id of ids) {
      source.orderedTurnIds.push(id);
      source.turnsById[id] = { id, status: "completed", endedBy: "agent_settled", revision: 0, orderedItemIds: [] };
      source.forksByTurnId[id] = { sourceTurnId: id, expectedTurnRevision: 0,
        available: false, unavailableReason: { text: "Unavailable" } };
    }
  }

  it("fits escaped turn keys at the exact snapshot limit through publication and clearing in both activity modes", () => {
    const { source } = snapshotAtPageBoundary();
    const page = previewItem();
    const turn = source.turnsById[page.turnId]!;
    const reasoning = { id: "reasoning", turnId: turn.id, kind: "reasoning" as const, status: "completed" as const,
      revision: 0, markdown: { text: "private detail".repeat(100) } };
    source.itemsById[reasoning.id] = reasoning;
    turn.orderedItemIds.push(reasoning.id);
    source.history = { hasOlder: true, olderCursor: "earlier-turns" };
    addCompletedTurns(source, ['turn"\\雪', "turn\n🐦", "turn\tend"]);
    const largest = { revision: Number.MAX_SAFE_INTEGER, available: false, origin: "automatic" } as const;
    const largestMap = Object.fromEntries(source.orderedTurnIds.map(id => [id, largest]));
    // Derive the boundary from the actual JSON, independently of the admission reserve.
    const excess = serializedUtf8Bytes({ ...source, summariesByTurnId: largestMap }) - MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES;
    const answer = source.itemsById["native-answer"];
    if (answer?.kind !== "assistant_message" || excess <= 0) throw new Error("unexpected boundary fixture");
    answer.markdown.text = answer.markdown.text.slice(0, -excess);
    const admittedItems = Object.keys(source.itemsById).sort();
    const overflowPage = { ...page, id: "overflow-page" };
    source.itemsById[overflowPage.id] = overflowPage;
    turn.orderedItemIds.push(overflowPage.id);
    turn.revision++;

    const hub = new ThreadEventHub();
    const initial = hub.publish({ type: "snapshot", generation: "capacity", snapshot: source });
    const initialBytes = {
      full: serializedUtf8Bytes(hub.snapshot),
      summary: serializedUtf8Bytes(projectThreadSnapshotActivity(hub.snapshot!, "summary")),
    };
    expect(initialBytes.full + serializedUtf8Bytes(largestMap) - 2).toBe(MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES);
    expect(initialBytes.summary).toBeLessThan(initialBytes.full);
    const events: ThreadEventEnvelope[] = [];
    const subscription = hub.subscribe(event => events.push(event), initial.eventId);
    const fitting = vi.spyOn(pageProjection, "fitApplicationItemsToSnapshot");
    try {
      const published = { revision: Number.MAX_SAFE_INTEGER - 1, available: true, origin: "manual" } as const;
      for (const descriptor of [published, largest]) {
        for (const turnId of source.orderedTurnIds) {
          hub.publishSummaryChange(descriptor.available
            ? { ...descriptor, turnId, text: "live text only" }
            : { ...descriptor, turnId });
        }
        const expected = Object.fromEntries(source.orderedTurnIds.map(id => [id, descriptor]));
        const checkpoint = hub.currentCheckpoint()!;
        expect(checkpoint.eventId).toBe(events.at(-1)!.eventId);
        for (const mode of ["full", "summary"] as const) {
          const view = projectThreadSnapshotActivity(checkpoint.snapshot, mode);
          expect(view.orderedTurnIds).toEqual(source.orderedTurnIds);
          expect(view.history).toEqual(source.history);
          expect(Object.keys(view.itemsById).sort()).toEqual(admittedItems);
          expect(view.summariesByTurnId).toEqual(expected);
          expect(serializedUtf8Bytes(view)).toBe(initialBytes[mode] + serializedUtf8Bytes(expected) - 2);
          expect(hub.replayBytesAfter(initial.eventId)).toBe(events.reduce((bytes, event) => bytes + threadEventFrame(event, mode).bytes, 0));
        }
      }
      expect(events.map(value => value.event.type)).toEqual(Array(source.orderedTurnIds.length * 2).fill("turn_summary_changed"));
      expect(fitting).not.toHaveBeenCalled();
    } finally { fitting.mockRestore(); subscription.close(); }
  });

  it("evicts replay against the actual sparse snapshot bytes, including only populated descriptor keys", () => {
    const source = snapshot();
    addCompletedTurns(source, Array.from({ length: 40 }, (_, n) => `turn"\\雪${n}`));
    const hub = new ThreadEventHub();
    hub.publish({ type: "snapshot", generation: "actual-size", snapshot: source });
    for (const turnId of source.orderedTurnIds.slice(0, 10)) {
      hub.publishSummaryChange({ turnId, available: true, origin: "manual", revision: 1, text: "a" });
    }
    const anchor = hub.eventIdAt(hub.watermark);
    const snapshotBytes = Buffer.byteLength(JSON.stringify(hub.currentCheckpoint()!.snapshot));
    const budget = THREAD_SSE_SMALL_REPLAY_BYTES + 2 * (snapshotBytes + serializedUtf8Bytes([]));
    let spent = 0;
    function append(bodyLength: number): void {
      const envelope = hub.publish({ type: "turn_summary_changed", generation: "actual-size",
        summary: { turnId: "outside", available: true, revision: hub.watermark + 1, origin: "manual", text: "x".repeat(bodyLength) } });
      spent += threadEventFrame(envelope, "full").bytes;
    }
    while (budget - spent > 15_000) append(7_000);
    const next = hub.watermark + 1;
    const empty = { eventId: hub.eventIdAt(next), projectionGeneration: "actual-size", event: {
      type: "turn_summary_changed", generation: "actual-size",
      summary: { turnId: "outside", available: true, revision: next, origin: "manual", text: "" },
    } } as const;
    append(budget - spent - threadEventFrame(empty, "full").bytes);
    expect(hub.replayBytesAfter(anchor)).toBe(budget);
    append(1);
    expect(hub.canReplay(anchor)).toBe(false);
  });

  it("projects admissions and clears a changed completed reply before exposing its items", () => {
    let descriptor: TurnSummaryDescriptor = { revision: 1, available: true, origin: "automatic" };
    const read = vi.fn<ScopedTurnSummaryProjection>((projection, ids) => {
      expect(ids).toEqual(["turn"]);
      const reply = projection.itemsById.reply;
      if (descriptor.available && reply?.kind === "assistant_message" && reply.markdown.text === "edited") {
        descriptor = { revision: 2, available: false, origin: "automatic" };
        return { summariesByTurnId: { turn: descriptor }, clears: [{ ...descriptor, turnId: "turn" }] };
      }
      return { summariesByTurnId: { turn: descriptor }, clears: [] };
    });
    const hub = new ThreadEventHub({}, read);
    const generation = "generation";
    hub.publish({ type: "snapshot", generation, snapshot: snapshot() });
    hub.publishSummaryChange({ ...descriptor, turnId: "turn", text: "original summary" });
    expect(hub.currentCheckpoint()?.snapshot.summariesByTurnId).toEqual({});
    const fork = { sourceTurnId: "turn", expectedTurnRevision: 0, available: false as const, unavailableReason: { text: "Unavailable" } };
    const turn = { id: "turn", revision: 0, status: "in_progress" as const, orderedItemIds: [] };
    const admission = hub.publish({ type: "turn_upsert", generation, turn, fork });
    expect(admission.event).toMatchObject({ type: "turn_upsert", summary: descriptor });
    expect(hub.currentCheckpoint()?.snapshot.summariesByTurnId).toEqual({ turn: descriptor });
    const item = { kind: "assistant_message" as const, turnId: "turn", id: "reply", revision: 0, status: "streaming" as const, markdown: { text: "streaming" } };
    read.mockClear();
    hub.publishBatch([{ type: "item_upsert", generation, item }, { type: "turn_upsert", generation,
      turn: { ...turn, orderedItemIds: ["reply"], revision: 1 }, fork: { ...fork, expectedTurnRevision: 1 } }]);
    expect(read).not.toHaveBeenCalled();
    const observed: string[] = [];
    const sub = hub.subscribe(envelope => { observed.push(envelope.event.type); });
    hub.publishBatch([{ type: "item_upsert", generation, item: { ...item, revision: 2, status: "completed", markdown: { text: "edited" } } },
      { type: "turn_upsert", generation, turn: { ...turn, revision: 2, status: "completed", endedBy: "agent_settled", orderedItemIds: ["reply"] },
        fork: { ...fork, expectedTurnRevision: 2 } }]);
    expect(read).toHaveBeenCalledOnce();
    expect(observed).toEqual(["turn_summary_changed", "item_upsert", "turn_upsert"]);
    expect(hub.currentCheckpoint()?.snapshot.summariesByTurnId.turn).toEqual({ revision: 2, available: false, origin: "automatic" });
    const cursor = hub.currentCheckpoint()!.eventId;
    hub.publishSummaryChange({ turnId: "turn", revision: 3, available: true, origin: "manual", text: "new body" });
    expect(hub.subscribe(vi.fn(), cursor).replay[0]?.event).toMatchObject({ summary: { text: "new body", revision: 3 } });
    expect(hub.currentCheckpoint()!.snapshot.summariesByTurnId).toEqual({ turn: { revision: 3, available: true, origin: "manual" } });
    sub.close();
  });

  it("fences a failed post-commit fold before another attachment can inspect or replay the broken generation", async () => {
    const hub = new ThreadEventHub();
    const initial = hub.publish(replacement("generation"));
    const cursor = initial.eventId;
    let checkpointOnInvalidation: unknown = "never called";
    hub.onSummaryInvalidated(() => { checkpointOnInvalidation = hub.currentCheckpoint(); });
    expect(() => hub.publishSummaryChange({ turnId: "turn", revision: 0, available: false, origin: null })).toThrow();
    expect(checkpointOnInvalidation).toBeUndefined();
    expect(hub.canReplay(cursor)).toBe(false);
    expect(hub.subscribe(vi.fn(), cursor).replay).toEqual([]);
    expect(hub.currentCheckpoint()).toBeUndefined();
    expect(hub.snapshot).toBeUndefined();
    const capture = vi.fn(async () => hub.publish(replacement("generation")));
    await Promise.all([hub.recoverSummaryProjection(capture), hub.recoverSummaryProjection(capture)]);
    expect(capture).toHaveBeenCalledOnce();
    expect(hub.currentCheckpoint()?.eventId).toBe(hub.eventIdAt(2));
    expect(hub.canReplay(cursor)).toBe(false);
    expect(hub.canReplay(hub.eventIdAt(2))).toBe(true);
  });
  it("publishes runtime tool eligibility changes at one saved policy revision through server and client", () => {
    const initial = snapshot();
    const hub = new ThreadEventHub();
    const store = new NormalizedThreadStore();
    store.apply(hub.publish({ type: "snapshot", generation: "tool-runtime", snapshot: initial }));
    const unavailable = { availability: "unavailable" as const, reason: { text: "Execution host disconnected." } };
    for (const runtimeAvailability of [unavailable, initial.agentTools.runtimeAvailability]) {
      const agentTools = { ...initial.agentTools, runtimeAvailability,
        presentation: { mode: initial.agentTools.presentation.mode, surface: initial.agentTools.presentation.surface } };
      const event = hub.publish({ type: "application_state_changed", generation: "tool-runtime",
        state: { ...applicationState(hub.snapshot!), agentTools } });
      expect(store.apply(event)).toEqual({ kind: "applied" });
      expect(hub.snapshot?.agentTools.runtimeAvailability).toEqual(runtimeAvailability);
      expect(store.state.snapshot?.agentTools).toEqual(agentTools);
      expect(hub.snapshot?.agentTools.revision).toBe(initial.agentTools.revision);
    }
  });

  it("retains notices and pending capability authority across a page-fit reset, then accepts a fresh same-generation capability identity", () => {
    const { source } = snapshotAtPageBoundary();
    source.thread.runState = source.runState = source.capabilities.runState = "running";
    const answer = source.itemsById["native-answer"];
    if (answer?.kind !== "assistant_message") throw new Error("fixture");
    answer.markdown.text = answer.markdown.text.slice(0, MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES + 4 - serializedUtf8Bytes(source) - turnSummaryReserveBytes(source.orderedTurnIds));
    const hub = new ThreadEventHub();
    const store = new NormalizedThreadStore();
    store.apply(hub.publish({ type: "snapshot", generation: "authority", snapshot: source }));
    const providerNotice = { id: "warning", tone: "warning" as const, message: { text: "Tool needs attention" }, createdAt: "2026-10-11T00:00:00.000Z" };
    store.apply(hub.publish({ type: "notice", generation: "authority", notice: providerNotice }));
    const notice = hub.currentCheckpoint()!.notices[0]!;
    expect(hub.snapshot?.itemsById[previewItem().id]).toBeUndefined();
    const reset = hub.publish({ type: "run_state", generation: "authority", state: "idle" });
    expect(reset.event.type).toBe("snapshot");
    expect(store.apply(reset)).toEqual({ kind: "applied" });
    expect(hub.snapshot?.itemsById[previewItem().id]).toBeDefined();
    expect(hub.currentCheckpoint()).toMatchObject({ capabilityRunState: "running", notices: [notice] });
    expect(store.awaitingRunStateCapabilities).toBe(true);
    expect(store.state.authoritative).toBe(false);
    expect(store.state.notices).toEqual([notice]);
    const fresh = hub.publish({ type: "snapshot", generation: "authority", snapshot: {
      ...hub.snapshot!, thread: { ...hub.snapshot!.thread, threadRevision: 1 },
      capabilities: { ...hub.snapshot!.capabilities, revision: "fresh-idle" },
    } });
    expect(store.apply(fresh)).toEqual({ kind: "applied" });
    expect(hub.currentCheckpoint()).toMatchObject({ capabilityRunState: "idle", capabilityThreadRevision: 1, notices: [notice] });
    expect(store.awaitingRunStateCapabilities).toBe(false);
    expect(store.state.authoritative).toBe(true);
    expect(store.capabilityThreadRevision).toBe(1);
    expect(store.state.notices).toEqual([notice]);
    store.apply(hub.publish({ type: "snapshot", generation: "next-generation", snapshot: hub.snapshot! }));
    expect(hub.currentCheckpoint()?.notices).toEqual([]);
    expect(store.state.notices).toEqual([]);
  });

  it.each(["capabilities_changed", "application_state_changed"] as const)("advances capability authority when %s itself triggers page admission", type => {
    const { source } = snapshotAtPageBoundary();
    source.capabilities.revision = "prior-capability-" + "x".repeat(100);
    const answer = source.itemsById["native-answer"];
    if (answer?.kind !== "assistant_message") throw new Error("fixture");
    answer.markdown.text = answer.markdown.text.slice(0, MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES + 4 - serializedUtf8Bytes(source) - turnSummaryReserveBytes(source.orderedTurnIds));
    const hub = new ThreadEventHub();
    const store = new NormalizedThreadStore();
    store.apply(hub.publish({ type: "snapshot", generation: "authority", snapshot: source }));
    const capabilities = { ...source.capabilities, revision: "new" };
    const event: NormalizedThreadEvent = type === "capabilities_changed"
      ? { type, generation: "authority", capabilities, threadRevision: 1, providerFeatures: source.providerFeatures }
      : { type, generation: "authority", state: { ...applicationState(source), capabilities,
          thread: { ...source.thread, threadRevision: 1 } } };
    const reset = hub.publish(event);
    expect(reset.event.type).toBe("snapshot");
    expect(store.apply(reset)).toEqual({ kind: "applied" });
    expect(hub.snapshot?.itemsById[previewItem().id]).toBeDefined();
    expect(hub.currentCheckpoint()?.capabilityThreadRevision).toBe(1);
    expect(store.capabilityThreadRevision).toBe(1);
    expect(store.state.authoritative).toBe(true);
  });

  it("fits a new native item and its paired turn atomically when they consume page capacity", () => {
    const { source } = snapshotAtPageBoundary();
    const answer = source.itemsById["native-answer"];
    if (answer?.kind !== "assistant_message") throw new Error("fixture");
    answer.markdown.text = answer.markdown.text.slice(0, -500);
    const hub = new ThreadEventHub();
    const store = new NormalizedThreadStore();
    expect(store.apply(hub.publish({ type: "snapshot", generation: "atomic", snapshot: source }))).toEqual({ kind: "applied" });
    const item = { id: "new-native", turnId: "preview-turn", kind: "notice" as const, status: "completed" as const,
      revision: 0, tone: "info" as const, text: { text: "n".repeat(300) } };
    const turn = { ...source.turnsById["preview-turn"]!, revision: 2,
      orderedItemIds: [...source.turnsById["preview-turn"]!.orderedItemIds, item.id] };
    const events = hub.publishBatch([
      { type: "item_upsert", generation: "atomic", item },
      { type: "turn_upsert", generation: "atomic", turn,
        fork: { ...source.forksByTurnId["preview-turn"]!, expectedTurnRevision: 1 } },
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]?.event.type).toBe("snapshot");
    expect(store.apply(events[0]!)).toEqual({ kind: "applied" });
    expect(hub.snapshot?.itemsById[item.id]).toEqual(item);
    expect(hub.snapshot?.itemsById[previewItem().id]).toBeUndefined();
    expect(hub.snapshot?.turnsById[turn.id]?.orderedItemIds).toEqual(["native-answer", item.id]);
    expect(hub.currentCheckpoint()?.snapshot).toEqual(store.state.snapshot);
  });

  it("publishes fitting page pairs incrementally with one fit and preserves ordinary event order", () => {
    const initial = snapshot();
    const page = previewItem();
    initial.orderedTurnIds = [page.turnId];
    initial.turnsById = { [page.turnId]: { id: page.turnId, revision: 0, status: "in_progress", orderedItemIds: [] } };
    const fork = { sourceTurnId: page.turnId, expectedTurnRevision: 0, available: false, unavailableReason: { text: "Unavailable" } };
    initial.forksByTurnId = { [page.turnId]: fork };
    const hub = new ThreadEventHub();
    const store = new NormalizedThreadStore();
    store.apply(hub.publish({ type: "snapshot", generation: "pair", snapshot: initial }));
    const fitting = vi.spyOn(pageProjection, "fitApplicationItemsToSnapshot");
    let published: readonly ThreadEventEnvelope[];
    try {
      published = hub.publishBatch([
        { type: "item_upsert", generation: "pair", item: page },
        { type: "turn_upsert", generation: "pair", fork, turn: { ...initial.turnsById[page.turnId]!, revision: 1, orderedItemIds: [page.id] } },
      ]);
      expect(fitting).toHaveBeenCalledOnce();
    } finally { fitting.mockRestore(); }
    expect(published.map(value => value.event.type)).toEqual(["item_upsert", "turn_upsert"]);
    for (const event of published) expect(store.apply(event)).toEqual({ kind: "applied" });
    expect(hub.snapshot?.itemsById[page.id]).toEqual(page);
    const item = { id: "native-next", turnId: page.turnId, kind: "notice" as const, status: "completed" as const,
      revision: 0, tone: "info" as const, text: { text: "Next" } };
    const ordinary = hub.publishBatch([
      { type: "item_upsert", generation: "pair", item },
      { type: "turn_upsert", generation: "pair", fork: { ...fork, expectedTurnRevision: 1 },
        turn: { ...initial.turnsById[page.turnId]!, revision: 2, orderedItemIds: [page.id, item.id] } },
    ]);
    expect(ordinary.map(event => event.event.type)).toEqual(["item_upsert", "turn_upsert"]);
    expect(hub.snapshot?.turnsById[page.turnId]?.orderedItemIds).toEqual([page.id, item.id]);
  });

  it("retains a fitting page in an incremental history prepend", () => {
    const hub = new ThreadEventHub();
    const store = new NormalizedThreadStore();
    store.apply(hub.publish(replacement("history-pages")));
    const page = { ...previewItem(), id: "older-page", turnId: "older" };
    const event = hub.publish({ type: "history_prepend", generation: "history-pages", page: {
      summariesByTurnId: {},
      orderedTurnIds: ["older"], turnsById: { older: { id: "older", status: "completed", endedBy: "agent_settled", revision: 1, orderedItemIds: [page.id] } },
      itemsById: { [page.id]: page }, forkSource: snapshot().forkSource,
      forksByTurnId: { older: { sourceTurnId: "older", expectedTurnRevision: 0, available: false, unavailableReason: { text: "Unavailable" } } },
    } });
    expect(event.event.type).toBe("history_prepend");
    expect(store.apply(event)).toEqual({ kind: "applied" });
    expect(store.state.snapshot).toEqual(hub.snapshot);
  });

  it("resets an item batch when an intermediate prefix overflows even though its final state fits", () => {
    const { source } = snapshotAtPageBoundary();
    const answer = source.itemsById["native-answer"];
    if (answer?.kind !== "assistant_message") throw new Error("fixture");
    answer.markdown.text = answer.markdown.text.slice(0, -1000);
    const hub = new ThreadEventHub(); const store = new NormalizedThreadStore();
    store.apply(hub.publish({ type: "snapshot", generation: "prefix", snapshot: source }));
    const batch = hub.publishBatch([
      { type: "item_upsert", generation: "prefix", item: { ...answer, revision: 1, markdown: { text: answer.markdown.text + "x".repeat(2000) } } },
      { type: "item_upsert", generation: "prefix", item: { ...answer, revision: 2, markdown: { text: answer.markdown.text + "x" } } },
    ]);
    expect(batch).toHaveLength(1); expect(batch[0]?.event.type).toBe("snapshot");
    expect(store.apply(batch[0]!)).toEqual({ kind: "applied" });
    expect(store.state.snapshot).toEqual(hub.snapshot);
  });

  it("rejects non-item/turn batch events before changing notice or capability fences", () => {
    const hub = new ThreadEventHub(); hub.publish(replacement("closed-batch"));
    const before = hub.watermark;
    expect(() => hub.publishBatch([{ type: "run_state", generation: "closed-batch", state: "running" }] as never)).toThrow("thread_projection_item_turn_batch_required");
    expect(hub.watermark).toBe(before);
  });

  it("does not resurrect an omitted old page when its source item is replayed", () => {
    const { source } = snapshotAtPageBoundary();
    const page = pageItemSchema.parse(previewItem());
    source.itemsById[page.id] = page;
    const hub = new ThreadEventHub(); const store = new NormalizedThreadStore();
    store.apply(hub.publish({ type: "snapshot", generation: "omitted", snapshot: source }));
    expect(hub.snapshot?.itemsById[previewItem().id]).toBeUndefined();
    const events = hub.publishBatch([
      { type: "item_upsert", generation: "omitted", item: page },
      { type: "turn_upsert", generation: "omitted", turn: { ...source.turnsById["preview-turn"]!, revision: 2 },
        fork: { ...source.forksByTurnId["preview-turn"]!, expectedTurnRevision: 1 } },
    ]);
    expect(events.map(value => value.event.type)).toEqual(["snapshot"]);
    expect(store.apply(events[0]!)).toEqual({ kind: "applied" });
    expect(store.state.snapshot?.itemsById[previewItem().id]).toBeUndefined();
  });

  it("fits only optional pages against the complete envelope and preserves source state across snapshot resets", () => {
    const { native, source } = snapshotAtPageBoundary();
    expect(normalizedThreadSnapshotSchema.safeParse(native).success).toBe(true);
    expect(normalizedThreadSnapshotSchema.safeParse(source).success).toBe(false);
    const fitted = fitApplicationItemsToSnapshot(source).snapshot;
    expect(fitted.itemsById).toEqual(native.itemsById);
    expect(fitted.turnsById).toEqual(native.turnsById);
    const hub = new ThreadEventHub();
    const store = new NormalizedThreadStore();
    const initial = hub.publish({ type: "snapshot", generation: "fitted", snapshot: fitted }, source);
    expect(store.apply(initial)).toEqual({ kind: "applied" });
    const sourceTurn = { ...source.turnsById["preview-turn"]!, revision: 2 };
    const update = hub.publish({ type: "turn_upsert", generation: "fitted", turn: sourceTurn,
      fork: { ...source.forksByTurnId["preview-turn"]!, expectedTurnRevision: 1 } });
    expect(update.event).toMatchObject({ type: "turn_upsert", turn: { revision: 1, orderedItemIds: ["native-answer"] } });
    expect(store.apply(update)).toEqual({ kind: "applied" });
    expect(hub.snapshot?.itemsById[previewItem().id]).toBeUndefined();
    const revealed = hub.publish({ type: "stashes_changed", generation: "fitted", stashes: [] });
    expect(revealed.event.type).toBe("snapshot");
    expect(store.apply(revealed)).toEqual({ kind: "applied" });
    expect(hub.snapshot?.turnsById["preview-turn"]).toMatchObject({ revision: 2, orderedItemIds: ["native-answer", previewItem().id] });
    expect(hub.snapshot?.forksByTurnId["preview-turn"]?.expectedTurnRevision).toBe(1);
    const hidden = hub.publish({ type: "stashes_changed", generation: "fitted", stashes: native.stashes });
    expect(hidden.event.type).toBe("snapshot");
    expect(store.apply(hidden)).toEqual({ kind: "applied" });
    expect(hub.snapshot?.turnsById["preview-turn"]?.revision).toBe(1);
    expect(hub.snapshot?.itemsById[previewItem().id]).toBeUndefined();
    expect(store.state.snapshot?.itemsById[previewItem().id]).toBeUndefined();
    expect(hub.currentCheckpoint()?.snapshot).toEqual(store.state.snapshot);
    const continuing = hub.publish({ type: "turn_upsert", generation: "fitted", turn: { ...sourceTurn, revision: 3 },
      fork: { ...source.forksByTurnId["preview-turn"]!, expectedTurnRevision: 2 } });
    expect(store.apply(continuing)).toEqual({ kind: "applied" });
    expect(store.state.snapshot?.turnsById["preview-turn"]?.revision).toBe(2);
  });

  it.each([false, true])("accounts streamed changes without serializing retained native text (pages: %s)", withPage => {
    const base = snapshot();
    const large = { id: "retained", turnId: "preview-turn", revision: 0, kind: "assistant_message" as const,
      status: "completed" as const, markdown: { text: "x".repeat(8 * 1_024 * 1_024) } };
    const streaming = { ...large, id: "streaming", status: "streaming" as const, markdown: { text: "" } };
    base.itemsById = { [large.id]: large, [streaming.id]: streaming, ...(withPage ? { [previewItem().id]: previewItem() } : {}) };
    base.orderedTurnIds = ["preview-turn"];
    base.turnsById = { "preview-turn": { id: "preview-turn", revision: withPage ? 1 : 0, status: "in_progress",
      orderedItemIds: Object.keys(base.itemsById) } };
    base.forksByTurnId = { "preview-turn": { sourceTurnId: "preview-turn", expectedTurnRevision: 0, available: false,
      unavailableReason: { text: "Unavailable" } } };
    const hub = new ThreadEventHub();
    hub.publish({ type: "snapshot", generation: "stream", snapshot: base });
    const serialization = vi.spyOn(payload, "serializedUtf8Bytes");
    const fitting = vi.spyOn(pageProjection, "fitApplicationItemsToSnapshot");
    try {
      for (let revision = 1; revision <= 20; revision++) hub.publish({ type: "item_upsert", generation: "stream",
        item: { ...streaming, revision, markdown: { text: "delta".repeat(revision) } } });
      expect(serialization.mock.calls.some(([value]) => value && typeof value === "object" && "itemsById" in value)).toBe(false);
      expect(serialization.mock.calls.some(([value]) => value === large)).toBe(false);
      expect(fitting).not.toHaveBeenCalled();
      expect(normalizedThreadSnapshotSchema.safeParse(hub.snapshot).success).toBe(true);
    } finally { serialization.mockRestore(); fitting.mockRestore(); }
  });

  it("does not discard native data to rescue an oversized application envelope", () => {
    const { native } = snapshotAtPageBoundary();
    const hub = new ThreadEventHub();
    hub.publish({ type: "snapshot", generation: "native-bound", snapshot: native });
    expect(() => hub.publish({ type: "stashes_changed", generation: "native-bound", stashes: [
      ...native.stashes, { id: "too-large", text: "x".repeat(200), contextExcerpts: [], attachments: [], taskReferences: [],
        createdAt: "2026-10-11T00:00:00.000Z" },
    ] })).toThrow(expect.objectContaining({ code: "thread_payload_too_large", retryable: false }));
    expect(hub.snapshot?.itemsById).toEqual(native.itemsById);
  });

  it("requires page items before their turn and preserves the source fork revision", () => {
    const hub = new ThreadEventHub();
    hub.publish(replacement("pages"));
    const turn = { id: "turn-1", revision: 0, status: "in_progress" as const, orderedItemIds: [] as string[] };
    const fork = { sourceTurnId: turn.id, expectedTurnRevision: 0, available: false, unavailableReason: { text: "Unavailable" } };
    hub.publish({ type: "turn_upsert", generation: "pages", turn, fork });
    const page = { id: "page-one", turnId: turn.id, kind: "page" as const, revision: 0, status: "completed" as const, page: {
      pageId: "22222222-2222-4222-8222-222222222222", threadId: "thread-1", revision: 1, title: "Preview", viewport: {},
      createdAt: "2026-10-11T00:00:00.000Z", sha256: "a".repeat(64), byteSize: 123,
    } };
    const published = { ...turn, revision: 1, orderedItemIds: [page.id] };
    expect(() => hub.publish({ type: "turn_upsert", generation: "pages", turn: published, fork }))
      .toThrow("thread_projection_turn_item_reference_invalid");
    hub.publish({ type: "item_upsert", generation: "pages", item: page });
    hub.publish({ type: "turn_upsert", generation: "pages", turn: published, fork });
    hub.publish({ type: "fork_source_state_changed", generation: "pages", forkSource: snapshot().forkSource });
    expect(hub.snapshot?.forksByTurnId[turn.id]?.expectedTurnRevision).toBe(0);
    expect(() => hub.publish({ type: "turn_upsert", generation: "pages", turn: { ...published, revision: 2 },
      fork: { ...fork, expectedTurnRevision: 2 } })).toThrow("thread_projection_turn_fork_revision_invalid");
  });

  it("retains throughput in replay, checkpoints, and summary views until an authoritative replacement clears it", () => {
    const hub = new ThreadEventHub();
    const initial = hub.publish(replacement("generation-1"));
    const throughput = { outputTokens: 240, requestDurationMs: 4_000 };
    const turn = {
      id: "turn-1",
      revision: 1,
      status: "completed" as const,
      endedBy: "agent_settled" as const,
      orderedItemIds: [],
      throughput,
    };
    const event = hub.publish({
      type: "turn_upsert",
      generation: "generation-1",
      turn,
      fork: {
        sourceTurnId: turn.id,
        expectedTurnRevision: turn.revision,
        available: false,
        unavailableReason: { text: "Unavailable." },
      },
    });
    const resumed = hub.subscribe(vi.fn(), initial.eventId);
    const current = hub.subscribeFromCurrentSnapshot(vi.fn());
    expect(resumed.replay).toEqual([event]);
    expect(current.checkpoint?.snapshot.turnsById[turn.id]?.throughput).toEqual(throughput);
    expect(projectThreadEventEnvelopeActivity(event, "summary")).toEqual(event);
    expect(projectThreadSnapshotActivity(hub.snapshot!, "summary").turnsById[turn.id]?.throughput).toEqual(throughput);

    const { throughput: _throughput, ...unmeasured } = turn;
    hub.publish({
      ...replacement("generation-2"),
      snapshot: {
        ...snapshot(),
        orderedTurnIds: [turn.id],
        turnsById: { [turn.id]: unmeasured },
        forksByTurnId: hub.snapshot!.forksByTurnId,
      },
    });
    expect(hub.snapshot?.turnsById[turn.id]).not.toHaveProperty("throughput");
    expect(hub.currentCheckpoint()?.snapshot.turnsById[turn.id]).not.toHaveProperty("throughput");
    // Existing checkpoints are immutable captures, not references to current state.
    expect(current.checkpoint?.snapshot.turnsById[turn.id]?.throughput).toEqual(throughput);
    resumed.close();
    current.close();
  });

  it("publishes accounting invalidations as generation-fenced transcript no-ops", () => {
    const hub = new ThreadEventHub();
    expect(() => hub.publish({type:"usage_revision_changed",generation:"one",revision:"1"})).toThrow("thread_projection_snapshot_required");
    hub.publish(replacement("one"));const original=hub.snapshot;
    const envelope=hub.publish({type:"usage_revision_changed",generation:"one",revision:"9007199254740993"});
    expect(envelope.event).toEqual({type:"usage_revision_changed",generation:"one",revision:"9007199254740993"});
    expect(hub.snapshot).toBe(original);
    hub.publish(replacement("two"));const next=hub.snapshot;
    expect(()=>hub.publish({type:"usage_revision_changed",generation:"one",revision:"2"})).toThrow("thread_projection_snapshot_required");
    expect(hub.snapshot).toBe(next);
  });

  it("retains background work in checkpoints while ordinary turn state stays idle", () => {
    const hub = new ThreadEventHub();
    hub.publish(replacement("generation-1"));
    const activity = { state: "known" as const, agents: 1, commands: 0, other: 0 };
    hub.publish({ type: "background_activity_changed", generation: "generation-1", activity });
    expect(hub.snapshot?.backgroundActivity).toEqual(activity);
    expect(hub.snapshot?.runState).toBe("idle");
    hub.publish({ type: "background_activity_changed", generation: "generation-1",
      activity: { ...activity, state: "unknown" } });
    expect(hub.snapshot?.backgroundActivity?.state).toBe("unknown");
    hub.publish(replacement("generation-2"));
    expect(hub.snapshot).not.toHaveProperty("backgroundActivity");
  });

  it("replaces an updated interaction in place without changing queue order", () => {
    const first = {
      id: "interaction-1",
      threadId: "thread-1",
      sourceLabel: { text: "Agent" },
      title: { text: "First" },
      openedAt: "2026-07-30T15:00:00.000Z",
      secret: false,
      destructive: false,
      cancellable: false,
      kind: "questionnaire" as const,
      questions: [
        {
          id: "question-1",
          header: { text: "Question" },
          prompt: { text: "Answer?" },
          secret: false,
          input: { kind: "text" as const, multiline: false },
        },
      ],
    };
    const second = {
      id: "interaction-2",
      threadId: "thread-1",
      sourceLabel: { text: "Agent" },
      title: { text: "Second" },
      openedAt: "2026-07-30T15:00:01.000Z",
      secret: false,
      destructive: false,
      cancellable: true,
      kind: "confirmation" as const,
      message: { text: "Continue?" },
    };
    const hub = new ThreadEventHub();
    const initial = snapshot();
    hub.publish({
      type: "snapshot",
      generation: "projection-1",
      snapshot: { ...initial, interactions: [first, second] },
    });
    hub.publish({
      type: "interaction_opened",
      generation: "projection-1",
      interaction: {
        ...first,
        message: { text: "Updated context" },
      },
    });

    expect(hub.snapshot?.interactions.map(({ id }) => id)).toEqual([
      "interaction-1",
      "interaction-2",
    ]);
    expect(hub.snapshot?.interactions[0]).toMatchObject({
      message: { text: "Updated context" },
    });
  });

  it.each([
    {
      label: "inventory revision regression",
      change: (base: NormalizedThreadSnapshot) => ({
        thread: { ...base.thread, inventoryRevision: 1 },
      }),
      code: "thread_projection_thread_revision_regressed",
    },
    {
      label: "thread revision regression",
      change: (base: NormalizedThreadSnapshot) => ({
        thread: { ...base.thread, threadRevision: 1 },
      }),
      code: "thread_projection_thread_revision_regressed",
    },
    {
      label: "draft revision regression",
      change: () => ({
        draft: {
          text: "old",
          contextExcerpts: [],
          attachments: [],
          taskReferences: [],
          revision: 1,
        },
      }),
      code: "thread_projection_draft_revision_regressed",
    },
    {
      label: "same-revision draft conflict",
      change: () => ({
        draft: {
          text: "conflict",
          contextExcerpts: [],
          attachments: [],
          taskReferences: [],
          revision: 2,
        },
      }),
      code: "thread_projection_draft_revision_conflict",
    },
    {
      label: "settings revision regression",
      change: () => ({ settings: { revision: 1, values: [] } }),
      code: "thread_projection_settings_revision_regressed",
    },
    {
      label: "same-revision settings conflict",
      change: () => ({
        settings: {
          revision: 2,
          values: [
            {
              id: "model" as const,
              desiredValue: null,
              effectiveValue: null,
              applicationState: "confirmation_unknown" as const,
            },
          ],
        },
      }),
      code: "thread_projection_settings_revision_conflict",
    },
    {
      label: "agent-tool revision regression",
      change: () => ({
        agentTools: {
          ...snapshot().agentTools,
          enabled: true,
          revision: 1,
        },
      }),
      code: "thread_projection_agent_tool_revision_regressed",
    },
    {
      label: "same-revision agent-tool conflict",
      change: () => ({
        agentTools: {
          ...snapshot().agentTools,
          enabled: true,
          revision: 2,
        },
      }),
      code: "thread_projection_agent_tool_revision_conflict",
    },
  ])("rejects $label in application state", ({ change, code }) => {
    const hub = new ThreadEventHub();
    const original = snapshot();
    const base = {
      ...original,
      thread: {
        ...original.thread,
        inventoryRevision: 2,
        threadRevision: 2,
      },
      draft: { ...original.draft, revision: 2 },
      settings: { ...original.settings, revision: 2 },
      agentTools: { ...original.agentTools, revision: 2 },
    };
    hub.publish({
      type: "snapshot",
      generation: "projection-1",
      snapshot: base,
    });
    expect(() =>
      hub.publish({
        type: "application_state_changed",
        generation: "projection-1",
        state: { ...applicationState(base), ...change(base) } as never,
      }),
    ).toThrow(code);
  });

  it("accepts an application summary at the thread revision already advanced by capabilities", () => {
    const hub = new ThreadEventHub();
    hub.publish(replacement("projection-1"));
    hub.publish({
      type: "capabilities_changed",
      generation: "projection-1",
      threadRevision: 1,
      capabilities: {
        ...snapshot().capabilities,
        revision: "capabilities-2",
      },
      providerFeatures: [],
    });

    const current = hub.snapshot!;
    const nextAgentTools = {
      ...current.agentTools,
      enabled: true,
      revision: 1,
    };
    expect(() =>
      hub.publish({
        type: "application_state_changed",
        generation: "projection-1",
        state: {
          ...applicationState(current),
          agentTools: nextAgentTools,
        },
      }),
    ).not.toThrow();
    expect(hub.snapshot?.thread.threadRevision).toBe(1);
    expect(hub.snapshot?.capabilities.revision).toBe("capabilities-2");
    expect(hub.snapshot?.agentTools).toEqual(nextAgentTools);
  });

  it.each([false, true])("rejects conflicting queue projections at one thread revision (capabilities first: %s)", capabilitiesFirst => {
    const hub = new ThreadEventHub();
    hub.publish(replacement("projection-1"));
    if (capabilitiesFirst) {
      hub.publish({
        type: "capabilities_changed",
        generation: "projection-1",
        threadRevision: 1,
        capabilities: { ...snapshot().capabilities, revision: "capabilities-2" },
        providerFeatures: [],
      });
    }
    const item = {
      id: "queued-1",
      deliveryOperationId: "queued-operation-1",
      resolvedDeliveryMode: "queue" as const,
      sequence: 1,
      origin: "user" as const,
      isHead: true,
      state: "pending" as const,
      preview: { text: "Queued input" },
      attachmentCount: 0,
      taskCount: 0,
      createdAt: "2026-08-07T07:00:00.000Z",
    };
    hub.publish({
      type: "queue_changed",
      generation: "projection-1",
      threadRevision: 1,
      items: [item],
    });
    expect(hub.snapshot).toMatchObject({
      thread: { threadRevision: 1, queuedInputCount: 1 },
      queue: [item],
    });
    expect(() =>
      hub.publish({
        type: "queue_changed",
        generation: "projection-1",
        threadRevision: 1,
        items: [],
      }),
    ).toThrow("thread_projection_queue_revision_conflict");
    expect(() =>
      hub.publish({
        type: "queue_changed",
        generation: "projection-1",
        threadRevision: 0,
        items: [],
      }),
    ).toThrow("thread_projection_thread_revision_regressed");
  });

  it("requires a replacement before incrementals in each generation", () => {
    const hub = new ThreadEventHub();
    expect(() =>
      hub.publish({
        type: "run_state",
        generation: "generation-1",
        state: "running",
      }),
    ).toThrow("thread_projection_snapshot_required");

    hub.publish(replacement("generation-1"));
    expect(() =>
      hub.publish({
        type: "run_state",
        generation: "generation-1",
        state: "running",
      }),
    ).not.toThrow();
    expect(() =>
      hub.publish({
        type: "run_state",
        generation: "generation-2",
        state: "running",
      }),
    ).toThrow("thread_projection_snapshot_required");
    expect(() => hub.publish(replacement("generation-2"))).not.toThrow();
  });

  it("embeds transport IDs without conflating projection generations", () => {
    const hub = new ThreadEventHub();
    const first = hub.publish(replacement("projection-1"));
    const second = hub.publish({
      type: "run_state",
      generation: "projection-1",
      state: "running",
    });

    expect(first.eventId).toBe(`${hub.transportGeneration}.1`);
    expect(first.projectionGeneration).toBe("projection-1");
    expect(second.eventId).toBe(`${hub.transportGeneration}.2`);
    expect(second.event.type).toBe("run_state");
  });

  it("retains the current snapshot and derived summary across incrementals", () => {
    const hub = new ThreadEventHub();
    hub.publish(replacement("projection-1"));
    hub.publish({
      type: "draft_changed",
      generation: "projection-1",
      draft: {
        text: "saved",
        contextExcerpts: [],
        attachments: [],
        taskReferences: [],
        revision: 1,
      },
    });
    hub.publish({
      type: "run_state",
      generation: "projection-1",
      state: "running",
    });

    expect(hub.projectionGeneration).toBe("projection-1");
    expect(hub.snapshot?.draft).toEqual({
      text: "saved",
      contextExcerpts: [],
      attachments: [],
      taskReferences: [],
      revision: 1,
    });
    expect(hub.snapshot?.runState).toBe("running");
    expect(hub.threadSummary?.runState).toBe("running");
  });

  it("clamps turn forks against the canonical application fork source", () => {
    const hub = new ThreadEventHub();
    hub.publish(replacement("projection-1"));
    hub.publish({
      type: "turn_upsert",
      generation: "projection-1",
      turn: {
        id: "turn-1",
        revision: 0,
        status: "completed",
        endedBy: "agent_settled",
        orderedItemIds: [],
      },
      fork: {
        sourceTurnId: "turn-1",
        expectedTurnRevision: 0,
        available: true,
      },
    });

    expect(hub.snapshot?.forksByTurnId["turn-1"]).toEqual({
      sourceTurnId: "turn-1",
      expectedTurnRevision: 0,
      available: false,
      unavailableReason: {
        text: "Forking is unavailable in this fixture.",
      },
    });
  });

  it("rejects history that would make the retained canonical window unbounded", () => {
    const hub = new ThreadEventHub();
    const ids = Array.from(
      { length: MAXIMUM_NORMALIZED_TIMELINE_TURNS },
      (_, index) => `turn-${index}`,
    );
    const turnsById = Object.fromEntries(
      ids.map((id) => [
        id,
        {
          id,
          revision: 0,
          status: "completed" as const,
          orderedItemIds: [],
        },
      ]),
    );
    const forksByTurnId = Object.fromEntries(
      ids.map((id) => [
        id,
        {
          sourceTurnId: id,
          expectedTurnRevision: 0,
          available: false as const,
          unavailableReason: { text: "Forking is unavailable." },
        },
      ]),
    );
    hub.publish({
      ...replacement("projection-1"),
      snapshot: {
        ...snapshot(),
        orderedTurnIds: ids,
        turnsById,
        forksByTurnId,
      },
    });

    expect(() =>
      hub.publish({
        type: "history_prepend",
        generation: "projection-1",
        page: {
          summariesByTurnId: {},
          orderedTurnIds: ["older-turn"],
          turnsById: {
            "older-turn": {
              id: "older-turn",
              revision: 0,
              status: "completed",
              orderedItemIds: [],
            },
          },
          forkSource: snapshot().forkSource,
          forksByTurnId: {
            "older-turn": {
              sourceTurnId: "older-turn",
              expectedTurnRevision: 0,
              available: false,
              unavailableReason: { text: "Forking is unavailable." },
            },
          },
          itemsById: {},
        },
      }),
    ).toThrow(expect.objectContaining({ code: "thread_payload_too_large", retryable: false }));
    expect(hub.snapshot?.orderedTurnIds).toHaveLength(
      MAXIMUM_NORMALIZED_TIMELINE_TURNS,
    );
  });

  it("validates and replays complete envelopes", () => {
    const hub = new ThreadEventHub({ replayLimit: 4 });
    const first = hub.publish(replacement("projection-1"));
    const second = hub.publish({
      type: "notice",
      generation: "projection-1",
      notice: {
        id: "notice-1",
        tone: "info",
        message: { text: "Updated" },
        createdAt: "2026-07-30T15:00:00.000Z",
      },
    });
    const listener = vi.fn();
    const subscription = hub.subscribe(listener, first.eventId);

    expect(subscription.replay).toEqual([second]);
    hub.publish({
      type: "run_state",
      generation: "projection-1",
      state: "idle",
    });
    expect(listener).toHaveBeenCalledOnce();
    subscription.close();
  });

  it("shares one immutable validated envelope with every subscriber and replay", () => {
    const hub = new ThreadEventHub();
    const first = hub.publish(replacement("projection-1"));
    const external = vi.fn();
    const internal = vi.fn();
    const subscriptions = [hub.subscribe(external), hub.subscribeInternal(internal)];
    const envelopeParse = vi.spyOn(threadEventEnvelopeSchema, "parse");
    try {
      const published = hub.publish({ type: "run_state", generation: "projection-1", state: "idle" });
      expect(envelopeParse).not.toHaveBeenCalled();
      expect(Object.isFrozen(published)).toBe(true);
      expect(threadEventEnvelopeSchema.parse(published)).toEqual(published);
      expect(published.eventId).toBe(hub.eventIdAt(hub.watermark));
      expect(external.mock.calls[0]![0]).toBe(published);
      expect(internal.mock.calls[0]![0]).toBe(published);
      const replay = hub.subscribe(vi.fn(), first.eventId);
      expect(replay.replay[0]).toBe(published);
      replay.close();
      // Invalid events are still rejected at publication, before any subscriber sees them.
      expect(() => hub.publish({ type: "run_state", generation: "projection-1", state: "unknown" } as never)).toThrow();
      expect(external).toHaveBeenCalledOnce();
    } finally {
      envelopeParse.mockRestore();
      for (const subscription of subscriptions) subscription.close();
    }
  });

  it("drops superseded replay when a replacement is published", () => {
    const hub = new ThreadEventHub();
    const first = hub.publish(replacement("application-1"));
    const changed = hub.publish({
      type: "draft_changed",
      generation: "application-1",
      draft: {
        text: "saved",
        contextExcerpts: [],
        attachments: [],
        taskReferences: [],
        revision: 1,
      },
    });
    const current = hub.publish(replacement("application-2"));

    expect(hub.retainedEventCount).toBe(1);
    expect(hub.canReplay(first.eventId)).toBe(false);
    expect(hub.subscribe(vi.fn(), changed.eventId).replay).toEqual([current]);
  });

  it("captures a large current snapshot without replaying its already-applied suffix", () => {
    const hub = new ThreadEventHub({ replayByteLimit: 2_000 });
    const anchor = hub.publish({
      ...replacement("projection-1"),
      snapshot: {
        ...snapshot(),
        draft: {
          text: "x".repeat(4_000),
          contextExcerpts: [],
          attachments: [],
          taskReferences: [],
          revision: 0,
        },
      },
    });
    const update = hub.publish({
      type: "run_state",
      generation: "projection-1",
      state: "running",
    });
    const listener = vi.fn();
    const subscription = hub.subscribeFromCurrentSnapshot(listener);

    expect(subscription.checkpoint).toMatchObject({
      eventId: update.eventId,
      projectionGeneration: "projection-1",
      snapshot: { draft: { text: "x".repeat(4_000) }, runState: "running" },
      capabilityRunState: "idle",
    });
    expect(subscription.checkpoint?.eventId).not.toBe(anchor.eventId);
    expect(subscription.watermark).toBe(2);
    expect(subscription.replay).toEqual([]);
    const live = hub.publish({
      type: "run_state",
      generation: "projection-1",
      state: "idle",
    });
    expect(listener).toHaveBeenCalledWith(live);
    expect(subscription.checkpoint?.snapshot.runState).toBe("running");
    subscription.close();
  });

  it("retains exact current state after its event suffix is evicted", () => {
    const hub = new ThreadEventHub({ replayLimit: 2 });
    const anchor = hub.publish(replacement("projection-1"));
    for (let userMessages = 1; userMessages <= 3; userMessages += 1) {
      hub.publish({
        type: "usage_changed",
        generation: "projection-1",
        usage: { counters: { userMessages } },
      });
    }

    expect(hub.canReplay(anchor.eventId)).toBe(false);
    const subscription = hub.subscribeFromCurrentSnapshot(vi.fn());
    expect(subscription.checkpoint).toMatchObject({
      eventId: hub.eventIdAt(4),
      snapshot: { usage: { counters: { userMessages: 3 } } },
    });
    expect(subscription.replay).toEqual([]);
    subscription.close();
  });

  it.each(["incremental", "replacement"] as const)(
    "pairs the checkpoint with its exact watermark before a retention callback publishes a crossing %s",
    (kind) => {
      const hub = new ThreadEventHub();
      const anchor = hub.publish(replacement("projection-1"));
      const listener = vi.fn();
      const remove = hub.onSubscriberCountChanged((count) => {
        if (count !== 1) return;
        hub.publish(kind === "replacement" ? replacement("projection-2") : {
          type: "usage_changed",
          generation: "projection-1",
          usage: { counters: { userMessages: 7 } },
        });
      });
      const subscription = hub.subscribeFromCurrentSnapshot(listener);
      expect(subscription.watermark).toBe(1);
      expect(subscription.checkpoint).toMatchObject({
        eventId: anchor.eventId,
        projectionGeneration: "projection-1",
        snapshot: { usage: {} },
      });
      expect(subscription.replay).toEqual([]);
      expect(listener).toHaveBeenCalledOnce();
      expect(listener.mock.calls[0]?.[0]).toMatchObject({ eventId: hub.eventIdAt(2) });
      expect(hub.currentCheckpoint()?.eventId).toBe(hub.eventIdAt(2));
      remove();
      subscription.close();
    },
  );

  it("keeps expanded history and other viewers intact when a new viewer obtains a checkpoint", () => {
    const hub = new ThreadEventHub();
    const anchor = hub.publish(replacement("projection-1"));
    const existingViewer = vi.fn();
    const existing = hub.subscribe(existingViewer, anchor.eventId);
    const text = 'Older exact text: 界 🌍 \\"\n'.repeat(8_192);
    const page = hub.publish({
      type: "history_prepend",
      generation: "projection-1",
      page: {
        summariesByTurnId: {},
        orderedTurnIds: ["older-turn"],
        turnsById: {
          "older-turn": { id: "older-turn", revision: 1, status: "completed",
            endedBy: "agent_settled", orderedItemIds: ["older-item"] },
        },
        itemsById: {
          "older-item": { id: "older-item", turnId: "older-turn", revision: 1,
            kind: "assistant_message", status: "completed", markdown: { text } },
        },
        forkSource: snapshot().forkSource,
        forksByTurnId: {
          "older-turn": { sourceTurnId: "older-turn", expectedTurnRevision: 1,
            available: false, unavailableReason: { text: "Unavailable." } },
        },
        previousCursor: "remaining-older-history",
      },
    });
    const retainedBytes = hub.retainedBytes;
    const newcomer = hub.subscribeFromCurrentSnapshot(vi.fn());
    const checkpoint = newcomer.checkpoint!;
    expect(checkpoint.snapshot).toEqual(hub.snapshot);
    expect(checkpoint.snapshot.orderedTurnIds).toEqual(["older-turn"]);
    expect(checkpoint.snapshot.history).toEqual({ hasOlder: true, olderCursor: "remaining-older-history" });
    expect(checkpoint.snapshot.itemsById["older-item"]).toMatchObject({ markdown: { text } });
    expect(checkpoint.snapshot.forksByTurnId["older-turn"]).toEqual(hub.snapshot?.forksByTurnId["older-turn"]);
    expect(checkpoint.eventId).toBe(page.eventId);
    expect(hub.watermark).toBe(2);
    expect(hub.retainedBytes).toBe(retainedBytes);
    expect(existingViewer.mock.calls.map(([event]) => event)).toEqual([page]);
    expect(hub.canReplay(anchor.eventId)).toBe(true);
    expect(hub.currentCheckpoint()).toBe(checkpoint);
    newcomer.close();
    existing.close();
  });

  it("bounds checkpoint notices independently of replay and resets them only on published replacement", () => {
    const hub = new ThreadEventHub({ replayLimit: 2 });
    expect(hub.currentCheckpoint()).toBeUndefined();
    hub.publish(replacement("projection-1"));
    for (let index = 0; index < 105; index += 1) {
      hub.publish({
        type: "notice", generation: "projection-1",
        notice: { id: `notice-${index}`, tone: "info", message: { text: `Notice ${index}` },
          createdAt: "2026-09-15T00:00:00.000Z" },
      });
    }
    const checkpoint = hub.currentCheckpoint()!;
    expect(checkpoint.notices.map(({ message }) => message.text)).toEqual(
      Array.from({ length: 100 }, (_, index) => `Notice ${index + 5}`),
    );
    const subscriber = hub.subscribeFromCurrentSnapshot(vi.fn());
    expect(subscriber.checkpoint?.notices).toEqual(checkpoint.notices);
    expect(hub.retainedEventCount).toBe(2);
    hub.publish(replacement("projection-2"));
    expect(hub.currentCheckpoint()).toMatchObject({ projectionGeneration: "projection-2", notices: [] });
    expect(checkpoint.notices).toHaveLength(100);
    subscriber.close();
  });

  it.each([true, false])("keeps the pending choice's replacement availability during release (running %s)", running => {
    const hub = new ThreadEventHub();
    const initial = replacement("generation");
    initial.snapshot.thread.pendingAction = "park";
    const operation = settleOperation(running, running);
    initial.snapshot.capabilities.operations.push(operation);
    hub.publish(initial);
    const subscriber = hub.subscribe(vi.fn(), hub.currentCheckpoint()!.eventId);
    try {
      hub.refreshSettlementAvailability(() => !running);
      expect(hub.snapshot!.capabilities.operations).toContainEqual(operation);
    } finally { subscriber.close(); }
  });

  it("coalesces Settle changes for open viewers and preserves the authority of retained controls", async () => {
    const scope = { tenantId: "tenant", principalId: "principal" };
    const registry = new ScopedThreadEventHubRegistry();
    const hub = registry.thread(scope, "viewed");
    const initial = replacement("generation");
    initial.snapshot.capabilities.operations.push(settleOperation(true));
    initial.snapshot.capabilities.revision = settlementCapabilityRevision("cap_base", true);
    hub.publish(initial);
    hub.publish({ type: "run_state", generation: "generation", state: "running" });
    hub.publish({ type: "queue_changed", generation: "generation", threadRevision: 5, items: [] });
    const readAvailable = vi.fn(() => false);
    const listener = vi.fn();
    const subscriber = hub.subscribe(listener, hub.currentCheckpoint()!.eventId);
    try {
      registry.scheduleSettleRefresh(scope, "dormant", readAvailable);
      registry.scheduleSettleRefresh(scope, "viewed", readAvailable);
      registry.scheduleSettleRefresh(scope, "viewed", readAvailable);
      await hub.serializeApplicationPublication(() => undefined);
      expect(registry.peek(scope, "dormant")).toBeUndefined();
      expect(readAvailable).toHaveBeenCalledOnce();
      expect(listener).toHaveBeenCalledTimes(1);
      expect(hub.currentCheckpoint()).toMatchObject({
        capabilityThreadRevision: 0, capabilityRunState: "idle",
        snapshot: { thread: { threadRevision: 5 }, runState: "running",
          capabilities: { revision: settlementCapabilityRevision("cap_base", false), operations: expect.arrayContaining([settleOperation(false)]) } },
      });
      readAvailable.mockReturnValue(true);
      registry.scheduleSettleRefresh(scope, "viewed", readAvailable);
      await hub.serializeApplicationPublication(() => undefined);
      expect(hub.snapshot!.capabilities.revision).toBe(initial.snapshot.capabilities.revision);
      expect(hub.snapshot!.capabilities.operations).toEqual(initial.snapshot.capabilities.operations);
      registry.scheduleSettleRefresh(scope, "viewed", readAvailable);
      subscriber.close();
      await hub.serializeApplicationPublication(() => undefined);
      expect(readAvailable).toHaveBeenCalledTimes(2);
    } finally { subscriber.close(); }
  });

  it("retains provider capability authority separately from current display state and queue revision", () => {
    const hub = new ThreadEventHub();
    hub.publish(replacement("projection-1"));
    hub.publish({ type: "run_state", generation: "projection-1", state: "running" });
    hub.publish({ type: "queue_changed", generation: "projection-1", threadRevision: 5, items: [] });
    expect(hub.currentCheckpoint()).toMatchObject({
      capabilityThreadRevision: 0, capabilityRunState: "idle",
      snapshot: { thread: { threadRevision: 5, runState: "running" },
        runState: "running", capabilities: { runState: "running" } },
    });
    hub.publish({ type: "capabilities_changed", generation: "projection-1", threadRevision: 3,
      capabilities: { ...snapshot().capabilities, runState: "running" }, providerFeatures: [] });
    const checkpoint = hub.currentCheckpoint()!;
    expect(checkpoint).toMatchObject({ capabilityThreadRevision: 3, capabilityRunState: "running",
      snapshot: { thread: { threadRevision: 5 } } });
    expect(() => hub.publish({ type: "capabilities_changed", generation: "projection-1", threadRevision: 2,
      capabilities: snapshot().capabilities, providerFeatures: [] })).toThrow("thread_projection_thread_revision_regressed");
    expect(hub.currentCheckpoint()).toBe(checkpoint);
    hub.publish({ type: "application_state_changed", generation: "projection-1",
      state: { ...applicationState(hub.snapshot!), thread: { ...hub.snapshot!.thread, threadRevision: 6 } } });
    expect(hub.currentCheckpoint()).toMatchObject({ capabilityThreadRevision: 6, capabilityRunState: "running" });
    hub.publish(replacement("projection-2"));
    expect(hub.currentCheckpoint()).toMatchObject({ capabilityThreadRevision: 0, capabilityRunState: "idle" });
  });

  it("stops projected replay cost measurement as soon as the budget is exceeded", () => {
    const hub = new ThreadEventHub();
    const anchor = hub.publish(replacement("projection-1"));
    for (let userMessages = 1; userMessages <= 10; userMessages += 1) {
      hub.publish({ type: "usage_changed", generation: "projection-1", usage: { counters: { userMessages } } });
    }
    const cost = vi.fn((_event: ThreadEventEnvelope) => 100);
    expect(hub.replayCostExceeds(anchor.eventId, 250, cost)).toBe(true);
    expect(cost).toHaveBeenCalledTimes(3);
    expect(cost.mock.calls[0]?.[0]).toMatchObject({ eventId: hub.eventIdAt(2) });
    expect(hub.replayCostExceeds(anchor.eventId, 1_000, () => 100)).toBe(false);
    cost.mockClear();
    expect(hub.replayCostExceeds("invalid-cursor", 250, cost)).toBeUndefined();
    expect(cost).not.toHaveBeenCalled();
  });

  it("fails closed on turn revision regression and same-revision conflict", () => {
    const hub = new ThreadEventHub();
    hub.publish(replacement("projection-1"));
    const upsert = (revision: number, status: "in_progress" | "completed") =>
      hub.publish({
        type: "turn_upsert",
        generation: "projection-1",
        turn: {
          id: "turn-1",
          revision,
          status,
          orderedItemIds: [],
        },
        fork: {
          sourceTurnId: "turn-1",
          expectedTurnRevision: revision,
          available: false,
          unavailableReason: {
            text: "Forking is unavailable in this fixture.",
          },
        },
      });

    upsert(1, "in_progress");
    expect(() => upsert(0, "in_progress")).toThrow(
      "thread_projection_turn_revision_regressed",
    );
    expect(() => upsert(1, "completed")).toThrow(
      "thread_projection_turn_revision_conflict",
    );
    // Identical republication is a harmless duplicate, not an inversion.
    expect(() => upsert(1, "in_progress")).not.toThrow();
    expect(() => upsert(2, "completed")).not.toThrow();
    // The rejected publications never reached the retained mirror or stream.
    expect(hub.snapshot?.turnsById["turn-1"]).toMatchObject({
      revision: 2,
      status: "completed",
    });
    expect(hub.retainedEventCount).toBe(4);
  });

  it("fails closed on item revision regression and same-revision conflict", () => {
    const hub = new ThreadEventHub();
    hub.publish({
      ...replacement("projection-1"),
      snapshot: {
        ...snapshot(),
        orderedTurnIds: ["turn-1"],
        turnsById: {
          "turn-1": {
            id: "turn-1",
            revision: 0,
            status: "in_progress",
            orderedItemIds: ["item-1"],
          },
        },
        forksByTurnId: {
          "turn-1": {
            sourceTurnId: "turn-1",
            expectedTurnRevision: 0,
            available: false,
            unavailableReason: {
              text: "Forking is unavailable in this fixture.",
            },
          },
        },
        itemsById: {
          "item-1": {
            id: "item-1",
            turnId: "turn-1",
            revision: 0,
            kind: "assistant_message",
            status: "streaming",
            markdown: { text: "seed" },
          },
        },
      },
    });
    const upsert = (revision: number, text: string) =>
      hub.publish({
        type: "item_upsert",
        generation: "projection-1",
        item: {
          id: "item-1",
          turnId: "turn-1",
          revision,
          kind: "assistant_message",
          status: "streaming",
          markdown: { text },
        },
      });

    upsert(3, "latest");
    expect(() => upsert(2, "stale")).toThrow(
      "thread_projection_item_revision_regressed",
    );
    expect(() => upsert(3, "divergent")).toThrow(
      "thread_projection_item_revision_conflict",
    );
    expect(() => upsert(3, "latest")).not.toThrow();
    expect(() => upsert(4, "newer")).not.toThrow();
    expect(hub.snapshot?.itemsById["item-1"]).toMatchObject({ revision: 4 });
  });

  it("applies provider feature projections atomically and fails closed on stale revisions", () => {
    const hub = new ThreadEventHub();
    hub.publish(replacement("projection-1"));
    const feature = (
      revision: number,
      status = "unset",
      threadRevision = 0,
    ): Extract<
      NormalizedThreadEvent,
      { readonly type: "capabilities_changed" }
    > => ({
      type: "capabilities_changed" as const,
      generation: "projection-1",
      threadRevision,
      capabilities: {
        ...snapshot().capabilities,
        providerFeatures: [
          {
            ref: { featureId: "codex.goal", schemaVersion: 1 },
            revision,
            mutationRevision: revision,
            label: { text: "Goal" },
            availability: "available" as const,
            operations: [],
            presentationSlots: ["composer_action" as const],
          },
        ],
      },
      providerFeatures: [
        {
          ref: { featureId: "codex.goal", schemaVersion: 1 },
          revision,
          state: {
            kind: "object" as const,
            entries: [{ key: { text: "state" }, value: { text: status } }],
          },
        },
      ],
    });

    hub.publish(feature(2));
    expect(hub.snapshot?.providerFeatures).toHaveLength(1);
    expect(() => hub.publish(feature(1))).toThrow(
      "thread_projection_provider_feature_revision_regressed",
    );
    expect(() => hub.publish(feature(2))).not.toThrow();
    const readOnly = feature(2);
    readOnly.capabilities.providerFeatures[0] = {
      ...readOnly.capabilities.providerFeatures[0]!,
      availability: "read_only",
      unavailableReason: { text: "The thread is currently busy." },
    };
    expect(() => hub.publish(readOnly)).not.toThrow();
    expect(hub.snapshot?.capabilities.providerFeatures[0]).toMatchObject({
      availability: "read_only",
      revision: 2,
    });
    expect(() => hub.publish(feature(2))).not.toThrow();
    expect(() => hub.publish(feature(2, "complete"))).toThrow(
      "thread_projection_provider_feature_revision_conflict",
    );
    const relabeled = feature(2);
    relabeled.capabilities.providerFeatures[0] = {
      ...relabeled.capabilities.providerFeatures[0]!,
      label: { text: "Changed goal" },
    };
    expect(() => hub.publish(relabeled)).toThrow(
      "thread_projection_provider_feature_revision_conflict",
    );
    const changedOperations = feature(2);
    changedOperations.capabilities.providerFeatures[0] = {
      ...changedOperations.capabilities.providerFeatures[0]!,
      operations: [
        {
          actionId: "clear",
          label: { text: "Clear" },
          effects: {
            application: "write",
            modelUsage: "none",
            external: "none",
          },
          confirmation: "none",
          execution: "inline",
        },
      ],
    };
    expect(() => hub.publish(changedOperations)).toThrow(
      "thread_projection_provider_feature_revision_conflict",
    );
    const unavailable = feature(2);
    unavailable.capabilities.providerFeatures[0] = {
      ...unavailable.capabilities.providerFeatures[0]!,
      availability: "unavailable",
      unavailableReason: { text: "The provider removed the feature." },
    };
    expect(() => hub.publish(unavailable)).toThrow(
      "thread_projection_provider_feature_revision_conflict",
    );
    expect(() => hub.publish(feature(3, "unset", 4))).not.toThrow();
    expect(hub.snapshot?.providerFeatures[0]).toMatchObject({ revision: 3 });
    expect(hub.snapshot?.thread.threadRevision).toBe(4);
    expect(() => hub.publish(feature(4, "unset", 3))).toThrow(
      "thread_projection_thread_revision_regressed",
    );

    const operation = (actionId: string) => ({
      actionId,
      label: { text: actionId },
      effects: {
        application: "write" as const,
        modelUsage: "none" as const,
        external: "none" as const,
      },
      confirmation: "none" as const,
      execution: "inline" as const,
    });
    const withOperations = (actionIds: readonly string[]) => {
      const projection = feature(4, "unset", 4);
      projection.capabilities.providerFeatures[0] = {
        ...projection.capabilities.providerFeatures[0]!,
        operations: actionIds.map(operation),
      };
      return projection;
    };
    expect(() =>
      hub.publish(withOperations(["observe", "reconfigure"])),
    ).not.toThrow();
    expect(() => hub.publish(withOperations(["observe"]))).not.toThrow();
    expect(hub.snapshot?.capabilities.providerFeatures[0]?.operations).toEqual([
      expect.objectContaining({ actionId: "observe" }),
    ]);
    expect(() =>
      hub.publish(withOperations(["observe", "reconfigure"])),
    ).not.toThrow();
    expect(() =>
      hub.publish(withOperations(["reconfigure", "observe"])),
    ).toThrow("thread_projection_provider_feature_revision_conflict");
  });
});


describe("automatic model retry notice", () => {
  it("waits for the initial snapshot and publishes once after its baseline", async () => {
    const hub = new ThreadEventHub();
    const events: ThreadEventEnvelope[] = [];
    const external = hub.subscribe(event => events.push(event));
    const cleanup = showAutomaticModelRetryNotice(hub);
    try {
      await Promise.resolve();
      expect(events).toEqual([]);
      hub.publish({ type: "snapshot", generation: "initial", snapshot: snapshot() });
      expect(events.map(({ event }) => event.type)).toEqual(["snapshot"]);
      await Promise.resolve();
      expect(events.map(({ event }) => event.type)).toEqual(["snapshot", "notice"]);
      expect(hub.currentCheckpoint()?.notices).toMatchObject([{ tone: "info", message: { text: "Retrying in 10 seconds…" } }]);
      hub.publish({ type: "snapshot", generation: "initial", snapshot: snapshot() });
      await Promise.resolve();
      expect(events.filter(({ event }) => event.type === "notice")).toHaveLength(1);
    } finally { cleanup(); external.close(); }
  });

  it("dismisses the hub-assigned notice identity and preserves provider notices", async () => {
    const hub = new ThreadEventHub();
    hub.publish({ type: "snapshot", generation: "bound", snapshot: snapshot() });
    hub.publish({ type: "notice", generation: "bound", notice: { id: "native", tone: "warning", message: { text: "Provider warning" }, createdAt: new Date().toISOString() } });
    const provider = hub.currentCheckpoint()!.notices[0]!;
    const cleanup = showAutomaticModelRetryNotice(hub);
    await Promise.resolve();
    const retry = hub.currentCheckpoint()!.notices[1]!;
    expect(retry.id).not.toBe("automatic-model-retry");
    expect(hub.subscriberCount).toBe(0);
    cleanup();
    cleanup();
    expect(hub.currentCheckpoint()!.notices).toEqual([provider]);
  });

  it("restores the notice after replacement and fences a queued publication after Stop", async () => {
    const hub = new ThreadEventHub();
    hub.publish({ type: "snapshot", generation: "before-binding", snapshot: snapshot() });
    const cleanup = showAutomaticModelRetryNotice(hub);
    await Promise.resolve();
    const initialId = hub.currentCheckpoint()!.notices[0]!.id;
    hub.publish({ type: "snapshot", generation: "bound", snapshot: snapshot() });
    expect(hub.currentCheckpoint()!.notices).toEqual([]);
    await Promise.resolve();
    expect(hub.currentCheckpoint()!.notices).toHaveLength(1);
    expect(hub.currentCheckpoint()!.notices[0]!.id).not.toBe(initialId);
    hub.publish({ type: "snapshot", generation: "after-stop", snapshot: snapshot() });
    const watermark = hub.watermark;
    cleanup();
    await Promise.resolve();
    expect(hub.currentCheckpoint()!.notices).toEqual([]);
    expect(hub.watermark).toBe(watermark);
    hub.publish({ type: "snapshot", generation: "later", snapshot: snapshot() });
    await Promise.resolve();
    expect(hub.currentCheckpoint()!.notices).toEqual([]);
  });

  it("does not dismiss an existing provider notice with identical text", async () => {
    const hub = new ThreadEventHub();
    hub.publish({ type: "snapshot", generation: "deduplicated", snapshot: snapshot() });
    hub.publish({ type: "notice", generation: "deduplicated", notice: { id: "native", tone: "info", message: { text: "Retrying in 10 seconds…" }, createdAt: new Date().toISOString() } });
    const existing = hub.currentCheckpoint()!.notices[0]!;
    const cleanup = showAutomaticModelRetryNotice(hub);
    await Promise.resolve();
    cleanup();
    expect(hub.currentCheckpoint()!.notices).toEqual([existing]);
  });

  it("cleans up when Stop runs during notice fanout", async () => {
    const hub = new ThreadEventHub();
    hub.publish({ type: "snapshot", generation: "reentrant", snapshot: snapshot() });
    const cleanup = showAutomaticModelRetryNotice(hub);
    const external = hub.subscribe(({ event }) => { if (event.type === "notice") cleanup(); });
    await Promise.resolve();
    expect(hub.currentCheckpoint()!.notices).toEqual([]);
    external.close();
  });
});

describe("transient runtime notice lifecycle", () => {
  const notice = { id: "provider-notice", tone: "warning" as const,
    message: { text: "The provider is approaching its limit." }, createdAt: "2026-10-17T12:00:00.000Z" };
  function fixture() {
    const hub = new ThreadEventHub();
    hub.publish({ type: "snapshot", generation: "notices", snapshot: snapshot() });
    const publish = (value = notice) => hub.publish({ type: "notice", generation: "notices", notice: value });
    const dismiss = (noticeId = hub.currentCheckpoint()!.notices[0]?.id ?? "missing", generation = "notices") =>
      hub.dismissNotice({ noticeId, generation });
    return { hub, publish, dismiss };
  }

  it.each(["pi", "codex", "claude", "grok", "opencode"] as const)(
    "retains one %s notice by exact text and severity without publishing duplicates", brand => {
      const { hub, publish } = fixture();
      const initial = snapshot();
      initial.thread.backend.brand = brand;
      initial.capabilities.backend.brand = brand;
      hub.publish({ type: "snapshot", generation: "notices", snapshot: initial });
      const listener = vi.fn(); const subscription = hub.subscribe(listener);
      publish();
      const checkpoint = hub.currentCheckpoint();
      const watermark = hub.watermark; const bytes = hub.retainedBytes;
      for (let index = 0; index < 150; index++) expect(publish({ ...notice, id: `repeat-${index}`, createdAt: "2026-10-17T13:00:00.000Z" })).toBeUndefined();
      expect(hub.watermark).toBe(watermark);
      expect(hub.retainedBytes).toBe(bytes);
      expect(hub.currentCheckpoint()).toBe(checkpoint);
      expect(checkpoint!.notices).toEqual([{ ...notice, id: expect.any(String) }]);
      expect(checkpoint!.notices[0]!.id).not.toBe(notice.id);
      expect(listener).toHaveBeenCalledTimes(1);
      subscription.close();
    },
  );

  it("keeps distinct text and severity while bounding unique notices", () => {
    const { hub, publish } = fixture(); publish();
    hub.publish({ type: "notice", generation: "notices", notice: { ...notice, tone: "error" } });
    publish({ ...notice, message: { text: notice.message.text.toLowerCase() } });
    const distinct = hub.currentCheckpoint()!.notices;
    expect(distinct).toHaveLength(3);
    expect(new Set(distinct.map(value => value.id)).size).toBe(3); // Providers can reuse their ID.
    hub.dismissNotice({ generation: "notices", noticeId: distinct[1]!.id });
    expect(hub.currentCheckpoint()!.notices).toEqual([distinct[0], distinct[2]]);
    for (let index = 0; index < 100; index++) publish({ ...notice, message: { text: `Notice ${index}` } });
    expect(hub.currentCheckpoint()!.notices).toHaveLength(100);
    expect(hub.currentCheckpoint()!.notices[0]!.message.text).toBe("Notice 0");
    publish(); // Evicted content may be emitted again, just as dismissed content may.
    expect(hub.currentCheckpoint()!.notices.at(-1)).toEqual({ ...notice, id: expect.any(String) });
  });

  it("removes one occurrence from every client and preserves ordered replay/checkpoints", () => {
    const { hub, publish, dismiss } = fixture(); publish();
    const cursor = hub.eventIdAt(hub.watermark);
    const first = new NormalizedThreadStore(); const second = new NormalizedThreadStore();
    const checkpoint = hub.currentCheckpoint()!;
    first.applyCheckpoint(checkpoint); second.applyCheckpoint(checkpoint);
    const subscriptions = [hub.subscribe(event => first.apply(event)), hub.subscribe(event => second.apply(event))];
    dismiss();
    expect(first.state.notices).toEqual([]); expect(second.state.notices).toEqual([]);
    expect(hub.currentCheckpoint()!.notices).toEqual([]);
    const offline = new NormalizedThreadStore(); offline.applyCheckpoint(checkpoint);
    const replay = hub.subscribe(() => undefined, cursor);
    expect(replay.replay.map(event => event.event.type)).toEqual(["notice_dismissed"]);
    replay.replay.forEach(event => offline.apply(event));
    expect(offline.state.notices).toEqual([]);
    const fresh = new NormalizedThreadStore(); fresh.applyCheckpoint(hub.currentCheckpoint()!);
    expect(fresh.state.notices).toEqual([]);
    const watermark = hub.watermark;
    dismiss(); expect(hub.watermark).toBe(watermark);
    publish();
    expect(first.state.notices).toEqual(hub.currentCheckpoint()!.notices);
    expect(second.state.notices).toEqual(first.state.notices);
    expect(first.state.notices[0]!.id).not.toBe(checkpoint.notices[0]!.id);
    subscriptions.forEach(subscription => subscription.close()); replay.close();
  });

  it("ignores delayed dismissals after a new occurrence, generation or hub replaces the viewed notice", () => {
    const { hub, publish, dismiss } = fixture(); publish();
    const oldId = hub.currentCheckpoint()!.notices[0]!.id;
    dismiss(); publish(); // Same provider ID and text, but a fresh application occurrence.
    const current = hub.currentCheckpoint(); const watermark = hub.watermark;
    dismiss(oldId); dismiss("missing"); dismiss(current!.notices[0]!.id, "old-generation");
    expect(hub.watermark).toBe(watermark);
    expect(hub.currentCheckpoint()).toBe(current);
    expect(current!.notices[0]!.id).not.toBe(oldId);
    const replacement = fixture(); replacement.publish(); replacement.dismiss(oldId);
    expect(replacement.hub.currentCheckpoint()!.notices).toHaveLength(1);
    hub.publish({ type: "snapshot", generation: "new-generation", snapshot: snapshot() });
    expect(hub.currentCheckpoint()!.notices).toEqual([]);
    hub.publish({ type: "notice", generation: "new-generation", notice });
    dismiss(hub.currentCheckpoint()!.notices[0]!.id);
    expect(hub.currentCheckpoint()!.notices).toHaveLength(1);
  });

  it("preserves a dismissal between checkpoint capture and newer live delivery", () => {
    const { hub, publish, dismiss } = fixture(); publish();
    const queued: ThreadEventEnvelope[] = [];
    const connection = hub.subscribeFromCurrentSnapshot(event => queued.push(event));
    dismiss(); publish();
    const client = new NormalizedThreadStore(); client.applyCheckpoint(connection.checkpoint!);
    queued.forEach(event => client.apply(event));
    expect(client.state.notices).toHaveLength(1);
    expect(client.state.notices[0]!.id).not.toBe(connection.checkpoint!.notices[0]!.id);
    expect(client.state.notices).toEqual(hub.currentCheckpoint()!.notices);
    connection.close();
  });

  it("uses principal and thread scoped memory without creating hubs for missing dismissals", () => {
    const registry = new ScopedThreadEventHubRegistry();
    const scope = { tenantId: "tenant", principalId: "owner" };
    const hub = registry.thread(scope, "thread");
    hub.publish({ type: "snapshot", generation: "notices", snapshot: snapshot() });
    hub.publish({ type: "notice", generation: "notices", notice });
    const current = hub.currentCheckpoint()!;
    const request = { generation: "notices", noticeId: current.notices[0]!.id };
    registry.dismissNotice({ ...scope, principalId: "other" }, "thread", request);
    registry.dismissNotice({ ...scope, tenantId: "other" }, "thread", request);
    registry.dismissNotice(scope, "other", request);
    expect(registry.size).toBe(1);
    expect(hub.currentCheckpoint()).toBe(current);
    registry.dismissNotice(scope, "thread", request);
    expect(hub.currentCheckpoint()!.notices).toEqual([]);
  });

  it("accounts exact replay frame bytes for a projector-validated item_upsert with zero subscribers and deep-freezes it", () => {
    const projector = new ConversationProjector({
      backendInstanceId: "local-pi",
      bindingIdentity: "thread-exact-bytes",
    });
    const replaced = projector.replace(
      {
        orderedBackendTurnIds: ["turn-1"],
        turnsById: {
          "turn-1": {
            backendTurnId: "turn-1",
            status: "in_progress",
            orderedBackendItemIds: ["item-1"],
          },
        },
        itemsById: {
          "item-1": {
            backendItemId: "item-1",
            backendTurnId: "turn-1",
            semanticKind: "assistant_message",
            status: "streaming",
            sourceOrder: 0,
            markdown: { text: "hi" },
          },
        },
        runState: "running",
        activeBackendTurnId: "turn-1",
      },
      0,
    );
    const hub = new ThreadEventHub();
    const initial = snapshot();
    const turnId = replaced.orderedTurnIds[0]!;
    initial.orderedTurnIds = [...replaced.orderedTurnIds];
    initial.turnsById = { ...replaced.turnsById };
    initial.itemsById = { ...replaced.itemsById };
    initial.forksByTurnId = {
      [turnId]: {
        sourceTurnId: turnId,
        expectedTurnRevision: 0,
        available: false,
        unavailableReason: { text: "Unavailable" },
      },
    };
    hub.publish({ type: "snapshot", generation: replaced.generation, snapshot: initial });
    const beforeBytes = hub.retainedBytes;

    const applied = projector.apply({
      handleSequence: 1,
      event: {
        type: "item_updated",
        item: {
          backendItemId: "item-1",
          backendTurnId: "turn-1",
          semanticKind: "assistant_message",
          status: "streaming",
          sourceOrder: 0,
          markdown: { text: "Hello 🌍 \"quoted\"\nline 2" },
        },
      },
    });
    expect(applied.kind).toBe("events");
    if (applied.kind !== "events") throw new Error("expected events");
    const itemUpsert = applied.events.find(
      (event): event is Extract<NormalizedThreadEvent, { readonly type: "item_upsert" }> =>
        event.type === "item_upsert",
    );
    expect(itemUpsert).toBeDefined();
    expect(payload.isValidatedConversationItem(itemUpsert!.item)).toBe(true);
    expect(Object.isFrozen(itemUpsert!.item)).toBe(true);
    if (itemUpsert!.item.kind === "assistant_message") {
      expect(Object.isFrozen(itemUpsert!.item.markdown)).toBe(true);
    }

    const envelope = hub.publish(itemUpsert!)!;
    expect(hub.subscriberCount).toBe(0);
    expect(hub.retainedBytes - beforeBytes).toBe(threadEventFrame(envelope, "full").bytes);
  });

  it("rejects turn_upsert past MAXIMUM_NORMALIZED_TIMELINE_TURNS after history_prepend without invalidating checkpoints", () => {
    const hub = new ThreadEventHub();
    const initial = snapshot();
    initial.orderedTurnIds = ["turn-0"];
    initial.turnsById = {
      "turn-0": {
        id: "turn-0",
        status: "completed",
        endedBy: "agent_settled",
        revision: 0,
        orderedItemIds: [],
      },
    };
    initial.forksByTurnId = {
      "turn-0": {
        sourceTurnId: "turn-0",
        expectedTurnRevision: 0,
        available: false,
        unavailableReason: { text: "Unavailable" },
      },
    };
    hub.publish({ type: "snapshot", generation: "max-turns", snapshot: initial });

    // Fill remaining slots up to MAXIMUM_NORMALIZED_TIMELINE_TURNS via history_prepend
    // (each history page accepts up to 500 turns).
    const prependRange = (start: number, endExclusive: number) => {
      const olderTurnIds: string[] = [];
      const olderTurnsById: NormalizedThreadSnapshot["turnsById"] = {};
      const olderForksByTurnId: NormalizedThreadSnapshot["forksByTurnId"] = {};
      for (let index = start; index < endExclusive; index += 1) {
        const id = `older-${index}`;
        olderTurnIds.push(id);
        olderTurnsById[id] = {
          id,
          status: "completed",
          endedBy: "agent_settled",
          revision: 0,
          orderedItemIds: [],
        };
        olderForksByTurnId[id] = {
          sourceTurnId: id,
          expectedTurnRevision: 0,
          available: false,
          unavailableReason: { text: "Unavailable" },
        };
      }
      hub.publish({
        type: "history_prepend",
        generation: "max-turns",
        page: {
          orderedTurnIds: olderTurnIds,
          turnsById: olderTurnsById,
          itemsById: {},
          summariesByTurnId: {},
          forkSource: initial.forkSource,
          forksByTurnId: olderForksByTurnId,
        },
      });
    };
    prependRange(500, MAXIMUM_NORMALIZED_TIMELINE_TURNS);
    prependRange(1, 500);
    expect(hub.snapshot?.orderedTurnIds).toHaveLength(MAXIMUM_NORMALIZED_TIMELINE_TURNS);

    expect(() =>
      hub.publish({
        type: "turn_upsert",
        generation: "max-turns",
        turn: {
          id: "turn-overflow",
          status: "in_progress",
          revision: 0,
          orderedItemIds: [],
        },
        fork: {
          sourceTurnId: "turn-overflow",
          expectedTurnRevision: 0,
          available: false,
          unavailableReason: { text: "Unavailable" },
        },
      }),
    ).toThrow(expect.objectContaining({ code: "thread_payload_too_large" }));

    const checkpoint = hub.currentCheckpoint();
    expect(checkpoint?.snapshot.orderedTurnIds).toHaveLength(
      MAXIMUM_NORMALIZED_TIMELINE_TURNS,
    );
    expect(threadCheckpointSchema.safeParse(checkpoint).success).toBe(true);
  });
});
