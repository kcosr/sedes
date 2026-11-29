import {
  MAXIMUM_TURN_SUMMARY_BODY_BATCH,
  turnSummaryDescriptor,
  type ReadTurnSummaryBodiesRequest,
  type ReadTurnSummaryBodiesResult,
  type TurnSummaryChange,
  type TurnSummaryDescriptor,
} from "../../shared/protocol/turn-summaries.js";
import type { NormalizedThreadSnapshot } from "../../shared/protocol/conversation.js";
import { serializedUtf8Bytes } from "../../shared/protocol/payload.js";

type ReadBodies = (turns: ReadTurnSummaryBodiesRequest["turns"], signal: AbortSignal) => Promise<ReadTurnSummaryBodiesResult>;
type Body = { revision: number; text: string; bytes: number; pins: number };
type Waiter = { resolve: (text: string) => void; reject: (error: unknown) => void; detach: () => void };
type Demand = { turnId: string; revision: number; waiters: Set<Waiter> };
type Seek = { references: number; ready: boolean };

const cancelled = () => new DOMException("Summary demand was cancelled.", "AbortError");
const bodyLimit = 1024 * 1024;

/** Body retention and HTTP evidence are private to one authenticated thread store. */
export class ThreadTurnSummaries {
  readonly #visible = new Map<string, number>();
  readonly #seeks = new Map<string, Seek>();
  readonly #side = new Map<string, TurnSummaryDescriptor>();
  readonly #live = new Map<string, number>();
  readonly #bodies = new Map<string, Body>();
  readonly #lru = new Set<string>();
  readonly #demand = new Map<string, Demand>();
  readonly #listeners = new Set<() => void>();
  #unreferencedBytes = 0;
  #storedBytes = 0;
  #version = 0;
  #epoch = 0;
  #authoritative = false;
  #disposed = false;
  #timer?: ReturnType<typeof setTimeout>;
  #batch?: AbortController;

  constructor(
    private readonly snapshot: () => Pick<NormalizedThreadSnapshot, "turnsById" | "summariesByTurnId"> | undefined,
    private readonly fetchBodies: ReadBodies,
    private readonly maximumBytes = bodyLimit,
  ) {}

  getVersion = () => this.#version;
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };
  get continuityEpoch() { return this.#epoch; }
  get retainedBytes() { return this.#storedBytes; }

  #notify() {
    this.#version++;
    for (const listener of this.#listeners) listener();
  }

  #inWindow(id: string) {
    const snapshot = this.snapshot();
    return !!snapshot && Object.hasOwn(snapshot.turnsById, id);
  }

  #streamDescriptor(id: string) {
    const map = this.snapshot()?.summariesByTurnId;
    return map && Object.hasOwn(map, id) ? map[id] : undefined;
  }

  getDescriptor(id: string): TurnSummaryDescriptor | undefined {
    const stream = this.#streamDescriptor(id);
    const other = this.#side.get(id);
    return other && other.revision > (stream?.revision ?? 0) ? other : stream;
  }

  getBody(id: string, revision: number): string | undefined {
    const body = this.#bodies.get(id);
    return body?.revision === revision ? body.text : undefined;
  }

  isLive(id: string, revision: number) { return this.#live.get(id) === revision; }

  retainVisible(id: string): () => void {
    this.#visible.set(id, (this.#visible.get(id) ?? 0) + 1);
    return () => {
      const count = this.#visible.get(id) ?? 0;
      if (count > 1) this.#visible.set(id, count - 1);
      else this.#visible.delete(id);
    };
  }

  retainSeek(id: string): () => void {
    const seek = this.#seeks.get(id) ?? { references: 0, ready: false };
    seek.references++;
    this.#seeks.set(id, seek);
    return () => {
      if (--seek.references > 0) return;
      this.#seeks.delete(id);
      if (!this.#inWindow(id)) this.#forget(id);
    };
  }

  seekIdentity(id: string): object | undefined { return this.#seeks.get(id); }

  seekReady(id: string) { return this.#seeks.get(id)?.ready === true; }

  acceptSeek(id: string, value: TurnSummaryDescriptor | undefined) {
    const seek = this.#seeks.get(id);
    if (!seek) return;
    seek.ready = true;
    if (value) this.#acceptSide(id, value);
    this.#reconcile(id);
    this.#notify();
  }

  #acceptSide(id: string, descriptor: TurnSummaryDescriptor) {
    if (descriptor.revision > (this.getDescriptor(id)?.revision ?? 0)) this.#side.set(id, descriptor);
  }

  setAuthority(value: boolean) {
    if (this.#authoritative === value) return;
    this.#authoritative = value;
    if (!value) this.#cancelReads();
  }

  /** A transport checkpoint or a replacement after a cursor gap supersedes pending HTTP evidence. */
  resetContinuity() {
    this.#epoch++;
    this.#side.clear();
    this.#live.clear();
    for (const seek of this.#seeks.values()) seek.ready = false;
    this.#cancelReads();
    this.#notify();
  }

  acceptBaseline() {
    this.#live.clear();
    for (const id of new Set([...this.#side.keys(), ...this.#bodies.keys(), ...this.#demand.keys()])) {
      if (!this.#inWindow(id) && !this.#seeks.has(id)) this.#forget(id);
      else if (this.#inWindow(id) || this.seekReady(id)) this.#reconcile(id);
    }
    this.#notify();
  }

  acceptWindowTurns(ids: readonly string[]) {
    for (const id of ids) this.#reconcile(id);
    this.#notify();
  }

  acceptChange(change: TurnSummaryChange, live: boolean) {
    const id = change.turnId;
    const inWindow = this.#inWindow(id);
    if (!inWindow && !this.#seeks.has(id)) return;
    const alreadyKnown = this.#side.get(id)?.revision === change.revision;
    if (!inWindow) this.#acceptSide(id, turnSummaryDescriptor(change));
    const presented = this.getDescriptor(id);
    if (presented?.revision !== change.revision) return;
    // A matching frame can fill an HTTP-learned revision, without a new transition.
    const wasDisplayed = Boolean(this.#bodies.get(id)?.pins);
    this.#reconcile(id);
    if (live && !alreadyKnown) this.#live.set(id, change.revision);
    else this.#live.delete(id);
    const demand = this.#demand.get(id);
    if (change.available && (this.#visible.has(id) || demand || wasDisplayed)) {
      this.#storeBody(id, change.revision, change.text, "cached");
      if (demand?.revision === change.revision) this.#finish(demand, { text: change.text });
    }
    this.#notify();
  }

  #reconcile(id: string) {
    const stream = this.#streamDescriptor(id);
    const side = this.#side.get(id);
    if (stream && side && side.revision <= stream.revision) this.#side.delete(id);
    const current = this.getDescriptor(id);
    const body = this.#bodies.get(id);
    if (body && (!current?.available || body.revision !== current.revision)) this.#removeBody(id);
    const demand = this.#demand.get(id);
    if (demand && (!current?.available || demand.revision !== current.revision)) this.#finish(demand, { error: cancelled() });
    if (this.#live.get(id) !== current?.revision) this.#live.delete(id);
  }

  #forget(id: string) {
    this.#side.delete(id);
    this.#live.delete(id);
    this.#removeBody(id);
    const demand = this.#demand.get(id);
    if (demand) this.#finish(demand, { error: cancelled() });
  }

  #removeBody(id: string) {
    const body = this.#bodies.get(id);
    if (!body) return;
    this.#storedBytes -= body.bytes;
    if (this.#lru.delete(id)) this.#unreferencedBytes -= body.bytes;
    this.#bodies.delete(id);
  }

  #touch(id: string, body: Body) {
    if (body.pins) return;
    if (!this.#lru.delete(id)) this.#unreferencedBytes += body.bytes;
    this.#lru.add(id);
    while (this.#unreferencedBytes > this.maximumBytes) {
      const oldest = this.#lru.values().next().value;
      if (oldest === undefined) break;
      this.#removeBody(oldest);
    }
  }

  #storeBody(id: string, revision: number, text: string, retention: "cached" | "pinned") {
    let body = this.#bodies.get(id);
    if (body?.revision !== revision) {
      this.#removeBody(id);
      body = { revision, text, bytes: serializedUtf8Bytes({ turnId: id, revision, text }), pins: 0 };
      this.#storedBytes += body.bytes;
      this.#bodies.set(id, body);
    }
    if (retention === "pinned") {
      if (this.#lru.delete(id)) this.#unreferencedBytes -= body.bytes;
      body.pins++;
    } else {
      this.#touch(id, body);
    }
    return body;
  }

  retainBody(id: string, revision: number, text: string): () => void {
    const descriptor = this.getDescriptor(id);
    if (!descriptor?.available || descriptor.revision !== revision || this.#disposed) return () => {};
    const body = this.#storeBody(id, revision, text, "pinned");
    return () => {
      body.pins--;
      if (this.#bodies.get(id) === body && !body.pins) this.#touch(id, body);
    };
  }

  #canRead(id: string, revision: number) {
    const descriptor = this.getDescriptor(id);
    return this.#authoritative && !this.#disposed && (this.#inWindow(id) || this.seekReady(id)) &&
      descriptor?.available && descriptor.revision === revision;
  }

  readBody(id: string, revision: number, signal: AbortSignal): Promise<string> {
    if (signal.aborted || !this.#canRead(id, revision)) return Promise.reject(cancelled());
    const body = this.#bodies.get(id);
    if (body?.revision === revision) {
      this.#touch(id, body);
      return Promise.resolve(body.text);
    }
    const prior = this.#demand.get(id);
    if (prior && prior.revision !== revision) this.#finish(prior, { error: cancelled() });
    const demand = this.#demand.get(id) ?? { turnId: id, revision, waiters: new Set<Waiter>() };
    this.#demand.set(id, demand);
    const result = new Promise<string>((resolve, reject) => {
      const abort = () => {
        demand.waiters.delete(waiter);
        if (!demand.waiters.size && this.#demand.get(id) === demand) this.#demand.delete(id);
        reject(cancelled());
      };
      const waiter = { resolve, reject, detach: () => signal.removeEventListener("abort", abort) };
      demand.waiters.add(waiter);
      signal.addEventListener("abort", abort, { once: true });
    });
    this.#schedule();
    return result;
  }

  #finish(demand: Demand, outcome: { text: string } | { error: unknown }) {
    if (this.#demand.get(demand.turnId) === demand) this.#demand.delete(demand.turnId);
    for (const waiter of demand.waiters) {
      waiter.detach();
      if ("text" in outcome) waiter.resolve(outcome.text);
      else waiter.reject(outcome.error);
    }
    demand.waiters.clear();
  }

  #schedule() {
    if (!this.#disposed && !this.#batch && this.#timer === undefined && this.#demand.size) {
      this.#timer = setTimeout(() => { this.#timer = undefined; void this.#flush(); }, 0);
    }
  }

  async #flush() {
    const batch = [...this.#demand.values()].slice(0, MAXIMUM_TURN_SUMMARY_BODY_BATCH);
    if (!batch.length) return;
    const controller = new AbortController();
    this.#batch = controller;
    try {
      const { results } = await this.fetchBodies(batch.map(({ turnId, revision }) => ({turnId, revision})), controller.signal);
      if (controller.signal.aborted) return;
      let descriptorsChanged = false;
      for (const [index, result] of results.entries()) {
        const { turnId, revision } = batch[index]!;
        const demand = this.#demand.get(turnId);
        if (demand?.revision !== revision) continue;
        if (!this.#canRead(turnId, revision)) { this.#finish(demand, { error: cancelled() }); continue; }
        if (result.status === "found") {
          this.#storeBody(turnId, revision, result.text, "cached");
          this.#finish(demand, { text: result.text });
        } else if (result.current.revision > revision) {
          this.#acceptSide(turnId, result.current);
          this.#reconcile(turnId);
          descriptorsChanged = true;
        } else {
          this.#finish(demand, { error: new Error("The summary changed while loading.") });
        }
      }
      if (descriptorsChanged) this.#notify();
    } catch (error) {
      for (const demand of batch) this.#finish(demand, { error });
    } finally {
      if (this.#batch === controller) this.#batch = undefined;
      this.#schedule();
    }
  }

  #cancelReads() {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#batch?.abort();
    this.#batch = undefined;
    for (const demand of this.#demand.values()) this.#finish(demand, { error: cancelled() });
  }

  dispose() {
    this.#disposed = true;
    this.#cancelReads();
    this.#bodies.clear();
    this.#lru.clear();
    this.#unreferencedBytes = 0;
    this.#storedBytes = 0;
    this.#visible.clear();
    this.#seeks.clear();
    this.#side.clear();
    this.#live.clear();
    this.#listeners.clear();
  }
}
