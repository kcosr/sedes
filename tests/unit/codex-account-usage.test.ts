import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexAccountUsageSource } from "../../src/server/backends/codex/codex-account-usage.js";
import { CodexSharedClientFacade } from "../../src/server/backends/codex/codex-client-facade.js";
import { RetainedRuntimeLifecycle } from "../../src/server/backends/retained-runtime-lifecycle.js";
import { codexAccountUsageResult } from "../helpers/codex-account-usage.js";

const INTERVAL = 30 * 1_000;
const sources: CodexAccountUsageSource[] = [];

function fixture(residency?: RetainedRuntimeLifecycle, pendingInitialization?: CodexSharedClientFacade["pendingInitialization"]) {
  const read = vi.fn(async () => codexAccountUsageResult());
  const encoded: unknown[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const client = new CodexSharedClientFacade({
    pendingInitialization,
    ...(residency ? { residency } : {}),
    current: () => ({
      generation: 1,
      request: async (method, params, options) => {
        expect(method.method).toBe("account/rateLimits/read");
        encoded.push(method.encodeParams(params));
        signals.push(options.signal);
        return method.decodeResult(await read());
      },
      requestWithReceipt: async () => { throw new Error("Unexpected receipt"); },
    }),
    latestGeneration: () => 1,
    retireGeneration: async () => undefined,
  });
  const source = new CodexAccountUsageSource(client);
  sources.push(source);
  return { source, client, read, encoded, signals };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-14T12:00:00Z"));
});
afterEach(() => {
  for (const source of sources.splice(0)) source.close();
  vi.useRealTimers();
});

describe("Codex account usage polling", () => {
  it("starts on first readiness and polls every 30 seconds without any browser subscribers", async () => {
    const f = fixture();
    f.source.start();
    f.client.updateLifecycle({ state: "reconciling", generation: 0 });
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(f.read).not.toHaveBeenCalled();

    f.client.updateLifecycle({ state: "ready", generation: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(f.encoded).toEqual([{ excludeResetCreditDetails: true }]);
    expect(f.source.snapshot()).toEqual({
      capturedAt: Date.now(), accountId: "account-1", plan: "Pro Max", includedUsageAllowed: true,
      windows: [{ scope: { kind: "account" }, remainingPercent: 28, durationMinutes: 10_080, resetsAt: 1_800_000_000_000 }],
    });
    f.source.start();
    f.client.updateLifecycle({ state: "idle", generation: 1 });
    f.client.updateLifecycle({ state: "ready", generation: 2 });
    await vi.advanceTimersByTimeAsync(INTERVAL - 1);
    expect(f.read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.read).toHaveBeenCalledTimes(2);
  });

  it.each(["hc_consumption", "law", "finserv"] as const)(
    "reads the %s Enterprise plan through the released account usage codec",
    async (planType) => {
      const f = fixture();
      const result = codexAccountUsageResult();
      const ordinary = { ...result.rateLimits, planType };
      f.read.mockResolvedValueOnce({
        ...result,
        rateLimits: ordinary,
        rateLimitsByLimitId: { codex: ordinary },
      });

      f.source.start();
      f.client.updateLifecycle({ state: "ready", generation: 1 });
      await vi.advanceTimersByTimeAsync(0);

      expect(f.source.snapshot()).toMatchObject({
        plan: "Enterprise",
        windows: [{ scope: { kind: "account" }, remainingPercent: 28 }],
      });
    },
  );

  it("keeps only one read in flight and never polls from snapshot/subscription reads", async () => {
    const f = fixture();
    let resolve!: (result: ReturnType<typeof codexAccountUsageResult>) => void;
    f.read.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    f.client.updateLifecycle({ state: "ready", generation: 1 });
    f.source.start();
    const changed = vi.fn();
    const unsubscribe = f.source.subscribe(changed);
    f.source.snapshot();
    await vi.advanceTimersByTimeAsync(INTERVAL * 3);
    expect(f.read).toHaveBeenCalledTimes(1);
    resolve(codexAccountUsageResult());
    await vi.advanceTimersByTimeAsync(0);
    expect(changed).toHaveBeenCalledOnce();
    unsubscribe();
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(f.read).toHaveBeenCalledTimes(2);
  });

  it("wakes and reparks exactly once per scheduled read", async () => {
    const wake = vi.fn();
    const retire = vi.fn(async () => undefined);
    const residency = new RetainedRuntimeLifecycle({ wake, retire });
    await residency.retain().release(true);
    retire.mockClear();
    const f = fixture(residency);
    f.client.updateLifecycle({ state: "idle", generation: 1 });
    f.source.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(retire).toHaveBeenCalledTimes(1);
    expect(f.source.snapshot()).not.toBeNull();
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(wake).toHaveBeenCalledTimes(2);
    expect(retire).toHaveBeenCalledTimes(2);
  });

  it("shares an explicit probe with a lifecycle poll and another caller, then releases the short lease", async () => {
    const wake = vi.fn();
    const retire = vi.fn(async () => undefined);
    const residency = new RetainedRuntimeLifecycle({ wake, retire });
    await residency.retain().release(true);
    retire.mockClear();
    const f = fixture(residency);
    f.source.start();
    const leaving = new AbortController();
    const first = f.source.refresh(leaving.signal);
    const second = f.source.refresh(new AbortController().signal);
    f.client.updateLifecycle({ state: "ready", generation: 1 });
    leaving.abort();
    expect(await first).toBeNull();
    expect(await second).toMatchObject({ accountId: "account-1" });
    expect(f.read).toHaveBeenCalledOnce();
    expect(wake).toHaveBeenCalledOnce();
    expect(retire).toHaveBeenCalledOnce();
    expect(f.source.quotaSnapshot()).toEqual(f.source.snapshot());
    expect(f.source.modelKeys("gpt-5")).toBeUndefined();

    f.read.mockRejectedValueOnce(new Error("unavailable"));
    expect(await f.source.refresh(new AbortController().signal)).toBeNull();
    expect(f.source.quotaSnapshot()).toBeNull();
    expect(f.read).toHaveBeenCalledTimes(2);
  });

  it("joins an authorized pending remote reconnection and coalesces the first readiness poll", async () => {
    let connected!: () => void;
    const pending = new Promise<void>(resolve => { connected = resolve; });
    const initialize = vi.fn(() => pending);
    const f = fixture(undefined, initialize);
    f.client.updateLifecycle({ state: "reconciling", generation: 0 });
    f.source.start();
    const probe = f.source.refresh(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(initialize).toHaveBeenCalledWith({ includeScheduledReconnect: true });
    expect(f.read).not.toHaveBeenCalled();
    f.client.updateLifecycle({ state: "ready", generation: 1 });
    connected();
    expect(await probe).toMatchObject({ accountId: "account-1" });
    expect(f.read).toHaveBeenCalledOnce();
  });

  it("keeps a scheduled poll alive when its only explicit waiter cancels", async () => {
    const f = fixture();
    let resolve!: (result: ReturnType<typeof codexAccountUsageResult>) => void;
    f.read.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    f.client.updateLifecycle({ state: "ready", generation: 1 });
    f.source.start();
    await vi.advanceTimersByTimeAsync(0);
    const caller = new AbortController();
    const probe = f.source.refresh(caller.signal);
    caller.abort();
    expect(await probe).toBeNull();
    expect(f.signals[0]?.aborted).toBe(false);
    resolve(codexAccountUsageResult());
    await vi.advanceTimersByTimeAsync(0);
    expect(f.source.snapshot()?.accountId).toBe("account-1");
    expect(f.read).toHaveBeenCalledOnce();
  });

  it("clears failures and recovers on the same schedule after login or transport recovery", async () => {
    const f = fixture();
    f.client.updateLifecycle({ state: "ready", generation: 1 });
    f.source.start();
    await vi.advanceTimersByTimeAsync(0);
    f.read.mockRejectedValueOnce(new Error("chatgpt authentication required"));
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(f.source.snapshot()).toBeNull();
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(f.source.snapshot()).not.toBeNull();
    expect(f.read).toHaveBeenCalledTimes(3);
  });

  it("stops before shutdown, clears cached data and rejects a late response", async () => {
    const f = fixture();
    f.client.updateLifecycle({ state: "ready", generation: 1 });
    f.source.start();
    await vi.advanceTimersByTimeAsync(0);
    let resolve!: (result: ReturnType<typeof codexAccountUsageResult>) => void;
    f.read.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    await vi.advanceTimersByTimeAsync(INTERVAL);
    f.source.close();
    expect(f.signals.at(-1)?.aborted).toBe(true);
    expect(f.source.snapshot()).toBeNull();
    resolve(codexAccountUsageResult());
    f.source.start();
    f.client.updateLifecycle({ state: "ready", generation: 2 });
    await vi.advanceTimersByTimeAsync(INTERVAL * 3);
    expect(f.source.snapshot()).toBeNull();
    expect(f.read).toHaveBeenCalledTimes(2);
  });

  it("picks up a switched account on the next poll without retaining the previous plan or windows", async () => {
    const f = fixture();
    f.client.updateLifecycle({ state: "ready", generation: 1 });
    f.source.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.source.snapshot()).toMatchObject({ accountId: "account-1", plan: "Pro Max" });
    const next = codexAccountUsageResult();
    next.accountId = "account-2";
    next.rateLimitsByLimitId!.codex!.planType = "plus";
    next.rateLimitsByLimitId!.codex!.primary = { usedPercent: 40, windowDurationMins: 300, resetsAt: null };
    next.rateLimitsByLimitId!.codex!.secondary = null;
    f.read.mockResolvedValueOnce(next);
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(f.source.snapshot()).toEqual({
      capturedAt: Date.now(), accountId: "account-2", plan: "Plus", includedUsageAllowed: true,
      windows: [{ scope: { kind: "account" }, remainingPercent: 60, durationMinutes: 300, resetsAt: null }],
    });
  });

  it("replaces identity and windows atomically using only ordinary full snapshots", async () => {
    const f = fixture();
    f.client.updateLifecycle({ state: "ready", generation: 1 });
    f.source.start();
    await vi.advanceTimersByTimeAsync(0);
    const next = codexAccountUsageResult();
    next.accountId = null;
    next.ordinaryUsageAllowed = false;
    const ordinary = next.rateLimitsByLimitId!.codex!;
    ordinary.planType = null;
    ordinary.primary = { usedPercent: 120, windowDurationMins: null, resetsAt: null };
    ordinary.secondary = null;
    next.rateLimitsByLimitId!.other = { ...ordinary, primary: null, secondary: { usedPercent: 99, windowDurationMins: 300, resetsAt: null } };
    f.read.mockResolvedValueOnce(next);
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(f.source.snapshot()).toEqual({
      capturedAt: Date.now(), accountId: null, plan: null, includedUsageAllowed: false,
      windows: [{ scope: { kind: "account" }, remainingPercent: 0, durationMinutes: null, resetsAt: null }],
    });
    next.rateLimitsByLimitId = null;
    f.read.mockResolvedValueOnce(next);
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(f.source.snapshot()).toBeNull();
  });
});
