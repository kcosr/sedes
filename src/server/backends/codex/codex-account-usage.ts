import type { BackendAccountUsage } from "../../../shared/protocol/account-usage.js";
import { withAbort } from "../../runtime/with-abort.js";
import { AccountUsageRefresh, type BackendAccountUsageSource } from "../backend-account-usage.js";
import {
  defineCodexAppServerMethod,
  type OfficialCodexClientRequestResult,
} from "../../provider-protocol/bindings/codex-app-server/codex-app-server-binding.js";
import type { CodexSharedClientFacade } from "./codex-client-facade.js";

const POLL_INTERVAL_MS = 30 * 1_000;
const REQUEST_TIMEOUT_MS = 30_000;

const rateLimitsRead = defineCodexAppServerMethod({
  method: "account/rateLimits/read",
  refineParams: () => ({ excludeResetCreditDetails: true }),
  refineResult: value => value,
});

/** One observation per backend, independent of thread and browser lifetimes. */
export class CodexAccountUsageSource implements BackendAccountUsageSource {
  readonly supported = true;
  readonly #listeners = new Set<() => void>();
  readonly #lifetime = new AbortController();
  readonly #measurements = new AccountUsageRefresh(signal => this.#read(AbortSignal.any([signal, this.#lifetime.signal])));
  #snapshot: BackendAccountUsage | null = null;
  #unsubscribeLifecycle: (() => void) | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(readonly client: CodexSharedClientFacade) {}

  snapshot(): BackendAccountUsage | null { return this.#snapshot; }

  quotaSnapshot(): BackendAccountUsage | null { return this.#snapshot; }

  modelKeys(_model: string | undefined): undefined { return undefined; }

  async refresh(signal: AbortSignal): Promise<BackendAccountUsage | null> {
    return this.#lifetime.signal.aborted ? null : this.#measurements.refresh(signal);
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  start(): void {
    if (this.#lifetime.signal.aborted || this.#unsubscribeLifecycle) return;
    this.#unsubscribeLifecycle = this.client.subscribeLifecycle(({ state }) => {
      // A remote start returns before attachment. Begin once it is usable;
      // subsequent wakes/reconnections must not trigger additional reads.
      if (this.#lifetime.signal.aborted || this.#timer || (state !== "ready" && state !== "idle")) return;
      this.#timer = setInterval(() => { this.#measurements.poll(); }, POLL_INTERVAL_MS);
      this.#timer.unref();
      this.#measurements.poll();
    });
  }

  close(): void {
    if (this.#lifetime.signal.aborted) return;
    this.#lifetime.abort();
    this.#measurements.close();
    clearInterval(this.#timer);
    this.#timer = undefined;
    this.#unsubscribeLifecycle?.();
    this.#unsubscribeLifecycle = undefined;
    this.#publish(null);
  }

  async #read(signal: AbortSignal): Promise<BackendAccountUsage | null> {
    let snapshot: BackendAccountUsage | null = null;
    try {
      // A remote module can be admitted before its first connection completes.
      // Join one normal startup/reconnect attempt without advancing its retry clock.
      const { state } = this.client.lifecycleSnapshot();
      if (state === "starting" || state === "reconciling") {
        const pending = this.client.pendingInitialization?.({ includeScheduledReconnect: true });
        if (pending) await withAbort(pending, signal);
        signal.throwIfAborted();
      }
      // The shared facade already takes a short residency lease: a parked
      // runtime wakes for this single read and can park again afterward.
      const result = await this.client.request(rateLimitsRead, {}, {
        timeoutMilliseconds: REQUEST_TIMEOUT_MS,
        signal,
      });
      snapshot = normalizeAccountUsage(result, Date.now());
    } catch {
      // Unsupported auth, unavailable runtimes, and failed reads all hide the
      // indicator. Keep the fixed schedule so a later login can recover.
    }
    // Stop may finish while the provider's response is in flight. This source
    // belongs to one module lifetime and cannot be restarted after close.
    if (signal.aborted) return null;
    this.#publish(snapshot);
    return snapshot;
  }

  #publish(snapshot: BackendAccountUsage | null): void {
    if (snapshot === null && this.#snapshot === null) return;
    this.#snapshot = snapshot;
    for (const listener of [...this.#listeners]) {
      try { listener(); }
      catch { /* Presentation listeners cannot change provider lifecycle. */ }
    }
  }
}

function normalizeAccountUsage(
  result: OfficialCodexClientRequestResult<"account/rateLimits/read">,
  capturedAt: number,
): BackendAccountUsage | null {
  // Other buckets can describe unrelated model quotas. The legacy single
  // bucket can fall back to one of those, so it is deliberately not used.
  const ordinary = result.rateLimitsByLimitId?.codex;
  if (!ordinary) return null;
  const windows = [ordinary.primary, ordinary.secondary].flatMap(window => {
    if (!window || !Number.isFinite(window.usedPercent)) return [];
    const duration = window.windowDurationMins;
    const reset = window.resetsAt === null ? null : window.resetsAt * 1_000;
    return [{
      scope: { kind: "account" as const },
      remainingPercent: 100 - Math.max(0, Math.min(100, window.usedPercent)),
      durationMinutes: duration !== null && Number.isSafeInteger(duration) && duration > 0 ? duration : null,
      resetsAt: reset !== null && Number.isSafeInteger(reset) && reset >= 0 && reset <= 8_640_000_000_000_000 ? reset : null,
    }];
  });
  if (!windows.length) return null;
  return {
    capturedAt,
    accountId: result.accountId && result.accountId.length <= 512 ? result.accountId : null,
    plan: planLabel(ordinary.planType),
    includedUsageAllowed: result.ordinaryUsageAllowed,
    windows,
  };
}

function planLabel(plan: string | null): string | null {
  if (plan === null || plan === "unknown") return null;
  if (plan === "hc_consumption" || plan === "law" || plan === "finserv") return "Enterprise";
  if (plan === "promax") return "Pro Max";
  if (plan === "prolite") return "Pro Lite";
  return plan.split("_").map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}
