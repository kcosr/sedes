import { randomUUID } from "node:crypto";
import type { SteerTarget } from "../../shared/protocol/conversation.js";
import { BackendError } from "../backends/contracts.js";
import { QueuePauseRepository } from "../db/repositories/queue-pause-repository.js";
import type { InventoryRepository } from "../db/repositories/inventory-repository.js";
import { SubmissionCompletionRepository } from "../db/repositories/submission-completion-repository.js";
import { ConversationOperationRepository } from "../db/repositories/conversation-operation-repository.js";
import {
  type QueuedInputRepository,
  SteerBlockedByEarlierInputError,
} from "../db/repositories/queued-input-repository.js";
import {
  completionCallbackText,
  type ReadyThreadCompletionCallback,
  type ThreadCompletionCallbackRepository,
} from "../db/repositories/thread-completion-callback-repository.js";
import type { RequestScope } from "../identity/identity-provider.js";
import { DomainError } from "../domain/errors.js";
import { AgentRequestNotices, agentRequestText, type ListAgentRequests } from "./agent-request-notices.js";
import { boundDisplayText } from "./payload-policy.js";
import type {
  QueueDispatchScheduler,
  QueuedInputDispatcher,
} from "./queued-input-dispatcher.js";
import type { QueuedInputConversationGateway } from "./queued-input-conversation-gateway.js";

type AcquireRequestWorker = (scope: RequestScope, workerThreadId: string) => Promise<(() => void) | undefined>;
type DeliveredResult = (scope: RequestScope, result: ReadyThreadCompletionCallback) => void;

type CallbackQueue = Pick<QueuedInputDispatcher, "whenRecovered" | "enqueueAdmitted" | "dispatchAdmitted">;

// Bound the gap between a durable Submit acceptance and its first live turn.
// A provider waiting for an explicit answer has a separate event-driven wait.
const SUBMIT_START_TIMEOUT_MS = 10_000;
const PLANNING_TIMEOUT_MS = 60_000;
const MAX_PLANNING_DELAY_MS = 16_000;

type CallbackWait = {
  readonly callbackId: string;
  wakePending: boolean;
  planning?: {
    readonly deadlineAt: number;
    readonly delay: number;
    readonly timer: unknown;
    phase: "waiting" | "checked" | "due";
  };
  startup?: {
    readonly submitId: string;
    readonly ownerGeneration: string;
    readonly timer: unknown;
    expired: boolean;
  };
};

function waitKey(scope: RequestScope, threadId: string): string {
  return `${scope.tenantId}\0${scope.principalId}\0${threadId}`;
}

const retryScheduler: QueueDispatchScheduler = {
  schedule(delayMilliseconds, callback) {
    const handle = setTimeout(callback, delayMilliseconds);
    handle.unref?.();
    return handle;
  },
  cancel(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

type CallbackDeliveryPlan = {
  readonly expectedThreadRevision: number;
} & ({ readonly mode: "submit" | "queue" } | { readonly mode: "steer"; readonly target: SteerTarget });

type CallbackAdmission = {
  readonly materialized: readonly ReadyThreadCompletionCallback[];
  readonly wait: boolean;
  readonly retry: boolean;
  readonly dispatch: "queue" | "steer" | undefined;
};

/**
 * Converts finalized completion obligations into the existing durable input
 * queue. The queue remains the only owner of provider delivery and recovery.
 */
export class ThreadCompletionCallbackDispatcher {
  readonly #notices?: AgentRequestNotices;
  readonly #acquireRequestWorker?: AcquireRequestWorker;
  readonly #observingWorkers = new Map<string, Promise<void>>();
  readonly #waitingWorkers = new Set<string>();
  readonly #callbacks: ThreadCompletionCallbackRepository;
  readonly #inventory: InventoryRepository;
  readonly #repository: QueuedInputRepository;
  readonly #completions: SubmissionCompletionRepository;
  readonly #operations: ConversationOperationRepository;
  readonly #pauses: QueuePauseRepository;
  readonly #gateway: QueuedInputConversationGateway;
  readonly #queue: CallbackQueue;
  readonly #now: () => number;
  readonly #retryScheduler: QueueDispatchScheduler;
  readonly #retryDelayMilliseconds: number;
  readonly #onResultDelivered?: DeliveredResult;
  readonly #scheduleSettleRefresh?: (scope: RequestScope, threadId: string) => void;
  readonly #onRetryError: (error: unknown) => void;
  readonly #callerTails = new Map<string, Promise<void>>();
  readonly #retryTimers = new Map<string, unknown>();
  readonly #waiting = new Map<string, CallbackWait>();
  #closed = false;

  constructor(input: {
    readonly callbacks: ThreadCompletionCallbackRepository;
    readonly listAgentRequests?: ListAgentRequests;
    readonly acquireRequestWorker?: AcquireRequestWorker;
    readonly inventory: InventoryRepository;
    readonly repository: QueuedInputRepository;
    readonly gateway: QueuedInputConversationGateway;
    readonly queue: CallbackQueue;
    readonly now?: () => number;
    readonly retryScheduler?: QueueDispatchScheduler;
    readonly retryDelayMilliseconds?: number;
    readonly onResultDelivered?: DeliveredResult;
    readonly scheduleSettleRefresh?: (scope: RequestScope, threadId: string) => void;
    readonly onRetryError?: (error: unknown) => void;
  }) {
    if (
      input.callbacks.database !== input.inventory.database ||
      input.callbacks.database !== input.repository.database
    ) {
      throw new Error("completion_callback_dispatcher_database_mismatch");
    }
    this.#callbacks = input.callbacks;
    this.#acquireRequestWorker = input.acquireRequestWorker;
    if (input.listAgentRequests) this.#notices = new AgentRequestNotices(input.repository, input.listAgentRequests);
    this.#inventory = input.inventory;
    this.#repository = input.repository;
    this.#completions = new SubmissionCompletionRepository(input.repository.database);
    this.#operations = new ConversationOperationRepository(input.repository.database);
    this.#pauses = new QueuePauseRepository(input.repository.database);
    this.#gateway = input.gateway;
    this.#queue = input.queue;
    this.#now = input.now ?? Date.now;
    this.#retryScheduler = input.retryScheduler ?? retryScheduler;
    this.#retryDelayMilliseconds = input.retryDelayMilliseconds ?? 1_000;
    this.#onResultDelivered = input.onResultDelivered;
    this.#scheduleSettleRefresh = input.scheduleSettleRefresh;
    this.#onRetryError = input.onRetryError ?? (() => undefined);
    if (
      !Number.isSafeInteger(this.#retryDelayMilliseconds) ||
      this.#retryDelayMilliseconds < 1
    ) {
      throw new Error("completion_callback_retry_delay_invalid");
    }
  }

  /** Materializes and immediately lets the normal queue attempt delivery. */
  async deliverReady(scope: RequestScope): Promise<void> {
    if (this.#closed) throw new Error("completion_callback_dispatcher_closed");
    await this.#queue.whenRecovered(scope);
    if (this.#closed) return;
    const heads = this.#callbacks.readyCallerHeads(scope);
    const workers = this.#notices?.workers(scope) ?? [];
    const keys = new Set([...heads.keys()].map(id => waitKey(scope, id)));
    for (const [key, wait] of this.#waiting) {
      if (key.startsWith(waitKey(scope, "")) && !keys.has(key) && !this.#notices?.hasPending(scope, wait.callbackId)) {
        this.#clearWait(key);
      }
    }
    // Serialize only within one caller. A slow target lookup or Submit must
    // not hold up results for unrelated callers, including a later wake.
    const results = await Promise.allSettled([
      ...[...heads].map(([threadId, callbackId]) =>
        this.#serializeCaller(scope, threadId, () => this.#materializeCaller(scope, threadId, callbackId)),
      ),
      ...workers.map(worker => this.#deliverWorker(scope, worker)),
    ]);
    const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (failures.length > 0) {
      throw new AggregateError(failures, "One or more completion callbacks could not be materialized.");
    }
  }

  /** An actor can signal several live requests in one snapshot. Admit them
   * together after the current mailbox operation without waiting on it. */
  onWorkerRequestsChanged(scope: RequestScope, workerThreadId: string): void {
    if (!this.#notices || this.#closed || this.#observingWorkers.has(waitKey(scope, workerThreadId))) return;
    void this.#deliverWorker(scope, workerThreadId).catch(this.#onRetryError);
  }

  /** A worker may have blocked before the grant was enabled. Recovery and
   * live events share one acquisition, including events emitted on binding. */
  #deliverWorker(scope: RequestScope, workerThreadId: string): Promise<void> {
    const key = waitKey(scope, workerThreadId);
    const prior = this.#observingWorkers.get(key);
    if (prior) return prior;
    const task = Promise.resolve().then(async () => {
      let release: (() => void) | undefined;
      try {
        await this.#queue.whenRecovered(scope);
        if (this.#closed) return;
        release = await this.#acquireRequestWorker?.(scope, workerThreadId);
      } catch (error) {
        this.#scheduleRetry(scope);
        this.#onRetryError(error);
        return;
      } finally {
        // A resolution during admission must be able to withdraw the wake.
        this.#observingWorkers.delete(key);
      }
      try {
        if (this.#closed) return;
        const heads = this.#observeWorker(scope, workerThreadId);
        await Promise.all([...heads].map(([caller, id]) => this.#serializeCaller(scope, caller, () =>
          this.#materializeCaller(scope, caller, id),
        )));
      } finally {
        release?.();
      }
    });
    this.#observingWorkers.set(key, task);
    return task;
  }

  #observeWorker(scope: RequestScope, workerThreadId: string): Map<string, string> {
    const key = waitKey(scope, workerThreadId);
    const { heads, cancelled, waiting } = this.#notices!.observe(scope, workerThreadId, this.#now());
    if (waiting) this.#waitingWorkers.add(key);
    else this.#waitingWorkers.delete(key);
    for (const caller of cancelled) {
      void this.#queue.dispatchAdmitted(scope, caller).catch(this.#onRetryError);
    }
    return heads;
  }

  /** Called inside Stop settlement. Inspect committed reports even if the
   * caller has no listener yet, and publish only after the outer commit. */
  admitOnSettlement(scope: RequestScope, threadId: string): (() => void) | undefined {
    if (this.#closed) return;
    if (!this.#callbacks.database.inTransaction) throw new Error("callback_settlement_requires_transaction");
    const admission = this.#admitReady(scope, threadId, "stopped");
    return () => {
      this.#afterAdmission(scope, threadId, admission);
      void this.#serializeCaller(scope, threadId, () =>
        this.#publishAdmission(scope, threadId, admission),
      ).catch(this.#onRetryError);
    };
  }

  /** The queue and actor signal changes without awaiting work on their own mailboxes. */
  onInputStateChanged(scope: RequestScope, threadId: string): void {
    const key = waitKey(scope, threadId);
    if (this.#waitingWorkers.has(key)) this.onWorkerRequestsChanged(scope, threadId);
    const wait = this.#waiting.get(key);
    if (this.#closed || !wait || wait.wakePending || wait.planning?.phase === "checked") return;
    wait.wakePending = true;
    void this.#serializeCaller(scope, threadId, async () => {
      if (this.#closed || this.#waiting.get(key) !== wait || !wait.wakePending) return;
      wait.wakePending = false;
      await this.#materializeCaller(scope, threadId, wait.callbackId, "wake");
    }).catch(this.#onRetryError);
  }

  #clearWait(key: string): void {
    const wait = this.#waiting.get(key);
    if (!wait) return;
    if (wait.startup) this.#retryScheduler.cancel(wait.startup.timer);
    this.#clearPlanning(wait);
    this.#waiting.delete(key);
  }

  #clearPlanning(wait: CallbackWait): void {
    if (!wait.planning) return;
    this.#retryScheduler.cancel(wait.planning.timer);
    delete wait.planning;
  }

  /** Keep the report registered until its caller can supply an initial delivery target. */
  #deferPlanning(scope: RequestScope, threadId: string, wait: CallbackWait): boolean {
    const key = waitKey(scope, threadId);
    if (this.#closed || wait.startup || this.#waiting.get(key) !== wait) return false;
    const prior = wait.planning;
    const now = this.#now();
    const deadlineAt = prior?.deadlineAt ?? now + PLANNING_TIMEOUT_MS;
    if (now >= deadlineAt) return false;
    if (prior && prior.phase !== "due") {
      // A signal can wake the caller once per interval. A failed early read
      // keeps the existing timer, even when acquisition emits more activity.
      prior.phase = "checked";
      return true;
    }
    const delay = Math.min(
      prior ? prior.delay * 2 : this.#retryDelayMilliseconds,
      MAX_PLANNING_DELAY_MS,
      deadlineAt - now,
    );
    const timer = this.#retryScheduler.schedule(delay, () => {
      if (this.#waiting.get(key) !== wait || !wait.planning || wait.planning.timer !== timer) return;
      wait.planning.phase = "due";
      this.onInputStateChanged(scope, threadId);
    });
    wait.planning = { deadlineAt, delay, timer, phase: "waiting" };
    return true;
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const handle of this.#retryTimers.values()) {
      this.#retryScheduler.cancel(handle);
    }
    this.#retryTimers.clear();
    for (const key of this.#waiting.keys()) this.#clearWait(key);
    await Promise.allSettled([...this.#observingWorkers.values(), ...this.#callerTails.values()]);
  }

  async #materializeCaller(
    scope: RequestScope, threadId: string, callbackId: string, trigger: "scan" | "wake" = "scan",
  ): Promise<void> {
    if (this.#closed) return;
    const key = waitKey(scope, threadId);
    // A preceding pass, or Force Reset, may have resolved the selected head
    // while this pass waited for the caller's mailbox.
    if (this.#callbacks.find(scope, callbackId)?.state !== "registered") {
      const next = this.#callbacks.listReadyForMaterialization(scope, threadId)[0]?.callback.id ??
        this.#notices?.pending(scope, threadId)[0]?.[0]?.callbackId;
      if (!next) {
        this.#clearWait(key);
        return;
      }
      callbackId = next;
    }
    try {
      const plan = await this.#plan(scope, threadId, callbackId, trigger);
      if (this.#closed) return;
      const admission = this.#commitReady(scope, threadId, plan);
      await this.#publishAdmission(scope, threadId, admission);
    } catch (error) {
      this.#clearWait(key);
      throw error;
    }
  }

  #commitReady(scope: RequestScope, threadId: string, plan: CallbackDeliveryPlan | "deferred" | undefined): CallbackAdmission {
    const admission = this.#callbacks.database.transaction(() =>
      this.#admitReady(scope, threadId, plan),
    ).immediate();
    this.#afterAdmission(scope, threadId, admission);
    return admission;
  }

  #afterAdmission(scope: RequestScope, threadId: string, admission: CallbackAdmission): void {
    if (!admission.wait) this.#clearWait(waitKey(scope, threadId));
    if (admission.retry) this.#scheduleRetry(scope);
  }

  async #publishAdmission(scope: RequestScope, threadId: string, admission: CallbackAdmission): Promise<void> {
    try {
      if (admission.dispatch) {
        const dispatch = this.#queue.dispatchAdmitted(scope, threadId);
        // A provider can still be processing a preceding Steer while more
        // reports arrive. Its dispatcher serializes the actual writes.
        if (admission.dispatch === "steer") void dispatch.catch(this.#onRetryError);
        else await dispatch;
      }
    } finally {
      // Publication failure does not undo committed registrations.
      for (const ready of admission.materialized) {
        this.#scheduleSettleRefresh?.(scope, threadId);
        this.#scheduleSettleRefresh?.(scope, ready.callback.targetThreadId);
        this.#onResultDelivered?.(scope, ready);
      }
    }
  }

  #admitReady(scope: RequestScope, threadId: string, plan: CallbackDeliveryPlan | "deferred" | "stopped" | undefined) {
    // Re-read the exact terminal identities under the same write lock as
    // admission. The caller or a source may have changed during #plan.
    const ready = this.#callbacks.listReadyForMaterialization(scope, threadId);
    const materialized: ReadyThreadCompletionCallback[] = [];
    let dispatch: CallbackAdmission["dispatch"];
    let wait = false;
    let retry = false;
    const current = this.#inventory.getThread(scope, threadId);
    const active = current.thread.backingState === "bound" &&
      current.inventory.inventoryState !== "snoozed" && current.inventory.inventoryState !== "archived";
    const delivery = !active ? undefined
      : plan !== "stopped" && this.#pauses.isStopping(scope, threadId) ? "deferred"
      : plan === "stopped" || this.#pauses.isHeld(scope, threadId)
        ? { mode: "queue" as const, expectedThreadRevision: current.thread.revision }
        : plan;
    // A prior Steer's evidence may advance the revision. The queue verifies
    // its blockers again on admission. Keep the observed fence for non-Steers.
    let revision = delivery === "deferred" || !delivery ? undefined :
      delivery.mode === "steer" && current.thread.availability === "available"
        ? current.thread.revision : delivery.expectedThreadRevision;
    for (const item of ready) {
      const { callback, completionIdentity, outcome, result } = item;
      if (delivery === "deferred" || !delivery || revision === undefined) {
        // A report already in the queue can satisfy another obligation for
        // the same consuming turn even while new admissions must wait.
        const reused = this.#callbacks.reuseTurnDelivery(scope, threadId, callback.id, completionIdentity, this.#now());
        if (reused !== undefined) materialized.push(item);
        else if (delivery === "deferred") wait = true;
        continue;
      }
      const source = this.#inventory.getThread(scope, callback.targetThreadId);
      const sourceThreadLabel = boundDisplayText(source.thread.title);
      // An idle caller requests immediate Submit. The queue still owns
      // that delivery so any overflow can join reports arriving mid-turn.
      const resolvedDeliveryMode = delivery.mode === "submit" ? "queue" : delivery.mode;
      try {
        const { replayed } = this.#queue.enqueueAdmitted(scope, threadId, {
          id: callback.id,
          mutationId: callback.id,
          text: completionCallbackText(callback.targetThreadId, sourceThreadLabel, outcome, result),
          contextExcerpts: [],
          attachmentIds: [],
          taskReferences: [],
          source: {
            kind: "completion_callback",
            expectedThreadRevision: revision,
            callbackId: callback.id,
            completionIdentity,
            sourceThreadLabel,
            outcome,
            requestedDeliveryMode: delivery.mode,
            resolvedDeliveryMode,
            ...(delivery.mode === "steer" ? { requestedSteerTarget: delivery.target, resolvedSteerTarget: delivery.target } : {}),
          },
          now: this.#now(),
        });
        materialized.push(item);
        if (!replayed) {
          dispatch = resolvedDeliveryMode;
          revision = this.#repository.getThreadRevision(scope, threadId);
        }
      } catch (error) {
        // Each enqueue runs in a savepoint. Commit the prefix that fits and
        // leave this registration and every later one for the next wake.
        if (!this.#isRetryableMaterializationRace(scope, item, error)) throw error;
        // A full queue of passive failures has no resumable head. Keep
        // Stop unsettled until a report can occupy a slot, otherwise the
        // first available slot would start a turn without Send.
        if (plan === "stopped" && !this.#pauses.summary(scope, threadId)) throw error;
        retry = true;
        break;
      }
    }
    // Interim wakes share the caller's planning fence but never consume
    // the final callback, even on a partial queue admission.
    if (this.#notices && !retry) {
      for (const group of this.#notices.pending(scope, threadId)) {
        if (delivery === "deferred") wait = true;
        if (!delivery || delivery === "deferred" || revision === undefined) break;
        const { workerThreadId, noticeId } = group[0]!;
        const sourceThreadLabel = boundDisplayText(this.#inventory.getThread(scope, workerThreadId).thread.title);
        const id = randomUUID();
        const mode = delivery.mode === "submit" ? "queue" : delivery.mode;
        try {
          this.#queue.enqueueAdmitted(scope, threadId, {
            id, mutationId: id, text: agentRequestText(this.#repository.database, scope, group, sourceThreadLabel.text),
            contextExcerpts: [], attachmentIds: [], taskReferences: [], now: this.#now(),
            source: {
              kind: "agent_control",
              initiatingAgentThreadId: workerThreadId,
              expectedThreadRevision: revision,
              resolvedDeliveryMode: mode,
              ...(delivery.mode === "steer" ? { resolvedSteerTarget: delivery.target } : {}),
              inputOrigin: { kind: "agent_request", sourceThreadId: workerThreadId, sourceThreadLabel, noticeId },
            },
          });
        } catch (error) {
          if (!(error instanceof DomainError) ||
              (error.code !== "conflict" && !(error instanceof SteerBlockedByEarlierInputError))) throw error;
          if (plan === "stopped" && !this.#pauses.summary(scope, threadId)) throw error;
          retry = true;
          break;
        }
        this.#notices.assign(scope, group, id);
        dispatch = mode;
        revision = this.#repository.getThreadRevision(scope, threadId);
      }
    }
    return { materialized, dispatch, wait, retry };
  }

  #isRetryableMaterializationRace(
    scope: RequestScope,
    ready: ReadyThreadCompletionCallback,
    error: unknown,
  ): boolean {
    if (!(error instanceof DomainError)) return false;
    if (error.code !== "conflict" && !(error instanceof SteerBlockedByEarlierInputError)) return false;
    return this.#callbacks.find(scope, ready.callback.id)?.state === "registered";
  }

  async #plan(
    scope: RequestScope,
    threadId: string,
    callbackId: string,
    trigger: "scan" | "wake",
  ): Promise<CallbackDeliveryPlan | "deferred" | undefined> {
    const caller = this.#inventory.getThread(
      scope,
      threadId,
    );
    if (caller.inventory.inventoryState === "archived") {
      const cancelled = this.#callbacks.cancelRegisteredForThread(
        scope,
        threadId,
        {
          cancelledAt: this.#now(),
          reason: "The calling thread was archived before callback delivery.",
          cancellationMutationId: callbackId,
        },
      );
      for (const { callerThreadId, targetThreadId } of cancelled) {
        this.#scheduleSettleRefresh?.(scope, callerThreadId);
        this.#scheduleSettleRefresh?.(scope, targetThreadId);
      }
      return undefined;
    }
    // Snooze is principal intent. Leave the obligation registered so a later
    // wake or startup recovery may deliver it without waking the thread here.
    if (caller.inventory.inventoryState === "snoozed") return undefined;
    if (caller.thread.backingState !== "bound") return undefined;
    const base = { expectedThreadRevision: caller.thread.revision };
    const queued = { ...base, mode: "queue" } as const;

    const key = waitKey(scope, threadId);
    const prior = this.#waiting.get(key);
    const wait: CallbackWait = prior?.callbackId === callbackId
      ? prior : { callbackId, wakePending: false };
    if (prior !== wait) this.#clearWait(key);
    // Arm first, then inspect both the durable claim and the live state. A
    // signal during either read schedules another pass for this caller only.
    this.#waiting.set(key, wait);
    if (this.#pauses.isStopping(scope, threadId)) return "deferred";
    if (caller.thread.availability !== "available" || this.#pauses.isHeld(scope, threadId)) return queued;
    const head = this.#repository.findDispatchHead(scope, threadId);
    if (head?.state === "dispatching" && head.deliveryMode === "submit") {
      this.#clearPlanning(wait);
      return "deferred";
    }
    if (this.#operations.hasUncertainNonSteerOperation(scope, threadId)) {
      // The provider can resume the turn while the response receipt still
      // says uncertain. Wait for the committed decision so reports don't
      // become next-turn work during this interval.
      this.#clearPlanning(wait);
      return this.#operations.findUncertainInteractionResponseForThread(scope, threadId) ? "deferred" : queued;
    }
    if (this.#repository.hasSteerBlockingInput(scope, threadId) ||
        this.#operations.findUncertainThreadOperation(scope, threadId, "manual_recovery") ||
        this.#operations.hasPendingMaterializationDraftSteer(scope, threadId)) return queued;
    // Ready callbacks from this or another caller must not bypass the backoff.
    if (wait.planning && wait.planning.phase !== "due" &&
        (trigger !== "wake" || wait.planning.phase === "checked")) return "deferred";

    try {
      return await this.#gateway.withConversation<CallbackDeliveryPlan | "deferred">(
        scope, threadId, async conversation => {
          // Acquiring a new actor can emit activity. The following snapshot
          // covers it. Only changes during the read need a second pass.
          wait.wakePending = false;
          const state = await conversation.inputState?.();
          if (state && !state.authoritative) {
            return state.steerSupported && this.#deferPlanning(scope, threadId, wait) ? "deferred" : queued;
          }
          if (wait.startup && wait.startup.ownerGeneration !== state?.ownerGeneration) {
            return queued;
          }
          if (state?.steerSupported &&
              (state.runState === "waiting_for_approval" || state.runState === "waiting_for_input")) {
            // The accepted turn now exists. Its decision has no startup deadline.
            this.#clearPlanning(wait);
            if (wait.startup) {
              this.#retryScheduler.cancel(wait.startup.timer);
              delete wait.startup;
            }
            return "deferred";
          }
          const target = !state || (state.steerSupported && state.runState === "running")
            ? await conversation.steerTarget?.() : null;
          // A running projection can arrive before the exact turn identity.
          // An accepted Submit keeps its own, shorter startup deadline below.
          if (!target && state?.steerSupported && state.runState === "running" &&
              !state.startingSubmitId && !conversation.authoritativelySettled) {
            return this.#deferPlanning(scope, threadId, wait) ? "deferred" : queued;
          }
          if (wait.wakePending) {
            // The snapshot changed while we read it. Coalesce repeated
            // invalidations just like repeated acquisition failures.
            return wait.startup || this.#deferPlanning(scope, threadId, wait) ? "deferred" : queued;
          }
          // A deadline wakes the planner. The same owner's turn may already
          // have started by the time that wake reaches the mailbox.
          if (target) return { ...base, mode: "steer", target };
          if (wait.startup?.expired) return queued;
          if (conversation.authoritativelySettled) {
            return head ? queued : { ...base, mode: "submit" };
          }
          if (!state?.steerSupported || !state.startingSubmitId || this.#closed) return queued;

          // A receipt alone cannot prove that the previous idle timeline is
          // current. Wait only for this owner's exact, unfinished acceptance.
          const { startingSubmitId: submitId, ownerGeneration } = state;
          const receipt = this.#completions.find(scope, threadId, submitId);
          if (!receipt || receipt.completionObservedAt !== null) return queued;
          const remaining = SUBMIT_START_TIMEOUT_MS - Math.max(0, this.#now() - receipt.acceptedAt);
          if (remaining <= 0 || (wait.startup && wait.startup.submitId !== submitId)) return queued;
          if (!wait.startup) {
            this.#clearPlanning(wait);
            const timer = this.#retryScheduler.schedule(remaining, () => {
              if (this.#waiting.get(key) !== wait || !wait.startup || wait.startup.timer !== timer) return;
              wait.startup.expired = true;
              this.onInputStateChanged(scope, threadId);
            });
            wait.startup = { submitId, ownerGeneration, timer, expired: false };
          }
          return "deferred";
        },
      );
    } catch (error) {
      if ((error instanceof BackendError || error instanceof DomainError) && !error.retryable) return queued;
      return this.#deferPlanning(scope, threadId, wait) ? "deferred" : queued;
    }
  }

  #serializeCaller<T>(
    scope: RequestScope,
    threadId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const key = waitKey(scope, threadId);
    const prior = this.#callerTails.get(key) ?? Promise.resolve();
    const result = prior.catch(() => undefined).then(operation);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.#callerTails.set(key, tail);
    void tail.then(() => {
      if (this.#callerTails.get(key) === tail) this.#callerTails.delete(key);
    });
    return result;
  }

  #scheduleRetry(scope: RequestScope): void {
    if (this.#closed) return;
    const key = `${scope.tenantId}\0${scope.principalId}`;
    if (this.#retryTimers.has(key)) return;
    const handle = this.#retryScheduler.schedule(
      this.#retryDelayMilliseconds,
      () => {
        if (this.#closed) return;
        this.#retryTimers.delete(key);
        void this.deliverReady(scope).catch(this.#onRetryError);
      },
    );
    this.#retryTimers.set(key, handle);
  }
}
