import type { SteerTarget } from "../../shared/protocol/conversation.js";
import type { BoundedDisplayText } from "../../shared/protocol/payload.js";
import { BackendError } from "../backends/contracts.js";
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
import { boundDisplayText } from "./payload-policy.js";
import type {
  QueueDispatchScheduler,
  QueuedInputDispatcher,
} from "./queued-input-dispatcher.js";
import type { QueuedInputConversationGateway } from "./queued-input-conversation-gateway.js";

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
  readonly sourceThreadLabel: BoundedDisplayText;
} & ({ readonly mode: "submit" | "queue" } | { readonly mode: "steer"; readonly target: SteerTarget });

/**
 * Converts finalized completion obligations into the existing durable input
 * queue. The queue remains the only owner of provider delivery and recovery.
 */
export class ThreadCompletionCallbackDispatcher {
  readonly #callbacks: ThreadCompletionCallbackRepository;
  readonly #inventory: InventoryRepository;
  readonly #repository: QueuedInputRepository;
  readonly #completions: SubmissionCompletionRepository;
  readonly #operations: ConversationOperationRepository;
  readonly #gateway: QueuedInputConversationGateway;
  readonly #queue: CallbackQueue;
  readonly #now: () => number;
  readonly #retryScheduler: QueueDispatchScheduler;
  readonly #retryDelayMilliseconds: number;
  readonly #onResultDelivered?: DeliveredResult;
  readonly #scheduleSettleRefresh?: (scope: RequestScope, threadId: string) => void;
  readonly #onRetryError: (error: unknown) => void;
  readonly #scopeTails = new Map<string, Promise<void>>();
  readonly #retryTimers = new Map<string, unknown>();
  readonly #waiting = new Map<string, CallbackWait>();
  #closed = false;

  constructor(input: {
    readonly callbacks: ThreadCompletionCallbackRepository;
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
    this.#inventory = input.inventory;
    this.#repository = input.repository;
    this.#completions = new SubmissionCompletionRepository(input.repository.database);
    this.#operations = new ConversationOperationRepository(input.repository.database);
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
    await this.#serializeScope(scope, () => this.#materializeReady(scope));
  }

  /** The queue and actor signal changes without awaiting work on their own mailboxes. */
  onInputStateChanged(scope: RequestScope, threadId: string): void {
    const key = waitKey(scope, threadId);
    const wait = this.#waiting.get(key);
    if (this.#closed || !wait || wait.wakePending || wait.planning?.phase === "checked") return;
    wait.wakePending = true;
    void this.#serializeScope(scope, async () => {
      if (this.#closed || this.#waiting.get(key) !== wait || !wait.wakePending) return;
      wait.wakePending = false;
      await this.#materializeReady(scope, threadId);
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
    await Promise.allSettled(this.#scopeTails.values());
  }

  async #materializeReady(scope: RequestScope, callerId?: string): Promise<void> {
    // Planning and materialization must both see the outcome of restart reconciliation.
    await this.#queue.whenRecovered(scope);
    if (this.#closed) return;
    const permanentFailures: unknown[] = [];
    const retryingCallers = new Set<string>();
    const timedOutCallers = new Set<string>();
    const results = this.#callbacks.listReadyForMaterialization(scope);
    // Force Reset can cancel a registration while we wait for the caller.
    const pending = new Set(results.map(row => row.callback.id));
    for (const [key, wait] of this.#waiting) {
      if (key.startsWith(waitKey(scope, "")) && !pending.has(wait.callbackId)) this.#clearWait(key);
    }
    for (const ready of results) {
      if (this.#closed) return;
      const threadId = ready.callback.callerThreadId;
      if (callerId !== undefined && callerId !== threadId) continue;
      // Preserve this caller's ready order across a retry without delaying other callers.
      if (retryingCallers.has(threadId)) continue;
      const key = waitKey(scope, threadId);
      try {
        // A sibling send may already have materialized this same turn report.
        // Reuse that admission even if the caller now needs to wait.
        const replay = this.#callbacks.database.transaction(() =>
          this.#callbacks.reuseTurnDelivery(scope, threadId, ready.callback.id, ready.completionIdentity, this.#now())
        )();
        if (replay !== undefined) {
          this.#clearWait(key);
          continue;
        }
        const trigger = timedOutCallers.has(threadId) ? "timed_out" : callerId === undefined ? "scan" : "wake";
        const plan = await this.#plan(scope, ready, trigger);
        // Force Reset can also cancel while the runtime is being acquired.
        if (this.#closed || this.#callbacks.find(scope, ready.callback.id)?.state !== "registered") {
          this.#clearWait(key);
          continue;
        }
        if (plan === "deferred") {
          retryingCallers.add(threadId);
          continue;
        }
        // One planning window covers all this caller's waiting results. A
        // sustained outage must not cost another minute for every report.
        const planning = this.#waiting.get(key)?.planning;
        if (plan?.mode === "queue" && planning && planning.deadlineAt <= this.#now()) timedOutCallers.add(threadId);
        this.#clearWait(key);
        if (!plan) continue;
        const current = this.#inventory.getThread(scope, threadId);
        if (current.inventory.inventoryState === "archived" || current.inventory.inventoryState === "snoozed" ||
            current.thread.backingState !== "bound") continue;
        // Prior Steers can advance the revision as their evidence arrives.
        // Enqueue rechecks all Steer blockers atomically, including new Submit
        // claims. A non-Steer plan keeps the pre-read fence so a racing claim
        // cannot strand the result behind the turn it could have steered.
        const expectedThreadRevision = plan.mode === "steer" && current.thread.availability === "available"
          ? current.thread.revision : plan.expectedThreadRevision;
        this.#queue.enqueueAdmitted(scope, threadId, {
          id: ready.callback.id,
          mutationId: ready.callback.id,
          text: completionCallbackText(plan.sourceThreadLabel, ready.outcome, ready.result),
          contextExcerpts: [],
          attachmentIds: [],
          taskReferences: [],
          source: {
            kind: "completion_callback",
            expectedThreadRevision,
            callbackId: ready.callback.id,
            completionIdentity: ready.completionIdentity,
            sourceThreadLabel: plan.sourceThreadLabel,
            requestedDeliveryMode: plan.mode,
            resolvedDeliveryMode: plan.mode,
            ...(plan.mode === "steer" ? { requestedSteerTarget: plan.target, resolvedSteerTarget: plan.target } : {}),
          },
          now: this.#now(),
        });
        const dispatch = this.#queue.dispatchAdmitted(scope, threadId);
        // More results for this turn can be admitted while a Steer awaits
        // its provider. The dispatcher owns publication and serial delivery.
        if (plan.mode === "steer") void dispatch.catch(this.#onRetryError);
        else await dispatch;
      } catch (error) {
        this.#clearWait(key);
        if (this.#isRetryableMaterializationRace(scope, ready, error)) {
          retryingCallers.add(ready.callback.callerThreadId);
          this.#scheduleRetry(scope);
          continue;
        }
        permanentFailures.push(error);
      } finally {
        // Queue admission can commit before a publication or dispatch fails.
        // A rolled-back admission retains the registered callback and its blockers.
        if ((this.#scheduleSettleRefresh || this.#onResultDelivered) &&
            this.#callbacks.find(scope, ready.callback.id)?.state === "materialized") {
          this.#scheduleSettleRefresh?.(scope, ready.callback.callerThreadId);
          this.#scheduleSettleRefresh?.(scope, ready.callback.targetThreadId);
          this.#onResultDelivered?.(scope, ready);
        }
      }
    }
    if (permanentFailures.length > 0) {
      throw new AggregateError(
        permanentFailures,
        "One or more completion callbacks could not be materialized.",
      );
    }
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
    ready: ReadyThreadCompletionCallback,
    trigger: "scan" | "wake" | "timed_out",
  ): Promise<CallbackDeliveryPlan | "deferred" | undefined> {
    const caller = this.#inventory.getThread(
      scope,
      ready.callback.callerThreadId,
    );
    if (caller.inventory.inventoryState === "archived") {
      const cancelled = this.#callbacks.cancelRegisteredForThread(
        scope,
        ready.callback.callerThreadId,
        {
          cancelledAt: this.#now(),
          reason: "The calling thread was archived before callback delivery.",
          cancellationMutationId: ready.callback.id,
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
    const source = this.#inventory.getThread(
      scope,
      ready.callback.targetThreadId,
    );
    const threadId = ready.callback.callerThreadId;
    const base = {
      expectedThreadRevision: caller.thread.revision,
      sourceThreadLabel: boundDisplayText(source.thread.title),
    };
    const queued = { ...base, mode: "queue" } as const;
    if (caller.thread.availability !== "available" || trigger === "timed_out") return queued;

    const key = waitKey(scope, threadId);
    const prior = this.#waiting.get(key);
    const wait: CallbackWait = prior?.callbackId === ready.callback.id
      ? prior : { callbackId: ready.callback.id, wakePending: false };
    if (prior !== wait) this.#clearWait(key);
    // Arm first, then inspect both the durable claim and the live state. A
    // signal during either read schedules another pass for this caller only.
    this.#waiting.set(key, wait);
    const head = this.#repository.findDispatchHead(scope, threadId);
    if (head?.state === "dispatching" && head.deliveryMode === "submit") {
      this.#clearPlanning(wait);
      return "deferred";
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

  #serializeScope<T>(
    scope: RequestScope,
    operation: () => Promise<T>,
  ): Promise<T> {
    const key = `${scope.tenantId}\0${scope.principalId}`;
    const prior = this.#scopeTails.get(key) ?? Promise.resolve();
    const result = prior.catch(() => undefined).then(operation);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.#scopeTails.set(key, tail);
    void tail.then(() => {
      if (this.#scopeTails.get(key) === tail) this.#scopeTails.delete(key);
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
