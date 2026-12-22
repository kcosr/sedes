import { MAXIMUM_ACCOUNT_USAGE_ELIGIBLE_THREADS, type BackendAccountUsage, type BackendAccountUsageReport } from "../../shared/protocol/account-usage.js";
import { AccountUsageRefresh, type BackendAccountUsageSource } from "./backend-account-usage.js";

interface AttachedThread { readonly applicationThreadId: string }
interface AccountObservation<T> {
  readonly observationId: string;
  readonly usage: BackendAccountUsageReport;
  readonly ageMs?: number;
  readonly verified: (attachment: T) => boolean;
}
const REATTACH_RETRY_MS = 5_000;

interface CachedObservation {
  readonly id: string;
  readonly usage: BackendAccountUsageReport;
}

type VerifiedAccountUsage = BackendAccountUsage & { eligibleThreadIds: string[] };

/** One subscription observation per backend. Attachments drive periodic polling.
 * Explicit agent probes can also measure the configured login without a conversation. */
export class AttachedAccountUsageSource<T extends AttachedThread> implements BackendAccountUsageSource {
  readonly supported = true;
  readonly #listeners = new Set<() => void>();
  #snapshot: VerifiedAccountUsage | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #membership?: AbortController;
  #cached: CachedObservation | undefined;
  #needsMembership = false;
  #nextReadAt = 0;
  readonly #attachments = new Map<string, T>();
  #closed = false;
  readonly #measurements = new AccountUsageRefresh(
    (signal, explicit) => this.#read(signal, explicit),
    () => this.#schedule(),
  );

  constructor(private readonly options: {
    readonly reportedBy: string;
    readonly refreshIntervalMs: number;
    readonly modelKeys: (model: string) => readonly string[] | undefined;
    readonly read: (
      attachments: readonly T[], signal: AbortSignal, observationId: string | undefined, explicit: boolean,
    ) => Promise<AccountObservation<T> | null>;
  }) {}

  snapshot(): BackendAccountUsage | null { return this.#snapshot; }

  quotaSnapshot(): BackendAccountUsage | null {
    return this.#snapshot ?? (this.#cached
      ? { ...this.#cached.usage, reportedBy: this.options.reportedBy, eligibleThreadIds: [] }
      : null);
  }

  modelKeys(model: string | undefined): readonly string[] | undefined {
    return model ? this.options.modelKeys(model) : [];
  }

  async refresh(signal: AbortSignal): Promise<BackendAccountUsage | null> {
    if (this.#closed || signal.aborted) return null;
    this.#cancelSchedule();
    const joinedPoll = this.#measurements.pendingPoll;
    const result = await this.#measurements.refresh(signal);
    // A passive read requires a live session. If the last one detached
    // underneath it, remaining callers can still share one profile probe.
    if (joinedPoll && !result && !this.#attachments.size && !this.#closed && !signal.aborted) {
      return this.#measurements.refresh(signal);
    }
    return result;
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  retain(query: T): () => void {
    if (this.#closed) return () => undefined;
    const { applicationThreadId } = query;
    const attachment = { ...query };
    this.#attachments.set(applicationThreadId, attachment);
    this.#removeEligibility(applicationThreadId);
    this.#needsMembership = true;
    queueMicrotask(() => this.#schedule());
    return () => {
      if (this.#attachments.get(applicationThreadId) !== attachment) return;
      this.#attachments.delete(applicationThreadId);
      this.#removeEligibility(applicationThreadId);
      if (!this.#attachments.size) {
        this.#cancelSchedule();
        this.#measurements.stopPolling();
      }
    };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#attachments.clear();
    this.#cached = undefined;
    this.#cancelSchedule();
    this.#measurements.close();
    this.#publish(null);
    this.#listeners.clear();
  }

  #cancelSchedule(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#membership?.abort();
    this.#membership = undefined;
  }

  #schedule(): void {
    if (this.#closed || !this.#attachments.size || this.#measurements.pending) return;
    const remaining = this.#nextReadAt - performance.now();
    if (!this.#timer) {
      this.#timer = setTimeout(() => {
        // A slow membership-only RPC must never postpone the next provider read.
        this.#cancelSchedule();
        this.#measurements.poll();
      }, Math.max(0, remaining));
      this.#timer.unref();
    }
    if (remaining > 0 && this.#needsMembership && this.#cached && !this.#membership) {
      const membership = this.#membership = new AbortController();
      void this.#read(membership.signal, false, this.#cached).finally(() => {
        if (this.#membership !== membership) return;
        this.#membership = undefined;
        this.#schedule();
      });
    }
  }

  async #read(signal: AbortSignal, explicit: boolean, cached?: CachedObservation): Promise<BackendAccountUsage | null> {
    this.#needsMembership = false;
    if (explicit && !this.#attachments.size) {
      // A temporary worker can retire with the probe. Its observation cannot establish
      // membership for a later conversation, so its first poll must not be delayed.
      this.#nextReadAt = 0;
    } else if (!cached) {
      this.#nextReadAt = performance.now() + this.options.refreshIntervalMs;
      // Reopening after an interrupted provider read may retry shortly after cleanup.
      signal.addEventListener("abort", () => {
        this.#nextReadAt = Math.min(this.#nextReadAt, performance.now() + REATTACH_RETRY_MS);
      }, { once: true });
    }
    const attachments = [...this.#attachments.values()];
    let usage: VerifiedAccountUsage | null = null;
    try {
      const observation = await this.options.read(attachments, signal, cached?.id, explicit);
      if (signal.aborted) return null;
      if (!cached) {
        // Main observed the fresh reply now. Remote worker clocks can differ.
        this.#cached = observation ? {
          id: observation.observationId, usage: { ...observation.usage, capturedAt: Date.now() - (observation.ageMs ?? 0) },
        } : undefined;
      }
      if (this.#cached && observation?.observationId === this.#cached.id) {
        const eligibleThreadIds = attachments.filter(query =>
          this.#attachments.get(query.applicationThreadId) === query && observation.verified(query),
        ).map(query => query.applicationThreadId);
        if (eligibleThreadIds.length > 0 && eligibleThreadIds.length <= MAXIMUM_ACCOUNT_USAGE_ELIGIBLE_THREADS) {
          usage = { ...this.#cached.usage, eligibleThreadIds, reportedBy: this.options.reportedBy };
        }
      }
    } catch {
      // A failed refresh must never return the preceding sample.
      if (signal.aborted) return null;
      if (!cached) this.#cached = undefined;
    }
    this.#publish(usage);
    return this.quotaSnapshot();
  }

  #removeEligibility(threadId: string): void {
    const usage = this.#snapshot;
    if (!usage?.eligibleThreadIds.includes(threadId)) return;
    const eligibleThreadIds = usage.eligibleThreadIds.filter(id => id !== threadId);
    this.#publish(eligibleThreadIds.length ? { ...usage, eligibleThreadIds } : null);
  }

  #publish(usage: VerifiedAccountUsage | null): void {
    if (usage === null && this.#snapshot === null) return;
    this.#snapshot = usage;
    for (const listener of [...this.#listeners]) {
      try { listener(); }
      catch { /* Presentation listeners cannot change provider lifecycle. */ }
    }
  }
}
