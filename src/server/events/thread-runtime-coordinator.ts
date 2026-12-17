import type { ThreadArchiveObligationRepository } from "../db/repositories/thread-archive-obligation-repository.js";
import { randomUUID } from "node:crypto";
import {
  ConversationActorRetirementBusyError,
  ConversationActorRetirementStaleError,
  type ConversationActorRetirementDisposition,
  ConversationActorRetirementUnprovenError,
  ConversationRuntimeReclamationRaceError,
  type ConversationRuntimePressureRequest,
  type ConversationActorManager,
  type ConversationRuntimePressureReclamation,
} from "../conversations/conversation-actor-manager.js";
import type {
  ConversationActor,
  ConversationActorSnapshotState,
} from "../conversations/conversation-actor.js";
import type { NormalizedApplicationThreadSummary } from "../../shared/protocol/application.js";
import type { ThreadRunState } from "../../shared/protocol/conversation.js";
import type {
  NormalizedThreadEvent,
  NormalizedThreadSnapshot,
  ThreadEventEnvelope,
} from "../../shared/protocol/conversation.js";
import type { ThreadApplicationActorTargetResolver } from "../conversations/thread-application-service.js";
import { DomainError } from "../domain/errors.js";
import { BackendError, type PrepareConversationArchiveInput } from "../backends/contracts.js";
import type { BackendConversationSnapshot } from "../../shared/protocol/backend.js";
import { attachmentDiagnostic } from "../diagnostics/attachment-diagnostics.js";
import { reportBackgroundError } from "../report-background-error.js";
import type { RequestScope } from "../identity/identity-provider.js";
import type {
  ConversationEventBridge,
  ConversationEventBridgeBinding,
} from "./conversation-event-bridge.js";
import type {
  InteractionBroker,
  InteractionBrokerBinding,
} from "../conversations/interaction-broker.js";
import { assertConversationRetentionMilliseconds } from "../conversations/conversation-retention-policy.js";
import { ThreadEventHub } from "./thread-event-hub.js";
import type { ThreadForceResetConversationRuntimeBlocker } from "../db/repositories/thread-force-reset-repository.js";
import type { DismissRuntimeNoticeRequest } from "../../shared/protocol/api.js";
import type { ScopedTurnSummaryProjection } from "../domain/turn-summary-service.js";

function scopedKey(scope: RequestScope, applicationThreadId: string): string {
  return [scope.tenantId, scope.principalId, applicationThreadId].join("\0");
}

type ReadScopedTurnSummaries = (scope: RequestScope, threadId: string,
  ...args: Parameters<ScopedTurnSummaryProjection>) => ReturnType<ScopedTurnSummaryProjection>;

export class ScopedThreadEventHubRegistry {
  readonly #hubs = new Map<string, ThreadEventHub>();
  readonly #maximumRetainedHubs: number;
  readonly #pendingSettlementRefreshes = new Set<ThreadEventHub>();
  readonly #owners = new Map<ThreadEventHub, number>();
  #summaries?: ReadScopedTurnSummaries;

  constructor(maximumRetainedHubs = 128) {
    if (
      !Number.isSafeInteger(maximumRetainedHubs) ||
      maximumRetainedHubs <= 0
    ) {
      throw new Error("thread_event_hub_registry_limit_invalid");
    }
    this.#maximumRetainedHubs = maximumRetainedHubs;
  }

  thread(scope: RequestScope, applicationThreadId: string): ThreadEventHub {
    const hub = this.#lookup(scope, applicationThreadId);
    this.#evictInactive();
    return hub;
  }

  bindTurnSummaries(read: ReadScopedTurnSummaries): void {
    if (this.#summaries) throw new Error("thread_summary_reader_already_bound");
    this.#summaries = read;
  }

  peek(scope: RequestScope, threadId: string): ThreadEventHub | undefined {
    return this.#hubs.get(scopedKey(scope, threadId));
  }

  /** Recheck only viewed threads, after the current transaction or group of notifications. */
  scheduleSettleRefresh(scope: RequestScope, threadId: string, readAvailable: () => boolean): void {
    const hub = this.peek(scope, threadId);
    if (!hub?.subscriberCount || this.#pendingSettlementRefreshes.has(hub)) return;
    this.#pendingSettlementRefreshes.add(hub);
    void hub.serializeApplicationPublication(() => {
      this.#pendingSettlementRefreshes.delete(hub);
      hub.refreshSettlementAvailability(readAvailable);
    }).catch(reportBackgroundError("Thread settlement availability publication"));
  }

  projectTurnSummaries(scope: RequestScope, threadId: string, ...args: Parameters<ScopedTurnSummaryProjection>): NormalizedThreadSnapshot["summariesByTurnId"] {
    const result = this.#summaries?.(scope, threadId, ...args);
    if (!result) return {};
    const hub = this.peek(scope, threadId);
    for (const clear of result.clears) hub?.publishSummaryChange(clear);
    return result.summariesByTurnId;
  }

  dismissNotice(scope: RequestScope, applicationThreadId: string, request: DismissRuntimeNoticeRequest): void {
    this.#hubs.get(scopedKey(scope, applicationThreadId))?.dismissNotice(request);
  }

  /** Publication ownership survives browser disconnects and registry pressure. */
  acquire(scope: RequestScope, applicationThreadId: string): {
    readonly hub: ThreadEventHub;
    release(): void;
  } {
    const hub = this.#lookup(scope, applicationThreadId);
    this.#owners.set(hub, (this.#owners.get(hub) ?? 0) + 1);
    this.#evictInactive();
    let released = false;
    return {
      hub,
      release: () => {
        if (released) return;
        released = true;
        const owners = this.#owners.get(hub)! - 1;
        if (owners > 0) this.#owners.set(hub, owners);
        else this.#owners.delete(hub);
        this.release(hub);
      },
    };
  }

  #lookup(scope: RequestScope, applicationThreadId: string): ThreadEventHub {
    const key = scopedKey(scope, applicationThreadId);
    let hub = this.#hubs.get(key);
    if (!hub) {
      hub = new ThreadEventHub({}, (...args) =>
        this.#summaries?.(scope, applicationThreadId, ...args) ?? { summariesByTurnId: {}, clears: [] });
      this.#hubs.set(key, hub);
    } else {
      this.#hubs.delete(key);
      this.#hubs.set(key, hub);
    }
    return hub;
  }

  release(hub: ThreadEventHub): void {
    if (hub.subscriberCount > 0 || this.#owners.has(hub)) return;
    for (const [key, candidate] of this.#hubs) {
      if (candidate !== hub) continue;
      this.#hubs.delete(key);
      return;
    }
  }

  get size(): number {
    return this.#hubs.size;
  }

  #evictInactive(): void {
    if (this.#hubs.size <= this.#maximumRetainedHubs) return;
    for (const [key, hub] of this.#hubs) {
      if (this.#hubs.size <= this.#maximumRetainedHubs) return;
      if (hub.subscriberCount === 0 && !this.#owners.has(hub)) {
        this.#hubs.delete(key);
      }
    }
  }
}

interface RuntimeEntry {
  promise: Promise<EstablishedRuntime>;
  readonly scope: RequestScope;
  readonly applicationThreadId: string;
  readonly generation: string;
  readonly establishmentAbort: AbortController;
  access?: "execution" | "history";
  runtime?: EstablishedRuntime;
  applicationOverlayReady: boolean;
  pendingApplicationPublication?: (runtime: EstablishedRuntime) => Promise<boolean>;
  references: number;
  evictionTimer?: NodeJS.Timeout;
  eviction?: Promise<void>;
  idleSince?: number;
}

interface EstablishedRuntime {
  readonly scope: RequestScope;
  readonly applicationThreadId: string;
  readonly actor: ConversationActor;
  readonly executionEnvironmentId: string;
  readonly actorRelease: () => void;
  readonly bridge: ConversationEventBridgeBinding;
  readonly interaction: InteractionBrokerBinding;
  readonly hub: ThreadEventHub;
  readonly releaseHub: () => void;
  readonly unsubscribeApplicationSummary: () => void;
  readonly unsubscribeSubscriberCount: () => void;
  readonly unsubscribeActorClosed: () => void;
}

export interface AcquiredThreadRuntime {
  readonly actor: ConversationActor;
  readonly hub: ThreadEventHub;
  publishAuthoritativeReplacement: ConversationEventBridgeBinding["publishAuthoritativeReplacement"];
  release(): void;
}

export interface AgentToolExecutionAuthorityLease {
  readonly generation: string;
  /** Aborts when this application runtime generation is replaced or shuts down. */
  readonly signal: AbortSignal;
  isCurrent(): boolean;
  release(): void;
}

/**
 * Exclusive maintenance boundary for state that is owned by a thread's
 * backend runtime. Implementations must keep concurrent runtime acquisition
 * fenced until the supplied operation settles.
 */
export interface ThreadRuntimeRetirement {
  runWithRuntimeRetired<Result>(
    scope: RequestScope,
    applicationThreadId: string,
    operation: () => Promise<Result>,
  ): Promise<Result>;
}

/** One thread's runtime as the coordinator holds it at a single instant. */
export type ThreadRuntimeObservation =
  /** Still being established; its run state is not known yet. */
  | { readonly kind: "establishing" }
  | {
      readonly kind: "loaded";
      readonly runState: ThreadRunState;
      /** Idle retirement, as removal and archive perform it, would accept it now. */
      readonly retirable: boolean;
    };

export class ThreadRuntimeNotIdleError extends Error {
  constructor() {
    super("The thread runtime is not idle.");
    this.name = "ThreadRuntimeNotIdleError";
  }
}

/** Retained provider output no runtime has applied holds provider residency. */
export class ThreadProviderOutputUndeliveredError extends Error {
  constructor() {
    super("The thread has provider output that has not been applied.");
    this.name = "ThreadProviderOutputUndeliveredError";
  }
}

/** Local retirement succeeded, but the provider did not confirm residency release. */
export class ThreadProviderReleaseFailedError extends Error {
  constructor(cause: unknown) {
    super("The provider could not confirm release of the thread session.", { cause });
    this.name = "ThreadProviderReleaseFailedError";
  }
}

export class ThreadRuntimeMaintenanceStaleError extends Error {
  constructor() {
    super("The thread runtime changed after maintenance preview.");
    this.name = "ThreadRuntimeMaintenanceStaleError";
  }
}

export class ThreadRuntimeRetirementUnprovenError extends Error {
  constructor(cause: unknown) {
    super("The thread runtime could not be proven closed.", { cause });
    this.name = "ThreadRuntimeRetirementUnprovenError";
  }
}

export class ThreadRuntimeRestoreFailedError extends Error {
  constructor(cause: unknown) {
    super("The restored thread runtime could not be opened.", { cause });
    this.name = "ThreadRuntimeRestoreFailedError";
  }
}

/**
 * Owns exactly one bridge and interaction binding for each process-wide actor.
 * Browser subscribers and mutations borrow that owner. When the actor becomes
 * idle and no borrower remains, the complete binding is released so the actor
 * manager can evict the backend handle and workspace lease.
 */
function canAutomaticallyRelease(runtime: EstablishedRuntime): boolean {
  return runtime.actor.canAutomaticallyEvict &&
    (runtime.actor.automaticEviction !== "client_detach" ||
      !runtime.hub.retainedControls?.interactions.length);
}

interface ThreadArchiveMaintenance {
  readonly hasDurableArchiveWork?: (scope: RequestScope, threadId: string, releaseEvidence?: object) => boolean;
  readonly archiveObligations?: Pick<ThreadArchiveObligationRepository, "read" | "markRetained" | "markSettled" | "remember" | "clear">;
  readonly settleArchiveSnapshot?: (
    scope: RequestScope, threadId: string, snapshot: BackendConversationSnapshot,
    recoveredCompletionTurnIds: readonly string[],
  ) => Promise<void>;
}

export class ThreadRuntimeCoordinator {
  readonly #archive: ThreadArchiveMaintenance;
  readonly #actors: Pick<
    ConversationActorManager,
    "acquire" | "acquireExistingControl" | "captureUnprojectedGeneration" | "runWithRuntimeRetired" | "runWithRuntimesStopped"
  >;
  readonly #targets: ThreadApplicationActorTargetResolver;
  readonly #bridge: ConversationEventBridge;
  readonly #interactions: InteractionBroker;
  readonly #hubs: ScopedThreadEventHubRegistry;
  readonly #retentionMilliseconds: number;
  readonly #onThreadChanged?: (
    scope: RequestScope,
    applicationThreadId: string,
  ) => void | Promise<void>;
  readonly #onAuthoritativeSettled?: (
    scope: RequestScope,
    applicationThreadId: string,
  ) => void | Promise<void>;
  readonly #isAutomaticModelRetryPending?: (scope: RequestScope, applicationThreadId: string) => boolean;
  readonly #entries = new Map<string, RuntimeEntry>();
  readonly #maintenance = new Map<string, Promise<unknown>>();
  readonly #shutdownController = new AbortController();
  readonly #detached = new WeakSet<object>();
  readonly #disposals = new WeakMap<object, Promise<void>>();
  #closed = false;
  #closePromise: Promise<void> | undefined;

  constructor(input: ThreadArchiveMaintenance & {
    readonly actors: Pick<
      ConversationActorManager,
      "acquire" | "acquireExistingControl" | "captureUnprojectedGeneration" | "runWithRuntimeRetired" | "runWithRuntimesStopped"
    >;
    readonly targets: ThreadApplicationActorTargetResolver;
    readonly bridge: ConversationEventBridge;
    readonly interactions: InteractionBroker;
    readonly hubs: ScopedThreadEventHubRegistry;
    readonly retentionMilliseconds: number;
    readonly onThreadChanged?: (
      scope: RequestScope,
      applicationThreadId: string,
    ) => void | Promise<void>;
    readonly onAuthoritativeSettled?: (
      scope: RequestScope,
      applicationThreadId: string,
    ) => void | Promise<void>;
    readonly isAutomaticModelRetryPending?: (scope: RequestScope, applicationThreadId: string) => boolean;
  }) {
    this.#archive = input;
    this.#actors = input.actors;
    this.#targets = input.targets;
    this.#bridge = input.bridge;
    this.#interactions = input.interactions;
    this.#hubs = input.hubs;
    this.#onThreadChanged = input.onThreadChanged;
    this.#onAuthoritativeSettled = input.onAuthoritativeSettled;
    this.#isAutomaticModelRetryPending = input.isAutomaticModelRetryPending;
    assertConversationRetentionMilliseconds(input.retentionMilliseconds);
    this.#retentionMilliseconds = input.retentionMilliseconds;
  }

  acquireExistingControl(scope: RequestScope, applicationThreadId: string) {
    if (this.#closed || this.#maintenance.has(scopedKey(scope, applicationThreadId))) return undefined;
    return this.#actors.acquireExistingControl(scope, applicationThreadId);
  }

  async acquire(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<AcquiredThreadRuntime> {
    const key = scopedKey(scope, applicationThreadId);
    while (true) {
      if (this.#closed) throw new Error("thread_runtime_coordinator_closed");
      const maintenance = this.#maintenance.get(key);
      if (maintenance) {
        await maintenance;
        continue;
      }
      let entry = this.#entries.get(key);
      if ((entry?.access === "history" || entry?.runtime?.actor.readOnly) && !entry.eviction) {
        const target = await this.#targets.resolve(scope, applicationThreadId);
        // Target resolution may yield to retirement, restore, or shutdown.
        if (this.#closed || this.#maintenance.has(key) || this.#entries.get(key) !== entry || entry.eviction) continue;
        if (target.access !== "history") {
          // An explicit restore invalidates the passive acquisition and its
          // cursors. The next acquisition may establish an execution owner.
          const runtime = entry.runtime;
          if (runtime) {
            await runtime.actor.close();
            await this.#retireForReplacement(key, entry, runtime);
          } else {
            entry.establishmentAbort.abort(new Error("thread_history_restored"));
            let established: EstablishedRuntime | undefined;
            try { established = await entry.promise; }
            catch (error) { if (error !== entry.establishmentAbort.signal.reason) throw error; }
            // Establishment may already have crossed its final await when
            // the abort arrives. Release that successful owner as well.
            if (established) {
              await established.actor.close();
              await this.#retireForReplacement(key, entry, established);
            } else if (this.#entries.get(key) === entry) {
              this.#entries.delete(key);
            }
          }
          continue;
        }
      }
      if (!entry) {
        const establishmentAbort = new AbortController();
        const created = {
          scope: Object.freeze({ ...scope }),
          applicationThreadId,
          generation: randomUUID(),
          establishmentAbort,
          applicationOverlayReady: false,
          references: 0,
        } as RuntimeEntry;
        created.promise = this.#establish(
          scope,
          applicationThreadId,
          AbortSignal.any([
            this.#shutdownController.signal,
            establishmentAbort.signal,
          ]),
          access => { created.access = access; },
        ).then(async (runtime) => {
          created.runtime = runtime;
          if (runtime.actor.closed) {
            // The actor's close notification arrived before this runtime was
            // published on the entry, so this is the only eviction for it.
            created.eviction ??= this.#dispose(runtime).finally(() => {
              if (this.#entries.get(key) === created) this.#entries.delete(key);
            });
            await created.eviction;
            throw new Error("conversation_actor_closed");
          }
          if (this.#closed) {
            this.#detach(runtime);
            throw this.#shutdownController.signal.reason;
          }
          try {
            // An overlay can change after the bridge starts composing its
            // initial snapshot. Drain coalesced local captures before acquire
            // exposes that baseline, without making the mutation wait on the
            // provider or re-entering the publisher's per-thread mailbox.
            while (created.pendingApplicationPublication) {
              const publish = created.pendingApplicationPublication;
              created.pendingApplicationPublication = undefined;
              if (!(await publish(runtime))) {
                throw new Error("thread_runtime_initial_overlay_unavailable");
              }
            }
            if (this.#closed) throw this.#shutdownController.signal.reason;
            if (
              created.eviction ||
              this.#detached.has(runtime) ||
              runtime.actor.closed
            ) {
              throw new Error("thread_runtime_initial_overlay_unavailable");
            }
            created.applicationOverlayReady = true;
          } catch (error) {
            await this.#dispose(runtime);
            throw error;
          }
          // Establishment callbacks can observe the initial hub snapshot before
          // this entry becomes loaded. Publish once more at the ready boundary
          // so the application summary reads the accurate actor run state
          // without awaiting the establishment promise itself.
          try {
            const publication = this.#onThreadChanged?.(
              scope,
              applicationThreadId,
            );
            if (publication) void publication.catch(() => undefined);
          } catch {
            // Bootstrap remains authoritative if this observer fails.
          }
          return runtime;
        });
        entry = created;
        this.#entries.set(key, created);
        void created.promise.catch(() => {
          if (this.#entries.get(key) === created && !created.eviction) {
            this.#entries.delete(key);
          }
        });
      }
      if (entry.eviction) {
        await this.#settleEviction(key, entry, entry.eviction);
        continue;
      }
      if (entry.evictionTimer) {
        clearTimeout(entry.evictionTimer);
        entry.evictionTimer = undefined;
      }
      // A demand-driven acquire is a real reopen. Passive `IfLoaded` reads use
      // their dedicated methods below and deliberately preserve this stamp.
      entry.idleSince = undefined;
      entry.references += 1;
      let runtime: EstablishedRuntime | undefined;
      try {
        runtime = await entry.promise;
        await runtime.actor.ensureProjectionCurrent();
        if (runtime.actor.readOnly) {
          // An opening viewer has not subscribed yet. Restore publication
          // cannot hand it off, so validate access again after the pending
          // history establishment before exposing a passive baseline.
          const target = await this.#targets.resolve(scope, applicationThreadId);
          if (
            this.#closed || this.#maintenance.has(key) ||
            this.#entries.get(key) !== entry || entry.eviction ||
            target.access !== "history"
          ) {
            this.#release(key, entry);
            continue;
          }
        }
      } catch (error) {
        this.#release(key, entry);
        if (runtime?.actor.replacementRequired) {
          await this.#retireForReplacement(key, entry, runtime);
          continue;
        }
        throw error;
      }
      let released = false;
      return {
        actor: runtime.actor,
        hub: runtime.hub,
        publishAuthoritativeReplacement: () =>
          runtime.bridge.publishAuthoritativeReplacement(),
        release: () => {
          if (released) return;
          released = true;
          this.#release(key, entry!);
        },
      };
    }
  }

  /**
   * Retires an idle loaded runtime and holds an exclusive per-thread fence
   * through an external maintenance operation. Pending establishment is
   * cancelled and fully cleaned up. A close whose completion cannot be proved
   * leaves the rejected fence installed so a competing runtime cannot start.
   */
  async runWithRuntimeRetired<Result>(
    scope: RequestScope,
    applicationThreadId: string,
    operation: () => Promise<Result>,
    options?: { readonly purpose: "archive" | "provider_replaced"; readonly signal?: AbortSignal; readonly shouldRetire?: () => boolean },
  ): Promise<Result> {
    return this.#runWithRuntimeMaintenance(
      scope, applicationThreadId, options?.purpose === "archive" ? { kind: "archive", signal: options.signal, shouldRetire: options.shouldRetire }
        : { kind: options?.purpose ?? "idle" }, operation,
    );
  }

  /**
   * Threads whose loaded runtime retirement after a management-confirmed
   * provider service replacement would currently reject. Reads without
   * borrowing or waiting. Retirement cancels a runtime still establishing,
   * and settles one already retiring, so neither is reported here.
   */
  providerReplacementBlockers(
    scope: RequestScope,
    applicationThreadIds: readonly string[],
  ): string[] {
    return [...new Set(applicationThreadIds)].filter((applicationThreadId) => {
      const entry = this.#entries.get(scopedKey(scope, applicationThreadId));
      const runtime = entry?.runtime;
      if (!entry || entry.eviction || !runtime || runtime.actor.closed || this.#detached.has(runtime)) return false;
      return !runtime.actor.canRetireAfterProviderReplacement;
    });
  }

  /**
   * Inside a runtime-retired fence, release provider residency that outlives
   * Sedes' runtime (a remote query) for this thread. Threads with no bound,
   * enabled provider conversation have none. Outstanding provider work makes
   * the thread busy, and provider output that could not be applied is
   * reported as such; an unreachable provider is reported and left to the
   * provider's own residency limit. Policy refresh requires confirmed release
   * and propagates resolution/provider failures instead of accepting that limit.
   */
  async releaseProviderResidency(
    scope: RequestScope,
    applicationThreadId: string,
    options?: { readonly failurePolicy?: "propagate"; readonly purpose?: "archive" | "tool_refresh"; readonly signal?: AbortSignal; readonly onStage?: PrepareConversationArchiveInput["onStage"] },
  ): Promise<void | (() => void)> {
    if (options?.purpose === "archive") {
      return this.#prepareArchive(scope, applicationThreadId, options.signal ?? AbortSignal.timeout(15_000), options.onStage);
    }
    let target: Awaited<ReturnType<ThreadApplicationActorTargetResolver["resolve"]>>;
    try {
      target = await this.#targets.resolve(scope, applicationThreadId);
    } catch (error) {
      if (options?.failurePolicy !== "propagate" && error instanceof DomainError) return;
      throw error;
    }
    const release = target.driver.releaseConversationResidency;
    if (!release) return;
    let outcome: "released" | "busy" | "undelivered";
    try {
      outcome = await release.call(target.driver, {
        ...(options?.purpose === "tool_refresh" ? { purpose: options.purpose } : {}),
        scope: target.scope,
        binding: target.binding,
        workspace: target.workspace,
        opaqueBindingDetail: target.opaqueBindingDetail,
      });
    } catch (error) {
      if (options?.failurePolicy === "propagate") {
        if (
          error instanceof BackendError || error instanceof DomainError ||
          error instanceof ThreadRuntimeRetirementUnprovenError
        ) throw error;
        throw new ThreadProviderReleaseFailedError(error);
      }
      reportBackgroundError(`Release of thread ${applicationThreadId} provider residency`)(error);
      return;
    }
    if (outcome === "busy") throw new ThreadRuntimeNotIdleError();
    if (outcome === "undelivered") throw new ThreadProviderOutputUndeliveredError();
  }

  async #prepareArchive(scope: RequestScope, threadId: string, signal: AbortSignal,
    onStage?: PrepareConversationArchiveInput["onStage"]): Promise<void | (() => void)> {
    const obligations = this.#archive.archiveObligations;
    const hasDurableWork = (evidence?: object) => this.#archive.hasDurableArchiveWork?.(scope, threadId, evidence) ?? (evidence !== undefined);
    const previous = obligations?.read(scope, threadId);
    let observed = previous !== undefined;
    let evidenceToken = previous?.evidenceToken;
    let retainedOwner = previous?.retainedOwner ?? undefined;
    const markObserved = () => {
      evidenceToken = obligations?.remember(scope, threadId);
      observed = true;
    };
    const inconclusive = (stage: string, reason?: string, cause?: unknown) => {
      attachmentDiagnostic("archive_preparation_refused", { applicationThreadId: threadId, stage }, cause);
      return new DomainError(
        "invalid_transition",
        (reason ?? "Sedes could not verify that the thread's agent work and retained output have settled. Try archiving again.") +
          (observed ? " If the original agent is permanently unavailable, review Force reset to discard its recovery record." : ""),
        true, { cause });
    };
    signal.throwIfAborted();
    let target: Awaited<ReturnType<ThreadApplicationActorTargetResolver["resolve"]>>;
    try {
      onStage?.("resolve_target");
      target = await this.#targets.resolve(scope, threadId);
    } catch (error) {
      // Drafts, retired registrations and unavailable history are archivable
      // while dormant. A remembered obligation or stale authority is evidence
      // that requires its original provider to establish release.
      if (!observed && !obligations?.read(scope, threadId) && !hasDurableWork() && error instanceof DomainError &&
          ["not_found", "runtime_unavailable", "workspace_missing", "invalid_transition"].includes(error.code)) return;
      throw inconclusive("resolve_target", undefined, error);
    }
    signal.throwIfAborted();
    const prepare = target.driver.prepareArchive;
    if (!prepare) {
      if (observed || obligations?.read(scope, threadId) || hasDurableWork()) throw inconclusive("provider_unavailable");
      return;
    }
    const settle: PrepareConversationArchiveInput["settle"] = async (snapshot, turns) => {
      signal.throwIfAborted();
      markObserved();
      if (!this.#archive.settleArchiveSnapshot) throw new Error("archive_settlement_unavailable");
      await this.#archive.settleArchiveSnapshot(scope, threadId, snapshot, turns);
      signal.throwIfAborted();
    };
    let result;
    try {
      onStage?.("provider_check");
      result = await prepare.call(target.driver, { scope: target.scope, binding: target.binding,
        opaqueBindingDetail: target.opaqueBindingDetail, workspace: target.workspace,
        signal, onStage, markObserved, settle,
        get retainedOwner() { return retainedOwner; },
        markRetained(owner) {
          if (!owner || (retainedOwner !== undefined && retainedOwner !== owner)) throw new Error("archive_retained_owner_changed");
          evidenceToken = obligations?.markRetained(scope, threadId, owner);
          observed = true;
          retainedOwner = owner;
        },
        markSettled(owner) {
          if (owner !== retainedOwner) throw new Error("archive_retained_owner_changed");
          evidenceToken = obligations?.markSettled(scope, threadId, owner);
          retainedOwner = undefined;
        },
      });
    } catch (error) {
      signal.throwIfAborted();
      const stage = error instanceof Error && error.message === "archive_retained_owner_changed" ? "retained_owner_changed" : "provider_check";
      throw inconclusive(stage, undefined, error);
    }
    signal.throwIfAborted();
    switch (result.outcome) {
      case "released": {
        const evidence = result.releaseEvidence;
        const verify = () => { if (hasDurableWork(evidence)) throw inconclusive("durable_work"); };
        verify();
        if (retainedOwner !== undefined) throw inconclusive("retained_output", "Sedes still needs confirmation from the original session that its retained output was saved.");
        if (obligations?.read(scope, threadId) && (!evidenceToken || !obligations.clear(scope, threadId, evidenceToken))) {
          throw inconclusive("evidence_changed", "New evidence of work appeared while Sedes was preparing this archive. Try archiving again.");
        }
        // A late receipt can arrive while other family members are preparing.
        return evidence ? verify : undefined;
      }
      case "offline":
        if (observed || obligations?.read(scope, threadId) || hasDurableWork()) throw inconclusive("offline_with_work", "The agent is offline and Sedes still needs to verify previously observed work. Reconnect it and try again.");
        return;
      case "busy":
        markObserved();
        if (result.reason) throw new DomainError("invalid_transition", result.reason);
        throw new ThreadRuntimeNotIdleError();
      case "inconclusive":
        throw inconclusive("provider_inconclusive", result.reason);
    }
  }

  /** Detaches exactly the previewed actor and keeps admission fenced through the operation. */
  async runWithRuntimeDetached<Result>(
    scope: RequestScope,
    applicationThreadId: string,
    expected: ThreadForceResetConversationRuntimeBlocker | undefined,
    operation: () => Promise<Result>,
  ): Promise<Result> {
    return this.#runWithRuntimeMaintenance(
      scope, applicationThreadId, { kind: "explicit_detach", expected }, operation,
    );
  }

  /** Stop loaded actors and retire their local modules, including after a refused host command. */
  async runWithRuntimesStopped<Result>(
    scope: RequestScope,
    applicationThreadIds: readonly string[],
    stopOwnedResources: () => Promise<void>,
    retireLocalRuntime: () => Promise<Result>,
  ): Promise<Result> {
    const ids = [...new Set(applicationThreadIds)].sort();
    const keys = ids.map(id => scopedKey(scope, id));
    while (true) {
      if (this.#closed) throw new Error("thread_runtime_coordinator_closed");
      const previous = new Map(keys.map(key => [key, this.#maintenance.get(key)]));
      const existing = [...previous.values()].filter(value => value !== undefined);
      if (existing.length) {
        // Explicit Stop can recover a completed failed retirement. Keep its
        // fence installed while waiting; a still-running owner must finish
        // before this control attempt can replace it atomically.
        await Promise.allSettled(existing);
        if (this.#closed) throw new Error("thread_runtime_coordinator_closed");
        if (keys.some(key => this.#maintenance.get(key) !== previous.get(key))) continue;
      }
      let begin!: () => void;
      const gate = new Promise<void>(resolve => { begin = resolve; });
      let retirementProven = false;
      const entries = keys.flatMap(key => {
        const entry = this.#entries.get(key);
        if (!entry) return [];
        if (entry.evictionTimer) clearTimeout(entry.evictionTimer);
        entry.evictionTimer = undefined;
        entry.establishmentAbort.abort(new Error("thread_runtime_explicit_stop"));
        return [{ key, entry }];
      });
      const result = (async () => {
        await gate;
        try {
          return await this.#actors.runWithRuntimesStopped({
            scope, applicationThreadIds: ids, stopOwnedResources,
            detachCoordinatorRuntimes: async () => {
              const results = await Promise.allSettled(entries.map(async ({ key, entry }) => {
                let runtime = entry.runtime;
                if (!runtime) {
                  try { runtime = await entry.promise; }
                  catch (error) { if (error !== entry.establishmentAbort.signal.reason) throw error; }
                }
                if (runtime) await this.#dispose(runtime);
                if (this.#entries.get(key) === entry) this.#entries.delete(key);
              }));
              const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
              if (failures.length) throw new AggregateError(failures, "Explicit runtime bindings did not close cleanly.");
              retirementProven = true;
            },
            retireLocalRuntime,
          });
        } catch (error) {
          if (error instanceof ConversationActorRetirementUnprovenError) {
            retirementProven = false;
            throw new ThreadRuntimeRetirementUnprovenError(error.cause);
          }
          throw error;
        }
      })();
      const maintenance = result.then(() => undefined, error => { if (!retirementProven) throw error; });
      void maintenance.then(() => {
        for (const key of keys) if (this.#maintenance.get(key) === maintenance) this.#maintenance.delete(key);
      }, () => undefined);
      for (const key of keys) this.#maintenance.set(key, maintenance);
      begin();
      return await result;
    }
  }

  async #runWithRuntimeMaintenance<Result>(
    scope: RequestScope,
    applicationThreadId: string,
    disposition:
      | { readonly kind: "idle" }
      | { readonly kind: "archive"; readonly signal?: AbortSignal; readonly shouldRetire?: () => boolean }
      | { readonly kind: "provider_replaced" }
      | {
          readonly kind: "explicit_detach";
          readonly expected: ThreadForceResetConversationRuntimeBlocker | undefined;
        },
    operation: () => Promise<Result>,
  ): Promise<Result> {
    const key = scopedKey(scope, applicationThreadId);
    const archiveSignal = disposition.kind === "archive" ? disposition.signal : undefined;
    const observeOwner = () => this.#archive.archiveObligations?.remember(scope, applicationThreadId);
    while (true) {
      archiveSignal?.throwIfAborted();
      if (this.#closed) throw new Error("thread_runtime_coordinator_closed");
      const existing = this.#maintenance.get(key);
      if (existing) {
        if (archiveSignal) await abortable(Promise.resolve(existing), archiveSignal);
        else await existing;
        continue;
      }

      let begin!: () => void;
      const gate = new Promise<void>((resolve) => {
        begin = resolve;
      });
      let retirementProven = false;
      let runtimeWasBusy = false;
      const result = (async () => {
        await gate;
        try {
          const unprojected = this.#actors.captureUnprojectedGeneration(scope, applicationThreadId);
          const actorDisposition: ConversationActorRetirementDisposition =
            disposition.kind === "explicit_detach" && disposition.expected
              ? this.#entries.get(key)?.runtime
                ? { kind: "explicit_detach", expected: disposition.expected }
                : unprojected === disposition.expected.generation && disposition.expected.runState === "starting"
                  ? { kind: "unprojected_detach", expectedGeneration: unprojected }
                  : { kind: "idle" }
              : disposition.kind === "archive" ? { kind: "archive", signal: archiveSignal, observeOwner, shouldRetire: disposition.shouldRetire }
                : { kind: disposition.kind === "explicit_detach" ? "idle" : disposition.kind };
          return await this.#actors.runWithRuntimeRetired({
            scope,
            applicationThreadId,
            disposition: actorDisposition,
            detachCoordinatorRuntime: async () => {
              try {
                if (disposition.kind === "explicit_detach") {
                  await this.#releasePreviewedRuntime(key, actorDisposition.kind === "unprojected_detach" ? undefined : disposition.expected);
                } else {
                  if (archiveSignal?.aborted) throw new ConversationActorRetirementStaleError();
                  if (disposition.kind === "archive") {
                    const actor = this.#entries.get(key)?.runtime?.actor;
                    if (actor?.hasObservedArchiveWork) observeOwner();
                    if (actor?.archiveStateUncertain && archiveSignal) {
                      try { await actor.waitForArchiveReadiness(archiveSignal); }
                      catch (error) {
                        if (archiveSignal.aborted) throw new ConversationActorRetirementStaleError();
                        throw error;
                      }
                    }
                  }
                  await this.#releaseIdleRuntime(key, disposition.kind);
                }
              } catch (error) {
                if (error instanceof ConversationActorRetirementStaleError) {
                  throw error;
                }
                if (error instanceof ThreadRuntimeNotIdleError) {
                  throw new ConversationActorRetirementBusyError();
                }
                throw new ConversationActorRetirementUnprovenError(error);
              }
            },
            operation: async () => {
              retirementProven = true;
              return operation();
            },
          });
        } catch (error) {
          if (retirementProven) throw error;
          if (error instanceof ConversationActorRetirementBusyError) {
            const unknown = disposition.kind === "archive" &&
              this.#entries.get(key)?.runtime?.actor.archiveStateUncertain;
            error = unknown ? new DomainError("invalid_transition",
              "The thread's agent connection has not provided enough evidence that its work has stopped. Reconnect it and try archiving again.", true)
              : new ThreadRuntimeNotIdleError();
          } else if (error instanceof ConversationActorRetirementStaleError) {
            error = new ThreadRuntimeMaintenanceStaleError();
          } else if (
            error instanceof ConversationActorRetirementUnprovenError
          ) {
            error = new ThreadRuntimeRetirementUnprovenError(error.cause);
          }
          runtimeWasBusy =
            error instanceof DomainError || error instanceof ThreadRuntimeNotIdleError ||
            error instanceof ThreadRuntimeMaintenanceStaleError;
          if (
            runtimeWasBusy ||
            error instanceof ThreadRuntimeRetirementUnprovenError
          ) {
            throw error;
          }
          throw new ThreadRuntimeRetirementUnprovenError(error);
        }
      })();
      const maintenance = result.then(
        () => undefined,
        (error) => {
          if (retirementProven || runtimeWasBusy) return;
          throw error;
        },
      );
      // Successful completion includes a proven retirement followed by an
      // operation failure. Remove the fence before any queued waiter resumes;
      // only unproven retirement leaves a rejected fence installed.
      void maintenance.then(
        () => {
          if (this.#maintenance.get(key) === maintenance) {
            this.#maintenance.delete(key);
          }
        },
        () => undefined,
      );
      this.#maintenance.set(key, maintenance);
      begin();
      return await result;
    }
  }

  /**
   * Synchronously claims the oldest unobserved reclaimable runtime, if any.
   * The returned fence is installed before this method returns so actor-level
   * admission can reserve the released slot without a concurrent double pick.
   */
  tryReclaimOldestIdleRuntime(
    request: ConversationRuntimePressureRequest,
  ): ConversationRuntimePressureReclamation | undefined {
    let oldest:
      | {
          readonly key: string;
          readonly entry: RuntimeEntry;
          readonly idleSince: number;
        }
      | undefined;
    const now = Date.now();
    for (const [key, entry] of this.#entries) {
      const runtime = entry.runtime;
      if (
        !runtime ||
        entry.scope.tenantId !== request.budgetScope.tenantId ||
        entry.scope.principalId !== request.budgetScope.principalId ||
        runtime.executionEnvironmentId !==
          request.budgetScope.executionEnvironmentId ||
        entry.references > 0 ||
        entry.eviction ||
        this.#maintenance.has(key) ||
        runtime.hub.subscriberCount > 0
      ) {
        continue;
      }
      if (!canAutomaticallyRelease(runtime)) continue;
      entry.idleSince ??= now;
      const candidate = {
        key,
        entry,
        idleSince: entry.idleSince,
      };
      if (
        !oldest ||
        candidate.idleSince < oldest.idleSince ||
        (candidate.idleSince === oldest.idleSince && candidate.key < oldest.key)
      ) {
        oldest = candidate;
      }
    }
    if (!oldest) return undefined;
    if (
      request.olderThan &&
      (request.olderThan.idleSince < oldest.idleSince ||
        (request.olderThan.idleSince === oldest.idleSince &&
          request.olderThan.actorKey <= oldest.key))
    ) {
      return undefined;
    }
    const completion = this.#tryStartPressureRetirement(
      oldest.key,
      oldest.entry,
    );
    if (!completion) return undefined;
    return { actorKey: oldest.key, completion };
  }

  /** Keeps an accepted tool invocation on its source runtime until execution settles. */
  async acquireAgentToolExecutionAuthority(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<AgentToolExecutionAuthorityLease> {
    const acquired = await this.acquire(scope, applicationThreadId);
    let unsubscribe: (() => void) | undefined;
    let unsubscribeClosed: (() => void) | undefined;
    try {
      const generation = acquired.actor.timeline.generation;
      const changed = new AbortController();
      const isCurrent = () =>
        !acquired.actor.closed &&
        acquired.actor.timeline.generation === generation;
      let initializing = true;
      unsubscribe = acquired.actor.subscribe(() => {
        if (!initializing && !isCurrent() && !changed.signal.aborted) {
          changed.abort(new Error("agent_tool_execution_runtime_changed"));
        }
      });
      unsubscribeClosed =
        acquired.actor.onClosed?.(() => {
          if (!changed.signal.aborted) {
            changed.abort(new Error("agent_tool_runtime_closed"));
          }
        }) ?? (() => undefined);
      initializing = false;
      if (!isCurrent()) {
        throw new Error("agent_tool_execution_runtime_changed");
      }
      let released = false;
      return {
        generation,
        signal: AbortSignal.any([
          changed.signal,
          this.#shutdownController.signal,
        ]),
        isCurrent,
        release: () => {
          if (released) return;
          released = true;
          unsubscribeClosed?.();
          unsubscribe?.();
          acquired.release();
        },
      };
    } catch (error) {
      unsubscribeClosed?.();
      unsubscribe?.();
      acquired.release();
      throw error;
    }
  }

  /**
   * Publishes an application-owned thread change only when this process
   * already owns the backend runtime. Dormant bound conversations are never
   * attached merely to project overlay inventory state.
   */
  publishUsageRevisionIfLoaded(scope: RequestScope, applicationThreadId: string, revision: string): boolean {
    const entry = this.#entries.get(scopedKey(scope, applicationThreadId));
    const runtime = entry?.runtime;
    if (this.#closed || !entry || entry.eviction || !runtime || this.#detached.has(runtime) || runtime.actor.closed) return false;
    const generation = runtime.hub.projectionGeneration;
    if (!generation || !runtime.hub.snapshot || runtime.actor.peekSnapshotState()?.timeline.generation !== generation) return false;
    runtime.hub.publish({type: "usage_revision_changed", generation, revision});
    return true;
  }

  async publishApplicationIncrementalsIfLoaded(
    scope: RequestScope,
    applicationThreadId: string,
    capture: (
      actor: ConversationActorSnapshotState,
    ) => Promise<
      Extract<
        NormalizedThreadEvent,
        { readonly type: "application_state_changed" }
      >["state"]
    >,
    createEvents: (
      generation: string,
      current: NormalizedThreadSnapshot,
      captured: Extract<
        NormalizedThreadEvent,
        { readonly type: "application_state_changed" }
      >["state"],
    ) => readonly Exclude<
      NormalizedThreadEvent,
      { readonly type: "snapshot" }
    >[],
  ): Promise<boolean> {
    const key = scopedKey(scope, applicationThreadId);
    const entry = this.#entries.get(key);
    if (!entry || entry.eviction) {
      // Native restore retires the passive runtime before committing. Its
      // subscribed hub survives, so it still needs the current baseline
      // even though there is no loaded actor left to replace.
      const quiet = this.quiet(scope, applicationThreadId);
      try {
        if (
          this.#closed || quiet.hub.subscriberCount === 0 ||
          quiet.hub.snapshot?.thread.inventoryState !== "archived"
        ) return false;
        try {
          // Ordinary acquisition rechecks authority. A still-archived or
          // uncertain native restore opens only passive history, including
          // the current inventory and recovery controls in its baseline.
          const restored = await this.acquire(scope, applicationThreadId);
          restored.release();
        } catch (cause) {
          throw new ThreadRuntimeRestoreFailedError(cause);
        }
        return true;
      } finally {
        quiet.release();
      }
    }
    if (
      (entry.access === "history" || entry.runtime?.actor.readOnly) &&
      (entry.runtime?.hub.subscriberCount ?? 0) > 0
    ) {
      const target = await this.#targets.resolve(scope, applicationThreadId);
      if (this.#closed || this.#entries.get(key) !== entry || entry.eviction) return false;
      if (
        target.access !== "history" &&
        (entry.runtime?.hub.subscriberCount ?? 0) > 0
      ) {
        // Restore changes provider authority, not just inventory. An open
        // viewer needs the execution actor's new capability baseline. Reuse
        // ordinary acquisition so the same subscribed hub survives
        // replacement. Transient history borrowers do not represent viewers.
        try {
          const restored = await this.acquire(scope, applicationThreadId);
          restored.release();
        } catch (cause) {
          throw new ThreadRuntimeRestoreFailedError(cause);
        }
        return true;
      }
    }
    const publish = (runtime: EstablishedRuntime): Promise<boolean> =>
      runtime.hub.serializeApplicationPublication(async () => {
        if (
          this.#closed ||
          this.#entries.get(key) !== entry ||
          entry.eviction ||
          this.#detached.has(runtime) ||
          runtime.actor.closed
        ) {
          return false;
        }
        // One cache-only capture is enough. Merge against the latest hub after
        // the await, without actor recovery or waiting for a quiet provider.
        const actorState = runtime.actor.peekSnapshotState();
        if (!actorState) return false;
        const captureStart = Date.now();
        const captured = await abortable(
          capture(actorState),
          AbortSignal.any([
            this.#shutdownController.signal,
            entry.establishmentAbort.signal,
          ]),
        );
        if (
          this.#closed ||
          this.#entries.get(key) !== entry ||
          entry.eviction ||
          this.#detached.has(runtime) ||
          runtime.actor.closed
        ) {
          return false;
        }
        // A newer mutation during initial composition needs another capture.
        // Do not publish the already superseded intermediate state.
        if (!entry.applicationOverlayReady && entry.pendingApplicationPublication) {
          return true;
        }
        const generation = runtime.hub.projectionGeneration;
        const current = runtime.hub.snapshot;
        if (!generation || !current) return false;
        if (process.env.SEDES_DEBUG_DELIVERY) {
          console.error(
            `[delivery-capture] thread=${applicationThreadId} ms=${Date.now() - captureStart}`,
          );
        }
        for (const event of createEvents(generation, current, captured)) {
          runtime.hub.publish(event);
        }
        return true;
      });
    if (entry.evictionTimer) {
      clearTimeout(entry.evictionTimer);
      entry.evictionTimer = undefined;
    }
    entry.references += 1;
    try {
      const runtime = entry.runtime;
      if (!runtime || !entry.applicationOverlayReady) {
        // Keep only the latest full-state capture, not a mutation payload.
        // The caller returns immediately even if the provider is still loading.
        entry.pendingApplicationPublication = publish;
        return false;
      }
      return await publish(runtime);
    } finally {
      this.#release(key, entry);
    }
  }

  quiet(
    scope: RequestScope,
    applicationThreadId: string,
  ): {
    readonly hub: ThreadEventHub;
    readonly generation: string;
    publishIfUnowned(
      snapshot: NormalizedThreadSnapshot,
    ): ThreadEventEnvelope | undefined;
    release(): void;
  } {
    const key = scopedKey(scope, applicationThreadId);
    const hubLease = this.#hubs.acquire(scope, applicationThreadId);
    const hub = hubLease.hub;
    const generation = `application-${hub.transportGeneration}`;
    return {
      hub,
      generation,
      publishIfUnowned: (snapshot) => {
        if (this.#entries.has(key)) return undefined;
        return hub.publish({
          type: "snapshot",
          generation,
          snapshot,
        });
      },
      release: hubLease.release,
    };
  }

  dismissNotice(scope: RequestScope, applicationThreadId: string, request: DismissRuntimeNoticeRequest): void {
    this.#hubs.dismissNotice(scope, applicationThreadId, request);
  }

  /** Returns actual provider state unless an application summary requests presentation. */
  async captureLoadedState(
    scope: RequestScope,
    applicationThreadId: string,
    options?: { readonly presentation?: boolean; readonly purpose?: "archive" },
  ): Promise<{
    readonly runState: ThreadRunState;
    readonly backgroundWork?: NormalizedApplicationThreadSummary["backgroundWork"];
    readonly archiveHasLiveWork?: boolean;
  } | undefined> {
    const key = scopedKey(scope, applicationThreadId);
    const entry = this.#entries.get(key);
    if (!entry || entry.eviction) return undefined;
    if (entry.evictionTimer) {
      clearTimeout(entry.evictionTimer);
      entry.evictionTimer = undefined;
    }
    entry.references += 1;
    try {
      // Application summaries are local observers. A runtime entry that is
      // still establishing remotely is not loaded yet; its ready transition
      // will publish the accurate run state later.
      const runtime = entry.runtime;
      if (!runtime || runtime.actor.closed || this.#detached.has(runtime) ||
          (options?.presentation && runtime.actor.readOnly)) {
        return undefined;
      }
      const { runState, backgroundActivity } = runtime.actor.timeline;
      const backgroundWork =
        entry.applicationOverlayReady &&
        !runtime.actor.replacementRequired &&
        !runtime.actor.projectionRecoveryRequired &&
        runState !== "disconnected" &&
        runState !== "reconciling" &&
        backgroundActivity?.state === "known" &&
        backgroundActivity.agents +
          backgroundActivity.commands +
          backgroundActivity.other >
          0
          ? {
              agents: backgroundActivity.agents,
              commands: backgroundActivity.commands,
              other: backgroundActivity.other,
            }
          : undefined;
      return {
        runState: options?.presentation === true && runState === "failed" &&
          this.#isAutomaticModelRetryPending?.(scope, applicationThreadId) === true
          ? "starting" : runState,
        ...(backgroundWork ? { backgroundWork } : {}),
        ...(options?.purpose === "archive" && runtime.actor.archiveHasLiveWork ? { archiveHasLiveWork: true } : {}),
      };
    } finally {
      this.#release(key, entry);
    }
  }

  /**
   * Reads each thread's runtime as it stands, without borrowing, attaching,
   * or waiting. A thread with no runtime, or one being evicted, retired, or
   * closed, is absent.
   */
  observeRuntimes(
    scope: RequestScope,
    applicationThreadIds: readonly string[],
  ): ReadonlyMap<string, ThreadRuntimeObservation> {
    const observed = new Map<string, ThreadRuntimeObservation>();
    for (const applicationThreadId of new Set(applicationThreadIds)) {
      const entry = this.#entries.get(scopedKey(scope, applicationThreadId));
      if (!entry || entry.eviction) continue;
      const runtime = entry.runtime;
      if (!runtime) {
        observed.set(applicationThreadId, { kind: "establishing" });
        continue;
      }
      if (runtime.actor.closed || this.#detached.has(runtime)) continue;
      observed.set(applicationThreadId, {
        kind: "loaded",
        runState: runtime.actor.timeline.runState,
        retirable: runtime.actor.canEvict,
      });
    }
    return observed;
  }

  /**
   * Runs a synchronous commit, such as a database transaction, with every
   * thread's runtime observed in the same turn. Neither a Sedes admission nor
   * provider output can change a runtime between that observation and the
   * commit, so the caller's runtime check and its commit are one operation.
   * Maintenance or eviction already under way for any of the threads settles
   * first. Loaded runtimes are never retired.
   */
  async commitWithRuntimesObserved<Result>(
    scope: RequestScope,
    applicationThreadIds: readonly string[],
    commit: (runtimes: ReadonlyMap<string, ThreadRuntimeObservation>) => Result,
  ): Promise<Result> {
    const keys = [...new Set(applicationThreadIds)].map((applicationThreadId) =>
      scopedKey(scope, applicationThreadId),
    );
    while (true) {
      if (this.#closed) throw new Error("thread_runtime_coordinator_closed");
      const maintenance = keys.flatMap((key) => this.#maintenance.get(key) ?? []);
      if (maintenance.length > 0) {
        const settled = await Promise.allSettled(maintenance);
        for (const [index, result] of settled.entries()) {
          // An unproven retirement keeps its rejected fence installed: that
          // runtime may still be running, so nothing can be committed past it.
          if (
            result.status === "rejected" &&
            keys.some((key) => this.#maintenance.get(key) === maintenance[index])
          ) {
            throw result.reason;
          }
        }
        continue;
      }
      const evictions = keys.flatMap((key) => {
        const entry = this.#entries.get(key);
        return entry?.eviction ? [{ key, entry, eviction: entry.eviction }] : [];
      });
      if (evictions.length > 0) {
        const settled = await Promise.allSettled(
          evictions.map(({ key, entry, eviction }) =>
            this.#settleEviction(key, entry, eviction),
          ),
        );
        for (const [index, result] of settled.entries()) {
          // A failed eviction left installed is a retirement whose close was
          // not proved: it fences its entry like an unproven maintenance
          // fence, and re-reading it would only observe the same rejection.
          const { key, entry, eviction } = evictions[index]!;
          if (
            result.status === "rejected" &&
            this.#entries.get(key) === entry &&
            entry.eviction === eviction
          ) {
            throw result.reason instanceof ThreadRuntimeRetirementUnprovenError
              ? result.reason
              : new ThreadRuntimeRetirementUnprovenError(result.reason);
          }
        }
        continue;
      }
      return commit(this.observeRuntimes(scope, applicationThreadIds));
    }
  }

  /** Captures the exact loaded runtime generation used as force-reset CAS evidence. */
  async captureLoadedRuntime(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<ThreadForceResetConversationRuntimeBlocker | undefined> {
    const key = scopedKey(scope, applicationThreadId);
    const entry = this.#entries.get(key);
    if (!entry || entry.eviction) {
      const generation = this.#actors.captureUnprojectedGeneration(scope, applicationThreadId);
      return generation ? { kind: "conversation_runtime", threadId: applicationThreadId, generation, runState: "starting" } : undefined;
    }
    if (entry.evictionTimer) {
      clearTimeout(entry.evictionTimer);
      entry.evictionTimer = undefined;
    }
    entry.references += 1;
    try {
      const runtime = entry.runtime;
      if (!runtime) {
        return {
          kind: "conversation_runtime",
          threadId: applicationThreadId,
          generation: entry.generation,
          runState: "starting",
        };
      }
      if (runtime.actor.closed) return undefined;
      const timeline = runtime.actor.timeline;
      return {
        kind: "conversation_runtime",
        threadId: applicationThreadId,
        generation: timeline.generation,
        runState: timeline.runState,
        ...(timeline.activeTurnId
          ? { activeTurnId: timeline.activeTurnId }
          : {}),
        ...(timeline.backgroundActivity
          ? { backgroundActivity: timeline.backgroundActivity }
          : {}),
      };
    } finally {
      this.#release(key, entry);
    }
  }

  /**
   * Retires exactly the runtime generation admitted by force-reset commit,
   * then attaches its replacement to the retained thread hub. A failed close
   * leaves the entry fenced so no competing runtime can be established.
   */
  async forceResetLoadedRuntime(
    scope: RequestScope,
    applicationThreadId: string,
    expected: ThreadForceResetConversationRuntimeBlocker,
  ): Promise<boolean> {
    const key = scopedKey(scope, applicationThreadId);
    const entry = this.#entries.get(key);
    if (!entry || entry.eviction) {
      const generation = this.#actors.captureUnprojectedGeneration(scope, applicationThreadId);
      if (!generation || expected.generation !== generation || expected.runState !== "starting" || expected.activeTurnId !== undefined) return false;
      await this.runWithRuntimeDetached(scope, applicationThreadId, expected, async () => undefined);
      return true;
    }
    const runtime = entry.runtime;
    if (
      runtime
        ? !runtimeMatches(runtime, expected)
        : expected.generation !== entry.generation ||
          expected.runState !== "starting" ||
          expected.activeTurnId !== undefined
    ) {
      return false;
    }
    if (entry.evictionTimer) clearTimeout(entry.evictionTimer);
    entry.evictionTimer = undefined;

    // Install the fence before awaiting close so concurrent acquisition waits
    // for this exact retirement instead of borrowing the closing actor.
    let beginRetirement!: () => void;
    const retirementGate = new Promise<void>((resolve) => {
      beginRetirement = resolve;
    });
    const retirement = (async () => {
      await retirementGate;
      if (!runtime) {
        entry.establishmentAbort.abort(new Error("thread_runtime_force_reset"));
        try {
          await entry.promise;
        } catch (error) {
          // Establishment owns abort cleanup. Its expected rejection proves
          // that cleanup completed before this entry can be replaced.
          if (error !== entry.establishmentAbort.signal.reason) throw error;
        }
      } else {
        runtime.unsubscribeActorClosed();
        await runtime.actor.close();
        if (!runtime.actor.replacementSafe) {
          throw new Error("conversation_actor_close_unproven");
        }
        await this.#dispose(runtime);
      }
      if (this.#entries.get(key) === entry) this.#entries.delete(key);
    })();
    entry.eviction = retirement;
    beginRetirement();
    await retirement;

    // Reattachment deliberately uses acquire: it resolves the same
    // application thread and binds the new actor into the existing retained
    // hub. The explicit replacement closes any gap left by provider startup.
    const replacement = await this.acquire(scope, applicationThreadId);
    try {
      await replacement.publishAuthoritativeReplacement();
    } finally {
      replacement.release();
    }
    return true;
  }

  /**
   * Re-baselines the retained thread hub from the already-loaded actor without
   * attaching a dormant backend or asking the provider for fresh state.
   * Maintenance mutations use this when an application-only incremental could
   * otherwise preserve a stale provider-owned run state in the hub.
   */
  async publishAuthoritativeReplacementIfLoaded(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<boolean> {
    const key = scopedKey(scope, applicationThreadId);
    const entry = this.#entries.get(key);
    if (!entry || entry.eviction) return false;
    if (entry.evictionTimer) {
      clearTimeout(entry.evictionTimer);
      entry.evictionTimer = undefined;
    }
    entry.references += 1;
    try {
      // `IfLoaded` is literal. A pending establishment may still be performing
      // provider work, so force-reset publication must not wait for or own it.
      const runtime = entry.runtime;
      if (!runtime) return false;
      await runtime.bridge.publishAuthoritativeReplacement();
      return true;
    } finally {
      this.#release(key, entry);
    }
  }

  close(): Promise<void> {
    this.#closePromise ??= this.#performClose();
    return this.#closePromise;
  }

  /** Bounded-shutdown local phase; actor/backend owners close in later phases. */
  closeForShutdown(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    this.#shutdownController.abort(new Error("thread_runtime_shutdown"));
    const entries = [...this.#entries.values()];
    for (const entry of entries) {
      if (entry.evictionTimer) clearTimeout(entry.evictionTimer);
      entry.establishmentAbort.abort(new Error("thread_runtime_shutdown"));
      if (entry.runtime) this.#detach(entry.runtime);
      else {
        void entry.promise.then(
          (runtime) => this.#detach(runtime),
          () => undefined,
        );
      }
    }
    this.#entries.clear();
    this.#closePromise = Promise.resolve();
    return this.#closePromise;
  }

  async #performClose(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#shutdownController.abort(new Error("thread_runtime_close"));
    const entries = [...this.#entries.values()];
    for (const entry of entries) {
      if (entry.evictionTimer) clearTimeout(entry.evictionTimer);
      entry.establishmentAbort.abort(new Error("thread_runtime_close"));
    }
    const results = await Promise.allSettled(
      entries.map(
        async ({ promise, eviction }) =>
          eviction ?? this.#dispose(await promise),
      ),
    );
    this.#entries.clear();
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        "One or more thread runtimes did not close cleanly.",
      );
    }
  }

  async #establish(
    scope: RequestScope,
    applicationThreadId: string,
    signal: AbortSignal,
    onTargetResolved: (access: "execution" | "history") => void,
  ): Promise<EstablishedRuntime> {
    signal.throwIfAborted();
    const target = await abortable(
      this.#targets.resolve(scope, applicationThreadId),
      signal,
    );
    signal.throwIfAborted();
    onTargetResolved(target.access ?? "execution");
    const actorAcquisition = this.#actors.acquire(target, {
      idleRelease: "evict",
    });
    void actorAcquisition.then(
      (acquired) => {
        if (signal.aborted) acquired.release();
      },
      () => undefined,
    );
    const acquired = await abortable(actorAcquisition, signal);
    if (signal.aborted) {
      acquired.release();
      throw signal.reason;
    }
    const hubLease = this.#hubs.acquire(scope, applicationThreadId);
    const hub = hubLease.hub;
    let bridge: ConversationEventBridgeBinding | undefined;
    let bridgeReady = false;
    let bridgeRecovery: Promise<void> | undefined;
    let interaction: InteractionBrokerBinding | undefined;
    let unsubscribeApplicationSummary: () => void = () => undefined;
    let unsubscribeSubscriberCount: () => void = () => undefined;
    let unsubscribeActorClosed: () => void = () => undefined;
    try {
      bridge = this.#bridge.bind({
        scope,
        applicationThreadId,
        actor: acquired.actor,
        hub,
        captureAuthoritativeState: () => acquired.actor.captureSnapshotState(),
        onFailure: () => {
          if (!bridgeReady || !bridge || bridgeRecovery) {
            return bridgeRecovery;
          }
          const recovery = bridge
            .publishAuthoritativeReplacement()
            .then(() => undefined);
          const tracked = recovery.finally(() => {
            if (bridgeRecovery === tracked) bridgeRecovery = undefined;
          });
          bridgeRecovery = tracked;
          return bridgeRecovery;
        },
      });
      interaction = this.#interactions.bind(
        scope,
        applicationThreadId,
        acquired.actor,
        bridge,
      );
      const summarySubscription = hub.subscribeInternal(({ event }) => {
        if (
          event.type === "snapshot" ||
          event.type === "run_state" ||
          event.type === "background_activity_changed"
        ) {
          this.#runtimeStateChanged(scopedKey(scope, applicationThreadId), hub);
        }
        // A replacement snapshot can carry the settled state instead of a
        // run-state event (for example, when the backend requires a
        // resnapshot while a stopped turn ends). Settlement hooks are
        // idempotent, so observe both.
        if (!acquired.actor.readOnly && (
          (event.type === "run_state" &&
            (event.state === "idle" || event.state === "failed")) ||
          (event.type === "snapshot" &&
            (event.snapshot.runState === "idle" ||
              event.snapshot.runState === "failed"))
        )) {
          try {
            const dispatch = this.#onAuthoritativeSettled?.(
              scope,
              applicationThreadId,
            );
            if (dispatch) void dispatch.catch(() => undefined);
          } catch {
            // The durable queue remains authoritative and startup recovery
            // replays it if this live idle observer cannot dispatch.
          }
        }
        if (
          event.type === "snapshot" ||
          event.type === "run_state" ||
          event.type === "queue_changed" ||
          event.type === "thread_changed" ||
          event.type === "attention_changed" ||
          event.type === "background_activity_changed" ||
          // Projection-recovery failure reports its stale boundary via a notice.
          event.type === "notice"
        ) {
          try {
            const publication = this.#onThreadChanged?.(
              scope,
              applicationThreadId,
            );
            if (publication) void publication.catch(() => undefined);
          } catch {
            // Application summary publication is an observer; bootstrap is
            // authoritative if its live update fails.
          }
        }
      });
      unsubscribeApplicationSummary = summarySubscription.close;
      const key = scopedKey(scope, applicationThreadId);
      unsubscribeSubscriberCount = hub.onSubscriberCountChanged(() =>
        this.#subscriberCountChanged(key, hub),
      );
      let runtime: EstablishedRuntime | undefined;
      unsubscribeActorClosed =
        acquired.actor.onClosed?.(() => {
          if (runtime) this.#runtimeActorClosed(key, runtime);
        }) ?? (() => undefined);
      await abortable(bridge.ready, signal);
      bridgeReady = true;
      interaction.publishPending();
      runtime = {
        scope,
        applicationThreadId,
        actor: acquired.actor,
        executionEnvironmentId: target.binding.executionEnvironmentId,
        actorRelease: acquired.release,
        bridge,
        interaction,
        hub,
        releaseHub: hubLease.release,
        unsubscribeApplicationSummary,
        unsubscribeSubscriberCount,
        unsubscribeActorClosed,
      };
      return runtime;
    } catch (error) {
      const failures: unknown[] = [error];
      if (interaction) {
        try {
          if (signal.aborted) interaction.detach();
          else await interaction.release();
        } catch (releaseError) {
          failures.push(releaseError);
        }
      }
      unsubscribeSubscriberCount();
      unsubscribeApplicationSummary();
      unsubscribeActorClosed();
      if (bridge) {
        try {
          if (signal.aborted) bridge.detach();
          else await bridge.release();
        } catch (releaseError) {
          failures.push(releaseError);
        }
      }
      acquired.release();
      hubLease.release();
      if (failures.length === 1) throw error;
      throw new AggregateError(
        failures,
        "Thread runtime establishment cleanup failed.",
        { cause: error },
      );
    }
  }

  #release(key: string, entry: RuntimeEntry): void {
    if (this.#entries.get(key) !== entry || entry.references === 0) return;
    entry.references -= 1;
    if (
      entry.references > 0 ||
      this.#closed ||
      (entry.runtime?.hub.subscriberCount ?? 0) > 0
    ) {
      return;
    }
    this.#reconcileEviction(key, entry);
  }

  #subscriberCountChanged(key: string, hub: ThreadEventHub): void {
    if (this.#closed) return;
    const entry = this.#entries.get(key);
    if (!entry || entry.eviction || entry.runtime?.hub !== hub) return;
    this.#reconcileEviction(key, entry);
  }

  #runtimeStateChanged(key: string, hub: ThreadEventHub): void {
    if (this.#closed) return;
    const entry = this.#entries.get(key);
    if (!entry || entry.eviction || entry.runtime?.hub !== hub) return;
    this.#reconcileEviction(key, entry);
  }

  /**
   * Waits for an installed eviction. Every successful eviction removes its
   * entry, so one still installed after it settles is stale: drop it instead
   * of letting waiters re-await the settled promise in an endless microtask
   * loop that starves timers and I/O.
   */
  async #settleEviction(
    key: string,
    entry: RuntimeEntry,
    eviction: Promise<void>,
  ): Promise<void> {
    await eviction;
    if (this.#entries.get(key) === entry && entry.eviction === eviction) {
      this.#entries.delete(key);
    }
  }

  #runtimeActorClosed(key: string, runtime: EstablishedRuntime): void {
    const entry = this.#entries.get(key);
    if (!entry || entry.runtime !== runtime) return;
    if (entry.evictionTimer) clearTimeout(entry.evictionTimer);
    entry.evictionTimer = undefined;
    entry.eviction ??= this.#dispose(runtime).then(() => {
      if (this.#entries.get(key) === entry) this.#entries.delete(key);
    });
    void entry.eviction.catch(() => undefined);
  }

  async #retireForReplacement(
    key: string,
    entry: RuntimeEntry,
    runtime: EstablishedRuntime,
  ): Promise<void> {
    if (this.#entries.get(key) !== entry) {
      await entry.eviction;
      return;
    }
    if (entry.evictionTimer) clearTimeout(entry.evictionTimer);
    entry.evictionTimer = undefined;
    entry.eviction ??= this.#dispose(runtime).finally(() => {
      if (this.#entries.get(key) === entry) this.#entries.delete(key);
    });
    await entry.eviction;
  }

  #reconcileEviction(key: string, entry: RuntimeEntry): void {
    if (this.#closed || this.#entries.get(key) !== entry) {
      if (entry.evictionTimer) {
        clearTimeout(entry.evictionTimer);
        entry.evictionTimer = undefined;
      }
      return;
    }
    if (
      (entry.runtime?.hub.subscriberCount ?? 0) > 0 ||
      !(entry.runtime && canAutomaticallyRelease(entry.runtime))
    ) {
      entry.idleSince = undefined;
      if (entry.evictionTimer) {
        clearTimeout(entry.evictionTimer);
        entry.evictionTimer = undefined;
      }
      return;
    }
    if (entry.references > 0) {
      if (entry.evictionTimer) {
        clearTimeout(entry.evictionTimer);
        entry.evictionTimer = undefined;
      }
      return;
    }
    if (entry.evictionTimer || this.#closed) return;
    entry.idleSince ??= Date.now();
    entry.evictionTimer = setTimeout(
      () => {
        entry.evictionTimer = undefined;
        void this.#evictIfIdle(key, entry).catch(() => undefined);
      },
      Math.max(0, entry.idleSince + this.#retentionMilliseconds - Date.now()),
    );
    entry.evictionTimer.unref();
  }

  async #evictIfIdle(key: string, entry: RuntimeEntry): Promise<void> {
    if (
      this.#closed ||
      this.#entries.get(key) !== entry ||
      entry.references > 0 ||
      (entry.runtime?.hub.subscriberCount ?? 0) > 0
    ) {
      return;
    }
    const runtime = await entry.promise;
    if (
      this.#closed ||
      this.#entries.get(key) !== entry ||
      entry.references > 0 ||
      runtime.hub.subscriberCount > 0
    ) {
      return;
    }
    if (!canAutomaticallyRelease(runtime)) {
      return;
    }
    const eviction = this.#dispose(runtime, "automatic");
    entry.eviction = eviction;
    try {
      await eviction;
    } finally {
      if (this.#entries.get(key) === entry) this.#entries.delete(key);
    }
  }

  #tryStartPressureRetirement(
    key: string,
    expectedEntry: RuntimeEntry,
  ): Promise<void> | undefined {
    if (
      this.#closed ||
      this.#maintenance.has(key) ||
      this.#entries.get(key) !== expectedEntry ||
      expectedEntry.eviction ||
      expectedEntry.references > 0 ||
      !expectedEntry.runtime ||
      expectedEntry.runtime.hub.subscriberCount > 0 ||
      !canAutomaticallyRelease(expectedEntry.runtime)
    ) {
      return undefined;
    }
    if (expectedEntry.evictionTimer) {
      clearTimeout(expectedEntry.evictionTimer);
      expectedEntry.evictionTimer = undefined;
    }
    let begin!: () => void;
    const gate = new Promise<void>((resolve) => {
      begin = resolve;
    });
    let retirementProven = false;
    let runtimeWasBusy = false;
    let maintenance!: Promise<void>;
    maintenance = (async () => {
      await gate;
      try {
        await this.#retireClaimedRuntime(key, expectedEntry);
      } catch (error) {
        runtimeWasBusy = error instanceof ThreadRuntimeNotIdleError;
        if (runtimeWasBusy) {
          throw new ConversationRuntimeReclamationRaceError();
        }
        if (error instanceof ThreadRuntimeRetirementUnprovenError) {
          throw error;
        }
        throw new ThreadRuntimeRetirementUnprovenError(error);
      }
      retirementProven = true;
    })();
    this.#maintenance.set(key, maintenance);
    expectedEntry.eviction = maintenance;
    begin();
    void maintenance
      .finally(() => {
        if (
          (retirementProven || runtimeWasBusy) &&
          this.#maintenance.get(key) === maintenance
        ) {
          this.#maintenance.delete(key);
        }
        if (
          runtimeWasBusy &&
          this.#entries.get(key) === expectedEntry &&
          expectedEntry.eviction === maintenance
        ) {
          expectedEntry.eviction = undefined;
          this.#reconcileEviction(key, expectedEntry);
        }
      })
      .catch(() => undefined);
    return maintenance;
  }

  async #retireClaimedRuntime(key: string, entry: RuntimeEntry): Promise<void> {
    if (this.#entries.get(key) !== entry) {
      if (this.#closed) return;
      throw new ThreadRuntimeNotIdleError();
    }
    if (
      entry.references > 0 ||
      !entry.runtime ||
      entry.runtime.hub.subscriberCount > 0
    ) {
      throw new ThreadRuntimeNotIdleError();
    }
    const runtime = entry.runtime;
    if (!canAutomaticallyRelease(runtime)) throw new ThreadRuntimeNotIdleError();
    await this.#dispose(runtime, "automatic");
    if (this.#entries.get(key) === entry) this.#entries.delete(key);
  }

  async #releaseIdleRuntime(key: string, purpose: "idle" | "archive" | "provider_replaced" = "idle"): Promise<void> {
    while (true) {
      const entry = this.#entries.get(key);
      if (!entry) return;
      if (entry.eviction) {
        await this.#settleEviction(key, entry, entry.eviction);
        continue;
      }
      if (entry.evictionTimer) clearTimeout(entry.evictionTimer);
      entry.evictionTimer = undefined;
      const runtime = entry.runtime;
      if (!runtime) {
        const reason = new Error("thread_runtime_maintenance");
        entry.establishmentAbort.abort(reason);
        try {
          await entry.promise;
          // Establishment may have crossed its last abort boundary. Its then
          // handler publishes `entry.runtime`; loop so that exact runtime is
          // closed instead of dropping the map entry and leaking its lease.
          continue;
        } catch (error) {
          if (error !== reason) throw error;
        }
        if (this.#entries.get(key) === entry) this.#entries.delete(key);
        continue;
      }
      if (!(purpose === "archive" ? runtime.actor.canRetireForArchive
        : purpose === "provider_replaced" ? runtime.actor.canRetireAfterProviderReplacement
        : runtime.actor.canEvict)) throw new ThreadRuntimeNotIdleError();
      await this.#dispose(runtime, purpose === "archive" ? "archive" : "ordinary");
      if (this.#entries.get(key) === entry) this.#entries.delete(key);
    }
  }

  async #releasePreviewedRuntime(
    key: string,
    expected: ThreadForceResetConversationRuntimeBlocker | undefined,
  ): Promise<void> {
    const entry = this.#entries.get(key);
    if (!entry) {
      if (expected) throw new ConversationActorRetirementStaleError();
      return;
    }
    if (!expected || entry.eviction) throw new ConversationActorRetirementStaleError();
    if (entry.references > 0) throw new ThreadRuntimeNotIdleError();
    if (entry.evictionTimer) clearTimeout(entry.evictionTimer);
    entry.evictionTimer = undefined;
    if (!entry.runtime) {
      if (expected.generation !== entry.generation || expected.runState !== "starting") {
        throw new ConversationActorRetirementStaleError();
      }
      const reason = new Error("thread_runtime_maintenance");
      entry.establishmentAbort.abort(reason);
      try {
        await entry.promise;
      } catch (error) {
        if (error !== reason) throw error;
        if (this.#entries.get(key) === entry) this.#entries.delete(key);
        return;
      }
      // A runtime that crossed the final establishment boundary has different
      // actor evidence and needs a fresh preview before an active close.
      throw new ConversationActorRetirementStaleError();
    }
    if (!runtimeMatches(entry.runtime, expected)) {
      throw new ConversationActorRetirementStaleError();
    }
    await this.#dispose(entry.runtime);
    if (this.#entries.get(key) === entry) this.#entries.delete(key);
  }

  #dispose(runtime: EstablishedRuntime, purpose: "automatic" | "archive" | "ordinary" = "ordinary"): Promise<void> {
    const existing = this.#disposals.get(runtime);
    if (existing) return existing;
    const disposal = this.#disposeBindings(runtime, purpose);
    // Actor closure and explicit maintenance can reach the same bindings.
    // Share their actual cleanup result, including an unproven failure.
    this.#disposals.set(runtime, disposal);
    return disposal;
  }

  async #disposeBindings(runtime: EstablishedRuntime, purpose: "automatic" | "archive" | "ordinary"): Promise<void> {
    if (this.#detached.has(runtime)) return;
    this.#detached.add(runtime);
    // Publish after fencing reads, before asynchronous teardown. A late old
    // generation's cleanup cannot clear a replacement runtime's summary.
    const entry = this.#entries.get(
      scopedKey(runtime.scope, runtime.applicationThreadId),
    );
    if (!this.#closed && entry?.runtime === runtime) {
      try {
        const publication = this.#onThreadChanged?.(
          runtime.scope,
          runtime.applicationThreadId,
        );
        if (publication) void publication.catch(() => undefined);
      } catch {
        // Application bootstrap remains authoritative if the observer fails.
      }
    }
    const failures: unknown[] = [];
    try {
      runtime.unsubscribeActorClosed();
    } catch (error) {
      failures.push(error);
    }
    try {
      runtime.unsubscribeSubscriberCount();
    } catch (error) {
      failures.push(error);
    }
    try {
      runtime.unsubscribeApplicationSummary();
    } catch (error) {
      failures.push(error);
    }
    try {
      if (purpose === "archive" || purpose === "automatic" && runtime.actor.automaticEviction === "client_detach") {
        // Archive never answers or cancels a provider interaction that arrived
        // during detach. The actor/owner checks still refuse outstanding work.
        runtime.interaction.detach();
      }
      else await runtime.interaction.release();
    } catch (error) {
      failures.push(error);
    }
    try {
      await runtime.bridge.release();
    } catch (error) {
      failures.push(error);
    }
    runtime.actorRelease();
    runtime.releaseHub();
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        "Thread runtime bindings did not close cleanly.",
      );
    }
  }

  #detach(runtime: EstablishedRuntime): void {
    if (this.#detached.has(runtime)) return;
    this.#detached.add(runtime);
    try {
      runtime.unsubscribeActorClosed();
    } catch {
      // Local detachment continues; later owners retain their safety gates.
    }
    try {
      runtime.unsubscribeSubscriberCount();
    } catch {
      // Local detachment continues; later owners retain their safety gates.
    }
    try {
      runtime.unsubscribeApplicationSummary();
    } catch {
      // Local detachment continues; later owners retain their safety gates.
    }
    runtime.interaction.detach();
    runtime.bridge.detach();
    runtime.actorRelease();
    runtime.releaseHub();
  }
}

function runtimeMatches(
  runtime: EstablishedRuntime,
  expected: ThreadForceResetConversationRuntimeBlocker,
): boolean {
  if (runtime.actor.closed) return false;
  const timeline = runtime.actor.timeline;
  return (
    timeline.generation === expected.generation &&
    timeline.runState === expected.runState &&
    timeline.activeTurnId === expected.activeTurnId
  );
}

async function abortable<T>(
  value: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      value,
      new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}
