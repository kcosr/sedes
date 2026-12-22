import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AttachedAccountUsageSource } from "../../src/server/backends/attached-account-usage-source.js";
import { NO_BACKEND_ACCOUNT_USAGE } from "../../src/server/backends/backend-account-usage.js";

const query = { applicationThreadId: "thread" };
const interval = 300_000;
const observation = {
  observationId: "observation",
  usage: {
    capturedAt: 1, accountId: null, includedUsageAllowed: null, plan: null,
    windows: [{ scope: { kind: "account" as const }, durationMinutes: 10_080, remainingPercent: 71, resetsAt: null }],
  },
  ageMs: 2_000,
  verified: () => true,
};
function fixture() {
  const read = vi.fn(async (_attachments: readonly typeof query[], _signal: AbortSignal, _id: string | undefined, _explicit: boolean) => observation);
  const source = new AttachedAccountUsageSource({ read, modelKeys: model => [model], refreshIntervalMs: interval, reportedBy: "test" });
  const notify = vi.fn();
  source.subscribe(notify);
  let finish!: (reply: typeof observation) => void;
  const pending = new Promise<typeof observation>(resolve => { finish = resolve; });
  return { source, read, notify, pending, finish };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("on-demand quota measurements", () => {
  it("keeps a cold reading private, never starts periodic polling, and allows an immediate first attachment poll", async () => {
    const { source, read, notify } = fixture();
    const usage = await source.refresh(new AbortController().signal);
    expect(read).toHaveBeenCalledWith([], expect.any(AbortSignal), undefined, true);
    expect(usage).toMatchObject({ eligibleThreadIds: [], capturedAt: Date.now() - observation.ageMs });
    expect(source.quotaSnapshot()).toEqual(usage);
    expect(source.snapshot()).toBeNull();
    expect(notify).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(interval * 2);
    expect(read).toHaveBeenCalledOnce();

    await source.refresh(new AbortController().signal);
    const release = source.retain(query);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenLastCalledWith([query], expect.any(AbortSignal), undefined, false);
    expect(source.snapshot()?.eligibleThreadIds).toEqual(["thread"]);
    expect(source.quotaSnapshot()).toEqual(source.snapshot());
    release();
    expect(source.quotaSnapshot()?.eligibleThreadIds).toEqual([]);
    expect(source.snapshot()).toBeNull();

    read.mockRejectedValueOnce(new Error("offline"));
    expect(await source.refresh(new AbortController().signal)).toBeNull();
    expect(source.quotaSnapshot()).toBeNull();
    source.close();
  });

  it("coalesces explicit probes and prevents a detached thread from inheriting a late response", async () => {
    const { source, read, pending, finish } = fixture();
    const release = source.retain(query);
    read.mockReturnValueOnce(pending);
    const a = new AbortController();
    const first = source.refresh(a.signal);
    const second = source.refresh(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledOnce();
    release();
    a.abort();
    expect(await first).toBeNull();
    expect(read.mock.calls[0]![1].aborted).toBe(false);
    finish(observation);
    expect(await second).toMatchObject({ eligibleThreadIds: [] });
    expect(source.snapshot()).toBeNull();
    await vi.advanceTimersByTimeAsync(interval * 2);
    expect(read).toHaveBeenCalledOnce();
    source.close();
  });

  it("retries a failed passive poll once as a shared profile read after the last session detaches", async () => {
    const { source, read, pending, finish } = fixture();
    read.mockImplementationOnce(async () => {
      await pending;
      throw new Error("detached");
    });
    const release = source.retain(query);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledWith([query], expect.any(AbortSignal), undefined, false);
    const first = source.refresh(new AbortController().signal);
    const second = source.refresh(new AbortController().signal);
    release();
    finish(observation);
    expect(await Promise.all([first, second])).toMatchObject([{ eligibleThreadIds: [] }, { eligibleThreadIds: [] }]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenLastCalledWith([], expect.any(AbortSignal), undefined, true);
    expect(source.snapshot()).toBeNull();
    source.close();
  });

  it("does not join a cancelled probe while the provider drains it", async () => {
    const { source, read, pending, finish } = fixture();
    read.mockReturnValueOnce(pending);
    const caller = new AbortController();
    const first = source.refresh(caller.signal);
    await vi.advanceTimersByTimeAsync(0);
    caller.abort();
    const second = source.refresh(new AbortController().signal);
    expect(await first).toBeNull();
    expect(await second).toMatchObject({ eligibleThreadIds: [] });
    finish({ ...observation, usage: { ...observation.usage, windows: [] } });
    await vi.advanceTimersByTimeAsync(0);
    expect(source.quotaSnapshot()?.windows).toEqual(observation.usage.windows);
    expect(read).toHaveBeenCalledTimes(2);
    source.close();
  });

  it("preempts membership-only reads and ignores their late result", async () => {
    const { source, read, pending, finish } = fixture();
    source.retain(query);
    await vi.advanceTimersByTimeAsync(0);
    read.mockReturnValueOnce(pending);
    source.retain({ applicationThreadId: "another" });
    await vi.advanceTimersByTimeAsync(1);
    expect(read.mock.calls[1]![2]).toBe(observation.observationId);
    read.mockResolvedValueOnce({ ...observation, observationId: "switched", verified: () => false });
    const result = await source.refresh(new AbortController().signal);
    expect(read.mock.calls[1]![1].aborted).toBe(true);
    expect(result?.eligibleThreadIds).toEqual([]);
    finish(observation);
    await vi.advanceTimersByTimeAsync(0);
    expect(source.snapshot()).toBeNull();
    expect(read).toHaveBeenCalledTimes(3);
    source.close();
  });

  it("does not start a queued wake after the caller cancels", async () => {
    const { source, read } = fixture();
    const caller = new AbortController();
    const result = source.refresh(caller.signal);
    caller.abort();
    expect(await result).toBeNull();
    expect(read).not.toHaveBeenCalled();
    source.close();
  });

  it.each(["abort", "close"])("cancels an unneeded probe on %s and fences late publication", async reason => {
    const { source, read, pending, finish } = fixture();
    const caller = new AbortController();
    read.mockReturnValueOnce(pending);
    const result = source.refresh(caller.signal);
    await vi.advanceTimersByTimeAsync(0);
    if (reason === "abort") caller.abort();
    else source.close();
    expect(await result).toBeNull();
    expect(read.mock.calls[0]![1].aborted).toBe(true);
    finish(observation);
    await vi.advanceTimersByTimeAsync(0);
    expect(source.quotaSnapshot()).toBeNull();
    source.close();
    expect(await source.refresh(new AbortController().signal)).toBeNull();
    expect(read).toHaveBeenCalledOnce();
  });

  it("does no work when unsupported", async () => {
    expect(NO_BACKEND_ACCOUNT_USAGE.supported).toBe(false);
    expect(NO_BACKEND_ACCOUNT_USAGE.quotaSnapshot()).toBeNull();
    expect(await NO_BACKEND_ACCOUNT_USAGE.refresh(new AbortController().signal)).toBeNull();
    expect(NO_BACKEND_ACCOUNT_USAGE.modelKeys("model")).toEqual([]);
  });
});
