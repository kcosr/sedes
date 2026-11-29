import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationTurn } from "../../shared/protocol/conversation.js";
import type { ReadTurnSummaryBodiesRequest, ReadTurnSummaryBodiesResult, TurnSummaryDescriptor } from "../../shared/protocol/turn-summaries.js";
import { ThreadTurnSummaries } from "./ThreadTurnSummaries.js";

const available = (revision: number) => ({ revision, available: true as const, origin: "automatic" as const });
const cleared = (revision: number) => ({ revision, available: false as const, origin: "automatic" as const });
function deferredResponse() {
  let resolve!: (response: ReadTurnSummaryBodiesResult) => void;
  const promise = new Promise<ReadTurnSummaryBodiesResult>(accept => { resolve = accept; });
  return { promise, resolve };
}

function setup(count: number, limit?: number) {
  const ids = Array.from({ length: count }, (_, i) => `t${i}`);
  const summariesByTurnId: Record<string, TurnSummaryDescriptor> = Object.fromEntries(ids.map(id => [id, available(1)]));
  const turnsById: Record<string, ConversationTurn> = Object.fromEntries(ids.map(id =>
    [id, { id, revision: 0, status: "completed", orderedItemIds: [], endedBy: "agent_settled" }]));
  const read = vi.fn(async (turns: ReadTurnSummaryBodiesRequest["turns"], _signal: AbortSignal): Promise<ReadTurnSummaryBodiesResult> =>
    ({results: turns.map(turn => ({ ...turn, status: "found", text: turn.turnId }))}));
  const cache = new ThreadTurnSummaries(() => ({ turnsById, summariesByTurnId }), read, limit);
  cache.setAuthority(true);
  return { cache, read, ids, summariesByTurnId };
}
describe("thread summary body delivery", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("coalesces visible demand across consumers, serializes batches of twelve, and drops departed demand", async () => {
    const {cache, read, ids} = setup(16);
    const controller = new AbortController();
    const results = ids.slice(0, 15).map(id => cache.readBody(id, 1, controller.signal));
    const duplicate = cache.readBody(ids[0]!, 1, controller.signal);
    const leaving = new AbortController();
    const cancelled = expect(cache.readBody(ids[15]!, 1, leaving.signal)).rejects.toHaveProperty("name", "AbortError");
    leaving.abort();
    const first = deferredResponse();
    read.mockImplementationOnce(() => first.promise);
    await vi.runAllTimersAsync();
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]![0].map(t => t.turnId)).toEqual(ids.slice(0, 12));
    first.resolve({results: ids.slice(0, 12).map(turnId => ({status:"found",revision:1,text:turnId,turnId}))});
    await vi.runAllTimersAsync();
    expect(read.mock.calls[1]![0].map(t => t.turnId)).toEqual(ids.slice(12, 15));
    await expect(Promise.all(results)).resolves.toEqual(ids.slice(0, 15));
    await expect(duplicate).resolves.toBe("t0");
    await cancelled;
    await expect(cache.readBody("t0", 1, controller.signal)).resolves.toBe("t0");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("uses the active batch when a consumer leaves and another requests the same revision", async () => {
    const { cache, read } = setup(1);
    const pending = deferredResponse();
    read.mockImplementationOnce(() => pending.promise);
    const first = new AbortController();
    const cancelled = expect(cache.readBody("t0", 1, first.signal)).rejects.toHaveProperty("name", "AbortError");
    await vi.runAllTimersAsync();
    first.abort();
    const second = cache.readBody("t0", 1, new AbortController().signal);
    pending.resolve({ results: [{ turnId: "t0", revision: 1, status: "found", text: "current" }] });
    await vi.runAllTimersAsync();
    await cancelled;
    await expect(second).resolves.toBe("current");
    expect(read).toHaveBeenCalledOnce();
  });

  it("keeps a newer HTTP descriptor through an earlier stream delta and fills an equal revision without animation", async () => {
    const {cache, read, summariesByTurnId} = setup(1);
    const id = "t0";
    cache.retainVisible(id);
    read.mockResolvedValueOnce({results:[{status:"stale",turnId:id,revision:1,current:available(4)}]});
    const changed = expect(cache.readBody(id, 1, new AbortController().signal)).rejects.toHaveProperty("name", "AbortError");
    await vi.runAllTimersAsync();
    await changed;
    summariesByTurnId[id] = available(3);
    cache.acceptChange({turnId:id,...available(3),text:"older"}, true);
    expect(cache.getDescriptor(id)).toEqual(available(4));
    expect(cache.getBody(id,3)).toBeUndefined();
    summariesByTurnId[id] = available(4);
    cache.acceptChange({turnId:id,...available(4),text:"current"}, true);
    expect(cache.getBody(id,4)).toBe("current");
    expect(cache.isLive(id,4)).toBe(false);
    expect(cache.continuityEpoch).toBe(0);
  });

  it("cancels superseded reads and publishes the complete batch of newer descriptors once", async () => {
    const { cache, read } = setup(2);
    const first = available(2);
    const second = cleared(3);
    read.mockResolvedValueOnce({ results: [
      { turnId: "t0", revision: 1, status: "stale", current: first },
      { turnId: "t1", revision: 1, status: "stale", current: second },
    ] });
    const observe = vi.fn(() => [cache.getDescriptor("t0"), cache.getDescriptor("t1")]);
    cache.subscribe(observe);
    const signal = new AbortController().signal;
    const pending = ["t0", "t1"].map(id => expect(cache.readBody(id, 1, signal)).rejects.toHaveProperty("name", "AbortError"));
    await vi.runAllTimersAsync();
    await Promise.all(pending);
    expect(observe).toHaveBeenCalledOnce();
    expect(observe.mock.results[0]!.value).toEqual([first, second]);
    const replacement = cache.readBody("t0", 2, signal);
    await vi.runAllTimersAsync();
    await expect(replacement).resolves.toBe("t0");
    expect(read.mock.calls[1]![0]).toEqual([{ turnId: "t0", revision: 2 }]);
  });

  it("drops a delayed body after clear and refuses reads while authority is lost", async () => {
    const {cache, read, summariesByTurnId} = setup(1);
    const pending = deferredResponse();
    read.mockImplementationOnce(() => pending.promise);
    const rejected = expect(cache.readBody("t0", 1, new AbortController().signal)).rejects.toHaveProperty("name","AbortError");
    await vi.runAllTimersAsync();
    summariesByTurnId.t0 = cleared(2);
    cache.acceptChange({turnId:"t0",...cleared(2)}, true);
    pending.resolve({results:[{turnId:"t0",revision:1,status:"found",text:"retired"}]});
    await rejected;
    expect(cache.getBody("t0",1)).toBeUndefined();
    cache.setAuthority(false);
    await expect(cache.readBody("t0",1,new AbortController().signal)).rejects.toHaveProperty("name","AbortError");
    await vi.runAllTimersAsync();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("bounds unreferenced bodies while sharing mounted display pins across consumers", async () => {
    const {cache, read, ids} = setup(6, 65);
    const signal = new AbortController().signal;
    const first = cache.readBody("t0",1,signal);
    await vi.runAllTimersAsync();
    const text = await first;
    const row = cache.retainBody("t0",1,text);
    const mirror = cache.retainBody("t0",1,text);
    row();
    const rest = Promise.all(ids.slice(1).map(id => cache.readBody(id,1,signal)));
    await vi.runAllTimersAsync();
    await rest;
    expect(cache.getBody("t0",1)).toBe("t0");
    expect(cache.getBody("t1",1)).toBeUndefined();
    expect(cache.retainedBytes).toBeGreaterThan(65);
    mirror();
    expect(cache.retainedBytes).toBeLessThanOrEqual(65);
    expect(cache.getBody("t0",1)).toBe("t0");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("preserves warm bodies when pinning a newly displayed body directly", async () => {
    const { cache } = setup(2, 65);
    const first = cache.readBody("t0", 1, new AbortController().signal);
    await vi.runAllTimersAsync();
    await first;
    const release = cache.retainBody("t1", 1, "displayed");
    expect(cache.getBody("t0", 1)).toBe("t0");
    expect(cache.getBody("t1", 1)).toBe("displayed");
    expect(cache.retainedBytes).toBeGreaterThan(65);
    release();
    expect(cache.getBody("t0", 1)).toBeUndefined();
    expect(cache.getBody("t1", 1)).toBe("displayed");
    expect(cache.retainedBytes).toBeLessThanOrEqual(65);
  });

  it("folds intervening private seek revisions and freezes reads until its recovery seek succeeds", async () => {
    const {cache, read} = setup(0);
    const release = cache.retainSeek("history");
    cache.acceptChange({turnId:"history",...cleared(2)}, true);
    cache.acceptSeek("history",available(1));
    expect(cache.getDescriptor("history")).toEqual(cleared(2));
    cache.acceptBaseline();
    expect(cache.getDescriptor("history")).toEqual(cleared(2));
    cache.resetContinuity();
    expect(cache.seekReady("history")).toBe(false);
    cache.acceptChange({turnId:"history",...available(3),text:"new"}, false);
    await expect(cache.readBody("history",3,new AbortController().signal)).rejects.toHaveProperty("name","AbortError");
    cache.acceptSeek("history",available(3));
    const body = cache.readBody("history",3,new AbortController().signal);
    await vi.runAllTimersAsync();
    await expect(body).resolves.toBe("history");
    release();
    expect(cache.getDescriptor("history")).toBeUndefined();
    expect(cache.retainedBytes).toBe(0);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
