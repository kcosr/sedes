import type { BackendAccountUsage } from "../../shared/protocol/account-usage.js";
import { withAbort } from "../runtime/with-abort.js";

/** Backend-owned process-local observation. Only refresh can initiate provider work. */
export interface BackendAccountUsageSource {
  readonly supported: boolean;
  /** Browser projection. Omit readings with no verified thread on a thread-scoped source. */
  snapshot(): BackendAccountUsage | null;
  /** Private backend observation. Empty eligibility means no verified thread, never all threads. */
  quotaSnapshot(): BackendAccountUsage | null;
  /** Attempt a fresh provider read, sharing any in-flight measurement. Never substitute a stale result. */
  refresh(signal: AbortSignal): Promise<BackendAccountUsage | null>;
  /** Ordered preferred keys, undefined for account-wide, [] for an unmatched model family. */
  modelKeys(model: string | undefined): readonly string[] | undefined;
  subscribe(listener: () => void): () => void;
  /** Idempotently cancel background reads before operator shutdown begins. */
  close(): void;
}

/** Explicit disposition for backends without a native account-quota reader. */
export const NO_BACKEND_ACCOUNT_USAGE: BackendAccountUsageSource = Object.freeze({
  supported: false,
  snapshot: () => null,
  quotaSnapshot: () => null,
  refresh: async () => null,
  modelKeys: () => [],
  subscribe: () => () => undefined,
  close: () => undefined,
});

interface Measurement {
  controller: AbortController;
  readonly explicit: boolean;
  polling: boolean;
  callers: number;
  result: Promise<BackendAccountUsage | null>;
}

/** One native measurement per runtime. A caller leaving cancels only its own
 * wait unless nobody (including the background poller) still needs the result. */
export class AccountUsageRefresh {
  #pending?: Measurement;

  constructor(
    private readonly read: (signal: AbortSignal, explicit: boolean) => Promise<BackendAccountUsage | null>,
    private readonly onSettled?: () => void,
  ) {}

  get pending(): boolean { return !!this.#pending; }

  get pendingPoll(): boolean { return this.#pending?.explicit === false; }

  poll(): void {
    this.#request(false).polling = true;
  }

  async refresh(signal: AbortSignal): Promise<BackendAccountUsage | null> {
    if (signal.aborted) return null;
    const request = this.#request(true);
    request.callers++;
    // Cancellation must reach the provider before a queued wake is allowed to run.
    const release = () => {
      request.callers--;
      if (this.#pending === request && !request.polling && !request.callers) request.controller.abort();
    };
    signal.addEventListener("abort", release, { once: true });
    try {
      return await withAbort(request.result, AbortSignal.any([signal, request.controller.signal]));
    } catch {
      return null;
    } finally {
      signal.removeEventListener("abort", release);
      if (!signal.aborted) release();
    }
  }

  stopPolling(): void {
    const request = this.#pending;
    if (!request) return;
    request.polling = false;
    if (!request.callers) request.controller.abort();
  }

  close(): void { this.#pending?.controller.abort(); }

  #request(explicit: boolean): Measurement {
    if (this.#pending && !this.#pending.controller.signal.aborted) return this.#pending;
    const controller = new AbortController();
    // Install the pending request before a wake can synchronously trigger a lifecycle poll.
    const result = Promise.resolve().then(() => controller.signal.aborted ? null : this.read(controller.signal, explicit))
      .finally(() => {
        // An aborted request can still be draining after a new caller arrived.
        if (this.#pending?.controller !== controller) return;
        this.#pending = undefined;
        this.onSettled?.();
      });
    this.#pending = { controller, explicit, polling: !explicit, callers: 0, result };
    return this.#pending;
  }
}
