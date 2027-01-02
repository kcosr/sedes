import { randomUUID } from "node:crypto";
import type { ClassifiedAssistantResult } from "../../shared/protocol/completion-result.js";
import type { NormalizedThreadEvent, QueuePause, QueuedInputSummary, SteerTarget } from "../../shared/protocol/conversation.js";
import type { BoundedText } from "../../shared/protocol/payload.js";
import { BackendError, type SubmissionReconciliation, type SubmitTurnResult } from "../backends/contracts.js";
import { DirectInputRepository, type ImmediateDirectInputRequest } from "../db/repositories/direct-input-repository.js";
import { QueuePauseRepository } from "../db/repositories/queue-pause-repository.js";
import {
  ConversationOperationRepository,
  type QueuedInputSteerOperationRecord,
} from "../db/repositories/conversation-operation-repository.js";
import {
  isAgentResultInput,
  isResolvedSteer,
  SteerBlockedByEarlierInputError,
  type QueuedInputRecord,
  type QueuedInputRepository,
  type QueueRetryPolicy,
} from "../db/repositories/queued-input-repository.js";
import {
  SubmissionCompletionRepository,
  type SubmissionCompletionObservationResult,
} from "../db/repositories/submission-completion-repository.js";
import type { RequestScope } from "../identity/identity-provider.js";
import { DomainError } from "../domain/errors.js";
import { reportBackgroundError } from "../report-background-error.js";
import { AgentRequestNotices, type ListAgentRequests } from "./agent-request-notices.js";
import { projectQueuedInputSummaries } from "./queued-input-projection.js";
import type {
  QueuedInputConversation,
  QueuedInputConversationGateway,
} from "./queued-input-conversation-gateway.js";

import {
  combineSteerEvidence,
  missingSteerEvidence,
  queuedSteerInput,
  STEER_CONFIRMATION_WINDOW_MS,
  STEER_RESEND_AFTER_MS,
} from "./queued-steer-recovery.js";

/*
 * Keep provider-private target diagnostics at the adapter boundary. The
 * dispatcher consumes only normalized proof that this exact Steer was unsent.
 */
function isSteerTargetUnavailable(error: unknown): boolean {
  return (
    (error instanceof DomainError &&
      error.code === "steer_target_unavailable") ||
    (error instanceof BackendError &&
      !error.crossedSubmissionBoundary &&
      error.steerRejectionReason === "target_no_longer_active")
  );
}

function canRetrySteer(item: QueuedInputRecord, error: unknown): boolean {
  return isResolvedSteer(item) && error instanceof BackendError &&
    error.steerRetryAvailable === true && error.retryable && !error.withdrawn &&
    !error.crossedSubmissionBoundary && error.category !== "submission_unknown" &&
    (error.steerRejectionReason === undefined ||
      (error.steerRejectionReason === "queue_fallback_available" &&
        (item.isUserInput === 1 || isAgentResultInput(item))));
}

function isWaitingSteer(item: QueuedInputRecord | undefined): item is QueuedInputRecord & {
  readonly state: "pending" | "retry_wait";
} {
  return (item?.state === "pending" || item?.state === "retry_wait") && isResolvedSteer(item);
}

type QueueChangedEvent = Extract<
  NormalizedThreadEvent,
  { readonly type: "queue_changed" }
>;

type QueueProjection = {
  readonly threadRevision: number;
  readonly queue: QueuedInputSummary[];
  readonly queuePause?: QueuePause;
};

export interface QueueEventPublisher {
  publish(
    scope: RequestScope,
    applicationThreadId: string,
    event: QueueChangedEvent,
  ): void;
}

/** Observes committed queue records independently of runtime/UI availability. */
export type QueueDurableInputObserver = (
  scope: RequestScope,
  applicationThreadId: string,
  item: QueuedInputRecord,
) => void;

/**
 * Whether an application operation blocks provider dispatch. `steer` asks for
 * a resolved Steer, which may be delivered while earlier queue-owned Steers
 * await materialization; `submit` asks for ordinary work, which may not.
 */
export type QueueDispatchBlockCheck = (
  scope: RequestScope,
  applicationThreadId: string,
  purpose: "submit" | "steer",
  exceptSteerId?: string,
) => boolean;

export interface QueueDispatchClock {
  now(): number;
}

export interface QueueDispatchScheduler {
  schedule(delayMilliseconds: number, callback: () => void): unknown;
  cancel(handle: unknown): void;
}

export type ImmediateSubmitOutcome = "accepted" | "busy" | "failed" | "unconfirmed" | "not_sent" | "resolution_required";

class ImmediateClaimUnavailable extends Error {}

/** Raised only before a native call, including inside the actor's effect fence. */
class QueueDeliveryPaused extends BackendError {
  constructor(safeMessage = "Stop paused this input before delivery.") {
    super({
      category: "invalid_state", retryable: false, crossedSubmissionBoundary: false,
      safeMessage,
    });
  }
}

export function immediatePreAdmissionOutcome(error: unknown): "not_sent" | "resolution_required" {
  return error instanceof DomainError && error.code === "operation_outcome_uncertain" ? "resolution_required" : "not_sent";
}

const defaultClock: QueueDispatchClock = { now: Date.now };
const MAXIMUM_TIMER_DELAY_MILLISECONDS = 2_147_483_647;
const defaultScheduler: QueueDispatchScheduler = {
  schedule(delayMilliseconds, callback) {
    const timer = setTimeout(callback, delayMilliseconds);
    timer.unref?.();
    return timer;
  },
  cancel(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

class QueuedInputConversationAcquisitionError extends Error {
  constructor(cause: unknown) {
    super(
      cause instanceof Error
        ? cause.message
        : "Queued conversation acquisition failed.",
      { cause },
    );
    this.name = "QueuedInputConversationAcquisitionError";
  }
}

function scopeKey(scope: RequestScope): string {
  return `${scope.tenantId}\0${scope.principalId}`;
}

function threadKey(scope: RequestScope, applicationThreadId: string): string {
  return `${scopeKey(scope)}\0${applicationThreadId}`;
}

function safeDiagnostic(value: string): string {
  const characters = [...value.trim()];
  return characters.length === 0
    ? "The backend operation failed."
    : characters.slice(0, 500).join("");
}

/**
 * Owns the durable application queue and is its sole normalized-event source.
 *
 * Calls for one scoped thread are serialized independently. Each dispatch
 * invocation claims and attempts at most one head, so a retry or invalid-state
 * transition cannot form an in-memory busy loop.
 */
export class QueuedInputDispatcher {
  readonly #repository: QueuedInputRepository;
  readonly #notices: AgentRequestNotices;
  readonly #onWorkerRequestsChanged?: (scope: RequestScope, workerThreadId: string) => void;
  readonly #pauses: QueuePauseRepository;
  readonly #completion: SubmissionCompletionRepository;
  readonly #operations: ConversationOperationRepository;
  readonly #gateway: QueuedInputConversationGateway;
  readonly #publisher: QueueEventPublisher;
  readonly #onDurableInputChanged: QueueDurableInputObserver;
  readonly #onDurableQueueChanged?: (scope: RequestScope, threadId: string) => void;
  readonly #onQueueSettling?: (scope: RequestScope, threadId: string) => (() => void) | undefined;
  readonly #onBackgroundError: (error: unknown) => void;
  readonly #retryPolicy: QueueRetryPolicy;
  readonly #random: () => number;
  readonly #clock: QueueDispatchClock;
  readonly #scheduler: QueueDispatchScheduler;
  readonly #isDispatchBlocked: QueueDispatchBlockCheck;
  readonly #threadTails = new Map<string, Promise<void>>();
  readonly #recoveryByScope = new Map<string, Promise<void>>();
  readonly #retryTimers = new Map<string, unknown>();
  readonly #settlementChecks = new Map<string, { timer: unknown; delay: number }>();
  readonly #steerChecks = new Map<string, { timer: unknown; due: number; last: number }>();
  readonly #checkingRetryTargets = new Map<string, { changed: boolean }>();
  readonly #observationPublicationTimers = new Map<string, { timer: unknown; acceptedCorrelations: Set<string> }>();
  readonly #scheduledSteerIntents = new Set<string>();
  readonly #steerWaits = new Map<string, { id: string; mutationId: string; retryOnce: boolean }>();
  readonly #inflightOperations = new Set<Promise<void>>();
  #closing = false;
  #closed = false;
  #closePromise?: Promise<void>;

  constructor(input: {
    readonly repository: QueuedInputRepository;
    readonly listAgentRequests?: ListAgentRequests;
    readonly onWorkerRequestsChanged?: (scope: RequestScope, workerThreadId: string) => void;
    readonly gateway: QueuedInputConversationGateway;
    readonly publisher: QueueEventPublisher;
    readonly onDurableInputChanged: QueueDurableInputObserver;
    readonly onDurableQueueChanged?: (scope: RequestScope, threadId: string) => void;
    readonly onQueueSettling?: (scope: RequestScope, threadId: string) => (() => void) | undefined;
    readonly onBackgroundError?: (error: unknown) => void;
    readonly retryPolicy: QueueRetryPolicy;
    readonly random?: () => number;
    readonly isDispatchBlocked: QueueDispatchBlockCheck;
    readonly clock?: QueueDispatchClock;
    readonly scheduler?: QueueDispatchScheduler;
  }) {
    this.#repository = input.repository;
    this.#notices = new AgentRequestNotices(input.repository, input.listAgentRequests ?? (() => undefined));
    this.#onWorkerRequestsChanged = input.onWorkerRequestsChanged;
    this.#pauses = new QueuePauseRepository(input.repository.database);
    this.#completion = new SubmissionCompletionRepository(
      input.repository.database,
    );
    this.#operations = new ConversationOperationRepository(
      input.repository.database,
    );
    this.#gateway = input.gateway;
    this.#publisher = input.publisher;
    this.#onDurableInputChanged = input.onDurableInputChanged;
    this.#onDurableQueueChanged = input.onDurableQueueChanged;
    this.#onQueueSettling = input.onQueueSettling;
    this.#onBackgroundError =
      input.onBackgroundError ??
      reportBackgroundError("Queued input observation or publication");
    this.#retryPolicy = input.retryPolicy;
    this.#random = input.random ?? Math.random;
    this.#isDispatchBlocked = input.isDispatchBlocked;
    this.#clock = input.clock ?? defaultClock;
    this.#scheduler = input.scheduler ?? defaultScheduler;
    this.#assertRetryPolicy();
  }

  /**
   * Startup boundary for one owner scope. Existing uncertain/dispatching rows
   * are reconciled before any pending row in the scope may be dispatched.
   */
  recover(scope: RequestScope): Promise<void> {
    this.#assertOpen();
    const key = scopeKey(scope);
    const existing = this.#recoveryByScope.get(key);
    if (existing) return existing;
    const recovery = this.#recoverScope(scope);
    this.#recoveryByScope.set(key, recovery);
    void recovery
      .then(() => {
        const threads = new Set(
          this.#repository
            .listActiveHeads(scope)
            .map(({ applicationThreadId }) => applicationThreadId),
        );
        for (const applicationThreadId of threads) {
          const candidate = this.#steerCandidate(scope, applicationThreadId);
          if (candidate) this.#scheduleRequestedSteer(scope, candidate);
        }
      })
      .catch(() => undefined);
    void recovery.catch(() => {
      if (this.#recoveryByScope.get(key) === recovery) {
        this.#recoveryByScope.delete(key);
      }
    });
    return recovery;
  }

  /** External admission transactions must observe the same startup barrier as enqueue. */
  async whenRecovered(scope: RequestScope): Promise<void> {
    const recovery = this.#recoveryByScope.get(scopeKey(scope));
    if (!recovery) throw new Error("queued_input_scope_not_recovered");
    await recovery;
  }

  #assertQueueOpen(scope: RequestScope, item: QueuedInputRecord): void {
    if (this.#pauses.isHeld(scope, item.applicationThreadId)) throw new QueueDeliveryPaused();
    if (!this.#notices.current(scope, item)) {
      throw new QueueDeliveryPaused("The delegated request is no longer current.");
    }
  }

  /** May run only on a pending item after restoring an unsent reservation.
   * A human can answer one request in a group while the provider prepares
   * delivery. Re-plan the surviving requests after releasing the stale group. */
  #withdrawStaleNotice(scope: RequestScope, item: QueuedInputRecord): boolean {
    const origin = item.inputOrigin;
    if (origin?.kind !== "agent_request" || this.#notices.current(scope, item)) return false;
    this.#notices.withdraw(scope, item.applicationThreadId, item.id, this.#clock.now());
    this.#onWorkerRequestsChanged?.(scope, origin.sourceThreadId);
    return true;
  }

  async enqueue(
    scope: RequestScope,
    applicationThreadId: string,
    input: Parameters<QueuedInputRepository["enqueue"]>[2],
  ): Promise<ReturnType<QueuedInputRepository["enqueue"]>> {
    if (
      "resolvedDeliveryMode" in input.source &&
      input.source.resolvedDeliveryMode === "steer"
    ) {
      return this.#track(async () => {
        await this.whenRecovered(scope);
        const result = this.enqueueAdmitted(
          scope,
          applicationThreadId,
          input,
        );
        void this.#track(() =>
          this.#emitQueueChanged(scope, applicationThreadId),
        ).catch(() => undefined);
        this.#scheduleRequestedSteerHead(scope, applicationThreadId);
        return result;
      });
    }
    return this.#track(async () => {
      await this.whenRecovered(scope);
      return this.#serialize(scope, applicationThreadId, async () => {
        const result = this.#repository.enqueue(
          scope,
          applicationThreadId,
          input,
        );
        await this.#emitQueueChanged(scope, applicationThreadId);
        await this.#dispatchAfterDurableTransition(scope, applicationThreadId);
        return {
          ...result,
          // Dispatch can synchronously advance this row beyond the state
          // returned by repository.enqueue(). Callers need the authoritative
          // post-dispatch receipt or a fast acceptance can be mistaken for a
          // still-pending automation run.
          item: this.#repository.get(
            scope,
            applicationThreadId,
            result.item.id,
          ),
        };
      });
    });
  }

  findAdmittedInput(scope: RequestScope, threadId: string, mutationId: string) {
    return this.#repository.findByMutationId(scope, threadId, mutationId);
  }

  enqueueAdmitted(scope: RequestScope, threadId: string, input: Parameters<QueuedInputRepository["enqueue"]>[2]) {
    const result = this.#repository.enqueue(scope, threadId, input);
    if (!result.replayed && isResolvedSteer(result.item)) {
      this.#repository.nudgeSteer(scope, threadId, this.#clock.now(), this.#retryPolicy.baseDelayMilliseconds);
      const head = this.#repository.findDispatchHead(scope, threadId);
      if (head?.state === "uncertain" && head.deliveryMode === "steer" && head.reconciliationToken) {
        this.#scheduleSteerCheck(scope, threadId, head.id, head.reconciliationToken, true);
      }
    }
    return result;
  }

  /** Keep immediate input out of pending dispatch, including across a process restart. */
  async submitImmediate(
    scope: RequestScope,
    threadId: string,
    request: ImmediateDirectInputRequest,
    input: {
      readonly signal: AbortSignal;
      readonly isCurrent: () => boolean;
      readonly eligibleRevision: (stage: "claim" | "dispatch") => number | undefined;
    },
  ): Promise<ImmediateSubmitOutcome> {
    if (this.#closing || this.#closed) return "not_sent";
    return this.#track(async () => {
      try { await this.whenRecovered(scope); }
      catch { return "not_sent"; }
      if (input.signal.aborted || !input.isCurrent() || this.#threadTails.has(threadKey(scope, threadId))) return "busy";
      return this.#serialize(scope, threadId, async () => {
        const queueBlock = () => {
          const head = this.#repository.findDispatchHead(scope, threadId);
          if (head?.state === "failed" || (head?.state === "uncertain" && head.deliveryMode !== "steer")) {
            return "resolution_required";
          }
          return head || this.#pauses.isHeld(scope, threadId) ? "busy" : undefined;
        };
        const eligibleRevision = (stage: "claim" | "dispatch") => {
          if (this.#closing || input.signal.aborted || !input.isCurrent()) return;
          const revision = input.eligibleRevision(stage);
          if (revision !== undefined && !this.#isDispatchBlocked(scope, threadId, "submit")) return revision;
        };
        let claimCommitted = false;
        try {
          const receipts = new DirectInputRepository(this.#repository.database);
          const replay = receipts.replay(scope, threadId, request);
          if (replay) {
            claimCommitted = true;
            const { status } = receipts.present(scope, replay);
            return status === "accepted" ? "accepted" : status === "cancelled" || status === "failed" ? "failed" : "unconfirmed";
          }
          const blocked = queueBlock();
          if (blocked) return blocked;
          return await this.#gateway.withConversation(scope, threadId, async (conversation) => {
            if (!conversation.authoritativelySettled || eligibleRevision("claim") === undefined) return "busy";
            const retryAnchor = await conversation.captureSubmissionRetryAnchor();
            const claim = this.#repository.database.transaction(() => {
              const blocked = queueBlock();
              if (blocked) return blocked;
              const revision = eligibleRevision("claim");
              if (revision === undefined || !conversation.authoritativelySettled) return "busy";
              const now = this.#clock.now();
              const { item, replayed } = this.#repository.enqueue(scope, threadId, {
                mutationId: request.mutationId, text: request.text, origin: request.origin,
                contextExcerpts: [], attachmentIds: [], taskReferences: [],
                source: {
                  kind: "direct_input", expectedThreadRevision: revision, resolvedDeliveryMode: "submit",
                  ...(request.inputOrigin ? { inputOrigin: request.inputOrigin } : {}),
                },
                now,
              });
              if (replayed) throw new Error("immediate_submit_already_admitted");
              const claimed = this.#repository.claimHead(scope, threadId, retryAnchor, now, item.id);
              if (!claimed) throw new ImmediateClaimUnavailable();
              receipts.record(scope, threadId, request, { admittedMode: "submit", queuedInputId: item.id, now });
              return claimed;
            }).immediate();
            if (typeof claim === "string") return claim;
            claimCommitted = true;
            return this.#submitClaimed(scope, threadId, conversation, claim, () =>
              eligibleRevision("dispatch") !== undefined && this.#repository.get(scope, threadId, claim.id).state === "dispatching");
          });
        } catch (error) {
          if (claimCommitted) throw error;
          if (error instanceof ImmediateClaimUnavailable) return "busy";
          return immediatePreAdmissionOutcome(error);
        }
      });
    });
  }

  /** Publish and schedule an input admitted by another durable transaction. */
  async dispatchAdmitted(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<void> {
    return this.#track(async () => {
      await this.whenRecovered(scope);
      if (this.#steerCandidate(scope, applicationThreadId)) {
        this.#scheduleRequestedSteerHead(scope, applicationThreadId);
        await this.#emitQueueChanged(scope, applicationThreadId);
        return;
      }
      await this.#serialize(scope, applicationThreadId, async () => {
        await this.#emitQueueChanged(scope, applicationThreadId);
        await this.#dispatchAfterDurableTransition(scope, applicationThreadId);
      });
    });
  }

  findComposerDeliveryReplay(
    scope: RequestScope,
    applicationThreadId: string,
    input: Parameters<QueuedInputRepository["findComposerDeliveryReplay"]>[2],
  ): QueuedInputRecord | undefined {
    return this.#repository.findComposerDeliveryReplay(
      scope,
      applicationThreadId,
      input,
    );
  }

  /** Actor notifications never acquire the actor or wait on its mailbox. */
  onInputStateChanged(scope: RequestScope, threadId: string): void {
    const key = threadKey(scope, threadId);
    if (this.#closing || this.#closed) return;
    const wake = this.#steerWaits.delete(key);
    if (!wake && !this.#retryTimers.has(key)) return;
    const checking = this.#checkingRetryTargets.get(key);
    if (!wake && checking) {
      checking.changed = true;
      return;
    }
    queueMicrotask(() => {
      if (this.#closing || this.#closed) return;
      try {
        if (wake) this.#scheduleRequestedSteerHead(scope, threadId);
        else if (!this.#checkingRetryTargets.has(key) && this.#steerCandidate(scope, threadId)?.state === "retry_wait") {
          // Acquiring the runtime can itself announce activity. Coalesce those
          // notifications into the fresh observation, even on acquisition failure.
          const check = { changed: false };
          this.#checkingRetryTargets.set(key, check);
          void this.#track(() => this.#serialize(scope, threadId, async () => {
            if (await this.#releaseStaleSteerRetry(scope, threadId, check)) {
              await this.#dispatchAfterDurableTransition(scope, threadId);
            }
          })).catch(this.#onBackgroundError).finally(() => this.#checkingRetryTargets.delete(key));
        }
      } catch (error) { this.#onBackgroundError(error); }
    });
  }

  /**
   * Called from an authoritative actor settled event. It attempts one durable
   * head; callers may safely repeat it because claim and per-thread mailbox
   * serialization make the operation idempotent.
   */
  async onAuthoritativeSettled(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<void> {
    return this.#track(async () => {
      await this.whenRecovered(scope);
      await this.#serialize(scope, applicationThreadId, async () => {
        this.#steerWaits.delete(threadKey(scope, applicationThreadId));
        // Settlement (including Stop) is also a convergence point for saved
        // acceptance, even when there is no pending queue head to publish.
        this.#observeDurableState(scope, applicationThreadId);
        // Several Steers may await materialization at once. Each has its own
        // exact evidence, so reconcile every one, in queue order; one that
        // stays unresolved does not hold back the others' outcomes.
        for (const row of this.#repository.listUnconfirmedSteers(
          scope,
          applicationThreadId,
        )) {
          const operationId = row.reconciliationToken ?? row.steerOriginalOperationId;
          const pending = operationId
            ? this.#operations.findAwaitingSteerSubmission(scope, applicationThreadId, operationId)
            : undefined;
          if (
            pending?.source === "queued_input" &&
            pending.queuedInputId === row.id
          ) {
            await this.#reconcileQueuedSteer(scope, pending, { settling: true });
          }
        }
        await this.#releaseStaleSteerRetry(scope, applicationThreadId);
        await this.#dispatchAfterDurableTransition(scope, applicationThreadId);
      });
    });
  }

  /** An interrupt acknowledgement alone cannot establish that the old turn is gone. */
  async #settlePausedQueue(scope: RequestScope, threadId: string): Promise<void> {
    const key = threadKey(scope, threadId);
    const prior = this.#settlementChecks.get(key);
    if (prior) {
      this.#scheduler.cancel(prior.timer);
      this.#settlementChecks.delete(key);
    }
    try {
      await this.#gateway.withConversation(scope, threadId, conversation => {
        if (!conversation.authoritativelySettled || !this.#pauses.isHeld(scope, threadId)) return;
        let publishReports: (() => void) | undefined;
        const settle = this.#repository.database.transaction(() => {
          let demoted = false;
          for (const row of this.#repository.listActive(scope, threadId)) {
            if (!isWaitingSteer(row) || !row.resolvedSteerTarget) continue;
            if (row.state === "pending" && row.resolvedSteerTarget.kind === "conversation" &&
                conversation.supportsSettledConversationSteer) continue;
            this.#repository.demotePendingRequestedSteer(scope, threadId, row.id, { now: this.#clock.now() });
            demoted = true;
          }
          return this.#pauses.onSettled(scope, threadId, () => {
            publishReports = this.#onQueueSettling?.(scope, threadId);
          }) || demoted;
        });
        const changed = settle.immediate();
        publishReports?.();
        if (changed) this.#publishQueueChanged(scope, threadId, conversation.generation);
      });
    } catch (error) {
      this.#onBackgroundError(error);
    }
    // A live or disconnected runtime may never publish its final idle
    // event. Check again independently of delivery timers, which Stop
    // cancels. Only an authoritative read can settle the hold.
    if (this.#closing || this.#closed || !this.#pauses.isStopping(scope, threadId)) return;
    const delay = prior
      ? Math.min(prior.delay * 2, this.#retryPolicy.maximumDelayMilliseconds)
      : this.#retryPolicy.baseDelayMilliseconds;
    const timer = this.#scheduler.schedule(delay, () => {
      if (this.#settlementChecks.get(key)?.timer !== timer) return;
      if (this.#closing || this.#closed || !this.#pauses.isStopping(scope, threadId)) {
        this.#settlementChecks.delete(key);
        return;
      }
      void this.onAuthoritativeSettled(scope, threadId).catch(this.#onBackgroundError);
    });
    this.#settlementChecks.set(key, { timer, delay });
  }

  async onSteerStatusChanged(
    scope: RequestScope,
    applicationThreadId: string,
    backendCorrelation: string,
  ): Promise<void> {
    return this.#track(async () => {
      await this.whenRecovered(scope);
      await this.#serialize(scope, applicationThreadId, async () => {
        const operationId = this.#repository.originalSteerId(scope, applicationThreadId, backendCorrelation);
        const receipt = this.#operations.findAwaitingSteerSubmission(scope, applicationThreadId, operationId);
        if (!receipt) {
          // A provider can become readable again without a timeline change.
          // Wake only the unsent operation whose reservation we restored.
          const wait = this.#steerWaits.get(threadKey(scope, applicationThreadId));
          if (wait?.mutationId === backendCorrelation) this.onInputStateChanged(scope, applicationThreadId);
          return;
        }
        if (receipt.source !== "queued_input" || receipt.state === "failed_unknown") return;
        await this.#reconcileQueuedSteer(scope, receipt, { recoverIfUnresolved: true });
      });
    });
  }

  async reconcileUncertain(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
  ): Promise<QueuedInputRecord> {
    return this.#track(async () => {
      await this.whenRecovered(scope);
      return this.#serialize(scope, applicationThreadId, async () => {
        const item = this.#repository.get(scope, applicationThreadId, id);
        if (item.state !== "uncertain") {
          throw new Error("queued_input_is_not_uncertain");
        }
        await this.#reconcile(scope, item);
        if (this.#repository.get(scope, applicationThreadId, id).state !== "uncertain") {
          await this.#dispatchAfterDurableTransition(scope, applicationThreadId);
        }
        return this.#repository.get(scope, applicationThreadId, id);
      });
    });
  }

  async cancel(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    input: Parameters<QueuedInputRepository["cancel"]>[3],
  ): Promise<QueuedInputRecord> {
    return this.#track(async () => {
      await this.whenRecovered(scope);
      return this.#serialize(scope, applicationThreadId, async () => {
        const item = this.#repository.database
          .transaction(() => {
            const cancelled = this.#repository.cancel(
              scope,
              applicationThreadId,
              id,
              input,
            );
            return cancelled;
          })
          .immediate();
        await this.#emitQueueChanged(scope, applicationThreadId);
        await this.#dispatchAfterDurableTransition(scope, applicationThreadId);
        return item;
      });
    });
  }

  async cancelUserInput(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    input: Parameters<QueuedInputRepository["cancelIdempotently"]>[3],
  ): Promise<
    ReturnType<QueuedInputRepository["cancelIdempotently"]> & QueueProjection
  > {
    return this.#track(async () => {
      await this.whenRecovered(scope);
      return this.#serialize(scope, applicationThreadId, async () => {
        const result = this.#repository.cancelIdempotently(
          scope,
          applicationThreadId,
          id,
          input,
        );
        if (!result.replayed) {
          await this.#emitQueueChanged(scope, applicationThreadId);
          await this.#dispatchAfterDurableTransition(
            scope,
            applicationThreadId,
          );
        }
        return {
          ...result,
          ...this.#captureQueueProjection(scope, applicationThreadId),
        };
      });
    });
  }

  async restoreUserInput(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    input: Parameters<QueuedInputRepository["restoreIdempotently"]>[3],
  ): Promise<
    ReturnType<QueuedInputRepository["restoreIdempotently"]> & QueueProjection
  > {
    return this.#track(async () => {
      await this.whenRecovered(scope);
      return this.#serialize(scope, applicationThreadId, async () => {
        const result = this.#repository.restoreIdempotently(
          scope,
          applicationThreadId,
          id,
          input,
        );
        if (!result.replayed) {
          await this.#emitQueueChanged(scope, applicationThreadId);
          await this.#dispatchAfterDurableTransition(
            scope,
            applicationThreadId,
          );
        }
        return {
          ...result,
          ...this.#captureQueueProjection(scope, applicationThreadId),
        };
      });
    });
  }

  async steerUserInput(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    input: {
      readonly mutationId: string;
      readonly expectedThreadRevision?: number;
      readonly target?: SteerTarget;
    },
  ): Promise<
    (
      | { readonly status: "accepted" }
      | { readonly status: "dispatched" | "pending_materialization" }
      | { readonly status: "restored" }
      | { readonly status: "recovery_required"; readonly retryable: boolean }
    ) & QueueProjection
  > {
    return this.#track(async () => {
      await this.whenRecovered(scope);
      return this.#serialize(scope, applicationThreadId, async () => {
        const replay = this.#operations.findSteer(scope, input.mutationId);
        if (replay) {
          if (
            replay.source !== "queued_input" ||
            replay.threadId !== applicationThreadId ||
            replay.queuedInputId !== id ||
            (input.expectedThreadRevision !== undefined &&
              replay.expectedThreadRevision !== input.expectedThreadRevision)
          ) {
            throw new DomainError(
              "conflict",
              "The mutation ID is already used by another operation.",
            );
          }
          if (replay.state === "accepted") {
            return {
              status: "accepted" as const,
              ...this.#captureQueueProjection(scope, applicationThreadId),
            };
          }
          if (replay.state === "failed_unknown") {
            throw new DomainError("invalid_transition", replay.failureDiagnostic!);
          }
          if (replay.state === "prepared") {
            this.#restoreQueuedSteer(scope, replay, "dispatching");
            await this.#emitQueueChanged(scope, applicationThreadId);
            await this.#dispatchAfterDurableTransition(
              scope,
              applicationThreadId,
            );
            return {
              status: "restored" as const,
              ...this.#captureQueueProjection(scope, applicationThreadId),
            };
          }
          if (replay.state === "uncertain") {
            const outcome = await this.#reconcileQueuedSteer(scope, replay);
            if (outcome === "failed_unknown") {
              throw new DomainError("invalid_transition",
                this.#operations.getSteer(scope, input.mutationId).failureDiagnostic!);
            }
            if (outcome === "not_sent") {
              throw new DomainError("invalid_transition",
                this.#repository.get(scope, applicationThreadId, id).diagnostic ??
                  "This steering message was not sent.");
            }
            if (outcome === "not_accepted") {
              return {
                status: "restored" as const,
                ...this.#captureQueueProjection(scope, applicationThreadId),
              };
            }
            const current = this.#operations.findSteer(scope, input.mutationId);
            if (current?.state === "accepted" || current?.state === "dispatched" || current?.state === "pending_materialization") {
              return {
                status: current.state,
                ...this.#captureQueueProjection(scope, applicationThreadId),
              };
            }
            return {
              status: "recovery_required" as const,
              retryable: true,
              ...this.#captureQueueProjection(scope, applicationThreadId),
            };
          }
          if (replay.state === "dispatched" || replay.state === "pending_materialization") {
            return {
              status: replay.state,
              ...this.#captureQueueProjection(scope, applicationThreadId),
            };
          }
        }
        if (this.#pauses.isHeld(scope, applicationThreadId)) {
          throw new SteerBlockedByEarlierInputError("Send the paused queue before steering.");
        }
        if (this.#isDispatchBlocked(scope, applicationThreadId, "steer")) {
          throw new DomainError(
            "operation_outcome_uncertain",
            "A prior operation must be reconciled before queued input can be steered.",
          );
        }
        return this.#withConversationForSteer(
          scope,
          applicationThreadId,
          async (conversation) => {
            if (!conversation.steerTarget || !conversation.steer) {
              throw new DomainError(
                "invalid_transition",
                "The active backend turn cannot be steered.",
              );
            }
            // A durably admitted conversation target survives turn completion,
            // but must still satisfy current backend steering capabilities.
            const targetOptions = { admittedTarget: input.target };
            const target = await conversation.steerTarget(targetOptions);
            if (!target) {
              throw new DomainError(
                "steer_target_unavailable",
                "The active backend turn cannot be steered.",
              );
            }
            if (
              input.target !== undefined &&
              JSON.stringify(target) !== JSON.stringify(input.target)
            ) {
              throw new DomainError(
                "steer_target_unavailable",
                "The targeted turn is no longer active.",
              );
            }
            const now = this.#clock.now();
            const expectedThreadRevision =
              input.expectedThreadRevision ??
              this.#repository.readProjectionState(scope, applicationThreadId)
                .threadRevision;
            const prepared = this.#repository.database
              .transaction(() => {
                const reservation = this.#repository.reserveHeadForSteer(
                  scope,
                  applicationThreadId,
                  id,
                  {
                    steerOperationId: input.mutationId,
                    ...(input.target ? { target: input.target } : {}),
                    expectedThreadRevision,
                    now,
                  },
                );
                const receipt = this.#operations.prepareQueuedInputSteer(
                  scope,
                  applicationThreadId,
                  {
                    // An automatic reservation can replace the waiting prefix
                    // with one delivery. A manual promotion has its own token.
                    mutationId: reservation.item.reconciliationToken!,
                    queuedInputId: reservation.item.id,
                    text: reservation.item.text,
                    ...(reservation.item.selectedSkillId === null
                      ? {}
                      : {
                          selectedSkillId: reservation.item.selectedSkillId,
                        }),
                    contextExcerpts: reservation.item.contextExcerpts,
                    attachmentIds: reservation.item.attachments.map(
                      ({ id }) => id,
                    ),
                    taskContexts: reservation.item.taskContexts,
                    expectedThreadRevision,
                    priorQueueState: reservation.priorState,
                    priorNextAttemptAt: reservation.priorNextAttemptAt,
                    priorDiagnostic: reservation.priorDiagnostic,
                    now,
                  },
                );
                return { reservation, receipt };
              })
              .immediate();
            let started: QueuedInputSteerOperationRecord;
            let attachmentDelivery;
            try {
              this.#cancelRetryTimer(scope, applicationThreadId);
              this.#publishQueueChanged(
                scope,
                applicationThreadId,
                conversation.generation,
              );
              const currentTarget = await conversation.steerTarget(targetOptions);
              if (JSON.stringify(currentTarget) !== JSON.stringify(target)) {
                throw new DomainError(
                  "steer_target_unavailable",
                  "The targeted turn is no longer active.",
                );
              }
              attachmentDelivery = await conversation.materializeAttachments(
                prepared.reservation.item.attachments,
              );
              this.#assertQueueOpen(scope, prepared.reservation.item);
              const startedRecord = this.#operations.markSteerSubmissionStarted(
                scope,
                prepared.receipt.mutationId,
                target,
              );
              if (startedRecord.source !== "queued_input") {
                throw new Error("queued_input_steer_receipt_source_mismatch");
              }
              started = startedRecord;
            } catch (error) {
              this.#restoreQueuedSteer(scope, prepared.receipt, "dispatching");
              this.#publishQueueChanged(
                scope,
                applicationThreadId,
                conversation.generation,
              );
              await this.#dispatchAfterDurableTransition(
                scope,
                applicationThreadId,
              );
              throw error;
            }
            try {
              const accepted = await conversation.steer(
                queuedSteerInput(started, prepared.reservation.item, target, attachmentDelivery),
                () => this.#assertQueueOpen(scope, prepared.reservation.item),
              );
              if (
                accepted.reconciliationToken !== started.reconciliationToken ||
                accepted.completionCorrelation !==
                  started.applicationOperationId
              ) {
                this.#markQueuedSteerUncertain(
                  scope,
                  started,
                  accepted.completionCorrelation,
                  "The backend accepted Steer with an invalid reconciliation identity.",
                );
                this.#publishQueueChanged(
                  scope,
                  applicationThreadId,
                  conversation.generation,
                );
                return {
                  status: "recovery_required" as const,
                  retryable: false,
                  ...this.#captureQueueProjection(scope, applicationThreadId),
                };
              }
              const acceptedAt = this.#clock.now();
              if (accepted.status === "dispatched" || accepted.status === "pending_materialization") {
                this.#operations.markSteerInFlight(
                  scope,
                  started.mutationId,
                  acceptedAt,
                  accepted.status,
                );
                this.#publishQueueChanged(
                  scope,
                  applicationThreadId,
                  conversation.generation,
                );
                this.#scheduleCurrentHead(scope, applicationThreadId);
                return {
                  status: accepted.status,
                  ...this.#captureQueueProjection(scope, applicationThreadId),
                };
              }
              this.#repository.database
                .transaction(() => {
                  this.#operations.acceptSteer(
                    scope,
                    started.mutationId,
                    acceptedAt,
                  );
                  this.#completion.recordAccepted(scope, applicationThreadId, {
                    operationId: started.applicationOperationId,
                    acceptedAt,
                    backendCorrelation: accepted.completionCorrelation,
                    attachmentIds: started.attachments.map(({ id }) => id),
                  });
                  this.#repository.acceptSteered(
                    scope,
                    applicationThreadId,
                    started.queuedInputId,
                    {
                      steerOperationId: started.mutationId,
                      expectedState: "dispatching",
                      acceptedAt,
                      backendCorrelation: accepted.completionCorrelation,
                    },
                  );
                })
                .immediate();
              // Replay can publish controls at this new thread revision.
              // Its matching queue must already be visible to subscribers.
              this.#publishQueueChanged(scope, applicationThreadId, conversation.generation);
              try {
                await conversation.replayAuthoritativeCompletions();
              } catch {
                // Durable acceptance remains authoritative.
              }
              this.#scheduleCurrentHead(scope, applicationThreadId);
              return {
                status: "accepted" as const,
                ...this.#captureQueueProjection(scope, applicationThreadId),
              };
            } catch (error) {
              if (
                error instanceof BackendError &&
                !error.crossedSubmissionBoundary && error.category !== "submission_unknown"
              ) {
                if (error.withdrawn) {
                  this.#recordWithdrawnSteer(scope, started, "dispatching", safeDiagnostic(error.safeMessage));
                } else {
                  this.#restoreQueuedSteer(
                    scope,
                    prepared.receipt,
                    "dispatching",
                    canRetrySteer(prepared.reservation.item, error) ? safeDiagnostic(error.safeMessage) : undefined,
                    error.steerInputPreparation,
                  );
                }
                this.#publishQueueChanged(
                  scope,
                  applicationThreadId,
                  conversation.generation,
                );
                await this.#dispatchAfterDurableTransition(
                  scope,
                  applicationThreadId,
                );
                throw error;
              }
              this.#markQueuedSteerUncertain(
                scope,
                started,
                undefined,
                error instanceof BackendError
                  ? safeDiagnostic(error.safeMessage)
                  : "Steer acceptance could not be proven.",
                {
                  allowQueueIfUnused: started.target?.kind === "turn" && !(error instanceof BackendError && error.withdrawn),
                  allowResend: error instanceof BackendError && error.category === "submission_unknown" &&
                    error.crossedSubmissionBoundary && error.steerOutcomeUnknown === true &&
                    !error.withdrawn && started.target?.kind === "turn",
                },
              );
              this.#publishQueueChanged(
                scope,
                applicationThreadId,
                conversation.generation,
              );
              return {
                status: "recovery_required" as const,
                retryable: false,
                ...this.#captureQueueProjection(scope, applicationThreadId),
              };
            }
          },
        );
      });
    });
  }

  async #withConversationForSteer<T>(
    scope: RequestScope,
    applicationThreadId: string,
    operation: (conversation: QueuedInputConversation) => T | Promise<T>,
  ): Promise<T> {
    let conversationAcquired = false;
    try {
      return await this.#gateway.withConversation(
        scope,
        applicationThreadId,
        async (conversation) => {
          conversationAcquired = true;
          return operation(conversation);
        },
      );
    } catch (error) {
      if (!conversationAcquired) {
        throw new QueuedInputConversationAcquisitionError(error);
      }
      throw error;
    }
  }

  #captureQueueProjection(
    scope: RequestScope,
    applicationThreadId: string,
  ): QueueProjection {
    const state = this.#repository.readProjectionState(
      scope,
      applicationThreadId,
    );
    return {
      threadRevision: state.threadRevision,
      queue: projectQueuedInputSummaries(state.records),
      queuePause: state.queuePause,
    };
  }

  #restoreQueuedSteer(
    scope: RequestScope,
    receipt: QueuedInputSteerOperationRecord,
    expectedState: "dispatching" | "uncertain",
    retryDiagnostic?: string,
    preparation = false,
  ): QueuedInputRecord {
    const now = this.#clock.now();
    const restored = this.#repository.database
      .transaction(() => {
        this.#operations.rejectSteerBeforeAcceptance(scope, receipt.mutationId);
        const item = this.#repository.restoreSteerReservation(
          scope,
          receipt.threadId,
          receipt.queuedInputId,
          {
            steerOperationId: receipt.mutationId,
            expectedState,
            priorState: receipt.priorQueueState,
            priorNextAttemptAt: receipt.priorNextAttemptAt,
            priorDiagnostic: receipt.priorDiagnostic,
            now,
          },
        );
        if (this.#withdrawStaleNotice(scope, item)) return this.#repository.get(scope, receipt.threadId, item.id);
        // Commit the retry deadline with receipt release so neither a wake
        // nor a restart can redispatch a transient failure on the old state.
        return retryDiagnostic === undefined ? item : this.#repository.retryUnsentSteer(
          scope, receipt.threadId, item.id,
          { reason: preparation ? "preparation" : "adapter", diagnostic: retryDiagnostic, now, policy: this.#retryPolicy, random: this.#random },
        );
      })
      .immediate();
    this.#scheduleCurrentHead(scope, receipt.threadId);
    return restored;
  }

  #recordWithdrawnSteer(
    scope: RequestScope,
    receipt: QueuedInputSteerOperationRecord,
    expectedState: "dispatching" | "uncertain",
    diagnostic: string,
  ): void {
    const now = this.#clock.now();
    this.#repository.database.transaction(() => {
      this.#operations.rejectSteerBeforeAcceptance(scope, receipt.mutationId);
      this.#repository.failSteerNotSent(scope, receipt.threadId, receipt.queuedInputId, {
        steerOperationId: receipt.mutationId,
        expectedState,
        diagnostic, now,
      });
    }).immediate();
  }

  #markQueuedSteerUncertain(
    scope: RequestScope,
    receipt: QueuedInputSteerOperationRecord,
    backendCorrelation: string | undefined,
    diagnostic: string,
    recovery?: { readonly allowQueueIfUnused: boolean; readonly allowResend: boolean },
  ): QueuedInputRecord {
    const now = this.#clock.now();
    const item = this.#repository.database.transaction(() => {
      this.#operations.markSteerMaterializationUncertain(scope, receipt.mutationId, now);
      return this.#repository.markSteerUncertain(
        scope,
        receipt.threadId,
        receipt.queuedInputId,
        {
          steerOperationId: receipt.mutationId,
          ...(backendCorrelation ? { backendCorrelation } : {}),
          ...recovery,
          diagnostic: safeDiagnostic(diagnostic),
          now,
        },
      );
    }).immediate();
    this.#scheduleSteerCheck(scope, receipt.threadId, receipt.queuedInputId, receipt.mutationId);
    return item;
  }

  /** Checks run independently of ordinary Submit retry and actor activity.
   * New Steers can advance a check, but a burst shares the same cooldown. */
  #scheduleSteerCheck(
    scope: RequestScope, threadId: string, id: string, operationId: string, nudge = false,
  ): void {
    if (this.#closing || this.#closed) return;
    const recovery = this.#repository.steerRecovery(scope, threadId, id, operationId);
    if (!recovery) return;
    const key = threadKey(scope, threadId) + "\0" + operationId;
    const previous = this.#steerChecks.get(key);
    const now = this.#clock.now();
    const elapsed = Math.max(0, now - recovery.since);
    // Check at 1, 3, 7, 15, 30, 45 and 60 seconds, including across restart.
    const next = [1_000, 3_000, 7_000, 15_000, STEER_RESEND_AFTER_MS, 45_000, STEER_CONFIRMATION_WINDOW_MS]
      .find(at => at > elapsed);
    const last = previous?.last ?? now;
    const due = nudge
      ? Math.max(now, last + this.#retryPolicy.baseDelayMilliseconds)
      : now + (next === undefined ? this.#retryPolicy.baseDelayMilliseconds : next - elapsed);
    if (previous && previous.due <= due) return;
    if (previous) this.#scheduler.cancel(previous.timer);
    const timer = this.#scheduler.schedule(due - now, () => {
      if (this.#steerChecks.get(key)?.timer !== timer) return;
      this.#steerChecks.delete(key);
      if (this.#closing || this.#closed) return;
      void this.#track(async () => {
        await this.whenRecovered(scope);
        await this.#serialize(scope, threadId, async () => {
          const receipt = this.#operations.findAwaitingSteerSubmission(scope, threadId, operationId);
          if (receipt?.source !== "queued_input" || receipt.state !== "uncertain" ||
              receipt.queuedInputId !== id || receipt.threadId !== threadId) return;
          try {
            await this.#reconcileQueuedSteer(scope, receipt);
          } finally {
            // Even if saving the observation failed, do not lose the next wake.
            if (this.#operations.findAwaitingSteerSubmission(scope, threadId, operationId)?.state === "uncertain") {
              this.#scheduleSteerCheck(scope, threadId, id, operationId);
            }
          }
        });
      }).catch(this.#onBackgroundError);
    });
    this.#steerChecks.set(key, { timer, due, last });
  }

  /** A second write is only possible with both a recorded lost reply and
   * positive adapter proof of a healthy, unchanged turn. Spend the one slot
   * before the write. A crash in between can lose this attempt, never add one. */
  async #trySteerResend(
    scope: RequestScope, receipt: QueuedInputSteerOperationRecord, since: number,
  ): Promise<SubmissionReconciliation> {
    const { threadId, queuedInputId: id, mutationId, target } = receipt;
    if (target?.kind !== "turn") return missingSteerEvidence;
    const blocked = () => {
      if (this.#pauses.isHeld(scope, threadId)) return true;
      // Attachment, actor and model preparation can outlive the window.
      const elapsed = this.#clock.now() - since;
      return this.#closing || this.#closed ||
        elapsed < STEER_RESEND_AFTER_MS || elapsed >= STEER_CONFIRMATION_WINDOW_MS ||
        this.#isDispatchBlocked(scope, threadId, "steer", mutationId) ||
        this.#repository.findDispatchHead(scope, threadId)?.id !== id;
    };
    if (blocked()) return missingSteerEvidence;
    try {
      return await this.#gateway.withConversation<SubmissionReconciliation>(scope, threadId, async conversation => {
        if (conversation.authoritativelySettled || !conversation.steer) return missingSteerEvidence;
        const state = await conversation.inputState?.();
        if (!state?.authoritative || state.runState !== "running" || !state.steerSupported) return missingSteerEvidence;
        const item = this.#repository.get(scope, threadId, id);
        if (!this.#notices.current(scope, item)) return missingSteerEvidence;
        const delivery = await conversation.materializeAttachments(item.attachments);
        const current = await conversation.steerTarget?.({ admittedTarget: target });
        const operationId = randomUUID();
        if (current?.kind !== "turn" || current.turnId !== target.turnId || blocked() ||
            !this.#repository.reserveSteerResend(scope, threadId, id, mutationId, operationId)) return missingSteerEvidence;
        const assertCurrent = () => {
          this.#assertQueueOpen(scope, item);
          const live = this.#repository.steerRecovery(scope, threadId, id, mutationId);
          if (live?.resendAllowed !== 1 || live.resendId !== operationId || blocked()) {
            throw new DomainError("invalid_transition", "The Steer retry is no longer current.");
          }
        };
        const result = await conversation.steer(queuedSteerInput(receipt, item, target, delivery, { operationId, assertCurrent }));
        if (result.completionCorrelation !== operationId || result.reconciliationToken !== operationId) {
          return missingSteerEvidence;
        }
        return { status: result.status };
      });
    } catch {
      // The first copy could still arrive, even if this attempt failed locally.
      return missingSteerEvidence;
    }
  }

  async #reconcileQueuedSteer(
    scope: RequestScope,
    receipt: QueuedInputSteerOperationRecord,
    options?: { readonly recoverIfUnresolved?: true; readonly settling?: true },
  ): Promise<"accepted" | "dispatched" | "pending_materialization" | "not_accepted" | "not_sent" | "failed_unknown" | "unresolved"> {
    const { threadId, queuedInputId: id, mutationId } = receipt;
    const recovery = this.#repository.steerRecovery(scope, threadId, id, mutationId);
    if (!recovery) return "unresolved";
    const age = () => this.#clock.now() - recovery.since;
    const canResend = !options?.settling && receipt.state === "uncertain" && recovery.resendAllowed === 1 &&
      recovery.resendId === null && receipt.target?.kind === "turn" &&
      age() >= STEER_RESEND_AFTER_MS && age() < STEER_CONFIRMATION_WINDOW_MS;
    const read = async (operationId: string, token: string, check = false): Promise<SubmissionReconciliation> => {
      try {
        return await this.#gateway.reconcileSubmission(scope, threadId, {
          applicationOperationId: operationId,
          reconciliationToken: token,
          ...(receipt.attachments.length > 0 ? { attachments: receipt.attachments } : {}),
          ...(receipt.target ? { steerTarget: receipt.target } : {}),
          ...(check ? { checkSteerResend: true } : {}),
        });
      } catch {
        return missingSteerEvidence;
      }
    };
    let backendCorrelation = receipt.applicationOperationId;
    let reconciliation = await read(backendCorrelation, receipt.reconciliationToken, canResend);
    if (recovery.resendId && reconciliation.status !== "accepted") {
      const second = await read(recovery.resendId, recovery.resendId);
      reconciliation = combineSteerEvidence(reconciliation, second);
      if (second.status === "accepted") backendCorrelation = recovery.resendId;
    } else if (canResend && reconciliation.status === "unresolved" && reconciliation.steerResendAvailable &&
               age() < STEER_CONFIRMATION_WINDOW_MS) {
      reconciliation = await this.#trySteerResend(scope, receipt, recovery.since);
      if (reconciliation.status === "accepted") {
        backendCorrelation = this.#repository.steerRecovery(scope, threadId, id, mutationId)?.resendId ?? backendCorrelation;
      }
    }
    if (receipt.state === "uncertain" && reconciliation.status === "unresolved") {
      if (age() >= STEER_CONFIRMATION_WINDOW_MS) {
        reconciliation = { status: "failed_unknown", diagnostic: reconciliation.diagnostic };
      } else {
        this.#scheduleSteerCheck(scope, threadId, id, mutationId);
      }
    }
    const outcome = reconciliation;
    if (outcome.status === "not_accepted" && outcome.unusedCompletedTurn && receipt.target?.kind === "turn" &&
        this.#repository.queueUnusedSteer(scope, threadId, id, mutationId, this.#clock.now())) {
      await this.#emitQueueChanged(scope, threadId);
      this.#scheduleCurrentHead(scope, threadId);
      this.schedulePendingDispatch(scope, threadId);
      return "not_accepted";
    }
    // Revisit an unconfirmed delivery on settlement. Only positive evidence
    // may change it. Never recreate an expired write or a blocking barrier.
    if (receipt.state === "failed_unknown" && outcome.status !== "accepted") return "failed_unknown";
    if (outcome.status === "unresolved") {
      const idle = receipt.state === "pending_materialization" && (options?.settling || options?.recoverIfUnresolved) &&
        await this.#gateway.withConversation(scope, threadId, conversation => conversation.authoritativelySettled)
          .catch(() => false);
      if (
        receipt.state === "dispatched" || idle ||
        (options?.recoverIfUnresolved && receipt.state === "pending_materialization" && receipt.target?.kind === "conversation")
      ) {
        this.#markQueuedSteerUncertain(scope, receipt, undefined, outcome.diagnostic.text);
        await this.#emitQueueChanged(scope, receipt.threadId);
      } else if (receipt.state === "uncertain" && this.#repository.updateUncertainSteerDiagnostic(
        scope, receipt.threadId, receipt.queuedInputId, receipt.mutationId,
        safeDiagnostic(outcome.diagnostic.text), this.#clock.now(),
      )) {
        await this.#emitQueueChanged(scope, receipt.threadId);
      }
      return "unresolved";
    }
    if (outcome.status === "dispatched" || outcome.status === "pending_materialization") {
      if (receipt.state === outcome.status || receipt.state === "pending_materialization") return receipt.state;
      const now = this.#clock.now();
      this.#repository.database.transaction(() => {
        this.#operations.markSteerInFlight(scope, receipt.mutationId, now, outcome.status);
        if (receipt.state === "uncertain") {
          this.#repository.resumeUncertainSteer(scope, receipt.threadId, receipt.queuedInputId, receipt.mutationId, now);
        }
      }).immediate();
      await this.#emitQueueChanged(scope, receipt.threadId);
      this.#scheduleCurrentHead(scope, receipt.threadId);
      return outcome.status;
    }
    const expectedState = receipt.state === "uncertain" ? "uncertain" : "dispatching";
    if (outcome.status === "failed_unknown") {
      const diagnostic = "Delivery not confirmed.";
      const now = this.#clock.now();
      this.#repository.database.transaction(() => {
        this.#operations.failSteerUnknown(scope, receipt.mutationId, diagnostic, now);
        this.#repository.failSteerUnknown(scope, receipt.threadId, receipt.queuedInputId, {
          steerOperationId: receipt.mutationId,
          expectedState,
          diagnostic, now,
        });
      }).immediate();
      await this.#emitQueueChanged(scope, receipt.threadId);
      this.#scheduleCurrentHead(scope, threadId);
      this.schedulePendingDispatch(scope, threadId);
      return "failed_unknown";
    }
    if (outcome.status === "not_accepted" && !outcome.retryable) {
      // Withdrawal is evidence of non-use, not permission to resend.
      const diagnostic = safeDiagnostic(outcome.diagnostic?.text ??
        "The backend proved this steering message was not sent. Nothing was resent.");
      this.#recordWithdrawnSteer(scope, receipt, expectedState, diagnostic);
      await this.#emitQueueChanged(scope, receipt.threadId);
      // A late withdrawal can release earlier next-turn work after the
      // last settlement event. A failed human Steer still blocks dispatch.
      this.#scheduleCurrentHead(scope, receipt.threadId);
      this.schedulePendingDispatch(scope, receipt.threadId);
      return "not_sent";
    }
    if (outcome.status === "not_accepted") {
      this.#restoreQueuedSteer(
        scope,
        receipt,
        expectedState,
      );
      await this.#emitQueueChanged(scope, receipt.threadId);
      await this.#dispatchAfterDurableTransition(scope, receipt.threadId);
      return "not_accepted";
    }
    const acceptedAt = this.#clock.now();
    this.#repository.database
      .transaction(() => {
        this.#operations.acceptSteer(scope, receipt.mutationId, acceptedAt);
        this.#completion.recordAccepted(scope, receipt.threadId, {
          operationId: receipt.applicationOperationId,
          acceptedAt,
          backendCorrelation,
          attachmentIds: receipt.attachments.map(({ id }) => id),
        });
        this.#repository.acceptSteered(
          scope,
          receipt.threadId,
          receipt.queuedInputId,
          {
            steerOperationId: receipt.mutationId,
            expectedState: receipt.state === "failed_unknown" ? "failed" : expectedState,
            acceptedAt,
            backendCorrelation,
          },
        );
        if (outcome.completionIdentity) {
          this.#completion.observeCompletion(
            scope,
            receipt.threadId,
            receipt.applicationOperationId,
            {
              completionIdentity: outcome.completionIdentity,
              observedAt: acceptedAt,
              createAttention: true,
            },
          );
        }
      })
      .immediate();
    await this.#emitQueueChanged(scope, receipt.threadId, new Set([receipt.applicationOperationId]));
    this.#scheduleCurrentHead(scope, receipt.threadId);
    this.schedulePendingDispatch(scope, receipt.threadId);
    return "accepted";
  }

  async acknowledgeFailure(
    scope: RequestScope,
    applicationThreadId: string,
    id: string,
    now = this.#clock.now(),
  ): Promise<QueuedInputRecord & QueueProjection> {
    return this.#track(async () => {
      await this.whenRecovered(scope);
      return this.#serialize(scope, applicationThreadId, async () => {
        const item = this.#repository.acknowledgeFailure(
          scope,
          applicationThreadId,
          id,
          now,
        );
        await this.#emitQueueChanged(scope, applicationThreadId);
        await this.#dispatchAfterDurableTransition(scope, applicationThreadId);
        return { ...item, ...this.#captureQueueProjection(scope, applicationThreadId) };
      });
    });
  }

  async retryFailed(
    scope: RequestScope,
    applicationThreadId: string,
    failedId: string,
    input: Parameters<QueuedInputRepository["retryFailed"]>[3],
  ): Promise<
    ReturnType<QueuedInputRepository["retryFailed"]> & QueueProjection
  > {
    return this.#track(async () => {
      await this.whenRecovered(scope);
      return this.#serialize(scope, applicationThreadId, async () => {
        const result = this.#repository.retryFailed(
          scope,
          applicationThreadId,
          failedId,
          input,
        );
        if (!result.replayed) {
          await this.#emitQueueChanged(scope, applicationThreadId);
          await this.#dispatchAfterDurableTransition(scope, applicationThreadId);
        }
        return { ...result, ...this.#captureQueueProjection(scope, applicationThreadId) };
      });
    });
  }

  /**
   * Called by production event wiring only after a backend turn is
   * authoritatively terminal. Historical turns without a Sedes acceptance
   * anchor are ignored rather than being presented as unseen work.
   */
  async onAuthoritativeCompletion(
    scope: RequestScope,
    applicationThreadId: string,
    input: {
      readonly backendCorrelation: string;
      readonly backendTurnId: string;
      readonly applicationTurnId: string;
      readonly completionIdentity: string;
      readonly outcome: "completed" | "interrupted" | "failed";
      readonly result: BoundedText;
      readonly classifiedResult: ClassifiedAssistantResult | null;
      readonly observedAt?: number;
    },
  ): Promise<SubmissionCompletionObservationResult | undefined> {
    return this.#track(async () => {
      await this.whenRecovered(scope);
      return this.#serialize(scope, applicationThreadId, async () => {
        const observed = this.#completion.observeBackendCompletion(
          scope,
          applicationThreadId,
          {
            backendCorrelation: input.backendCorrelation,
            applicationTurnId: input.applicationTurnId,
            completionIdentity: input.completionIdentity,
            outcome: input.outcome,
            result: input.result,
            classifiedResult: input.classifiedResult,
            observedAt: input.observedAt ?? this.#clock.now(),
          },
        );
        if (observed) {
          // Completion observation is an execution-close authority boundary.
          // Defer runtime acquisition until after the actor's authoritative
          // observer chain has drained, otherwise idle eviction can wait on an
          // observer that is itself waiting for that eviction.
          this.schedulePendingDispatch(scope, applicationThreadId);
        }
        return observed;
      });
    });
  }

  async observeAuthoritativeSubmission(
    scope: RequestScope,
    applicationThreadId: string,
    backendCorrelation: string,
  ): Promise<boolean> {
    return this.#track(async () => {
      await this.whenRecovered(scope);
      return this.#serialize(scope, applicationThreadId, async () => {
        const changed = this.recordObservedSubmission(scope, applicationThreadId, backendCorrelation);
        if (changed) this.#scheduleSubmissionPublication(scope, applicationThreadId,
          this.#repository.originalSteerId(scope, applicationThreadId, backendCorrelation));
        return changed;
      });
    });
  }

  /** Called under ordinary queue serialization or the exclusive archive fence. */
  recordObservedSubmission(scope: RequestScope, applicationThreadId: string, backendCorrelation: string): boolean {
    const queued = this.#repository.findByMutationId(scope, applicationThreadId, backendCorrelation);
    if (queued?.state === "uncertain" && queued.deliveryMode === "submit" &&
        this.#repository.findDispatchHead(scope, applicationThreadId)?.id === queued.id) {
      this.#repository.markAccepted(scope, applicationThreadId, queued.id, {
        expectedState: "uncertain", acceptedAt: this.#clock.now(), backendCorrelation,
      });
      return true;
    }
    const operationId = this.#repository.originalSteerId(scope, applicationThreadId, backendCorrelation);
    const receipt = this.#operations.findAwaitingSteerSubmission(
      scope,
      applicationThreadId,
      operationId,
    );
    if (!receipt) return false;
    if (
      receipt.source !== "queued_input" ||
      receipt.applicationOperationId !== operationId
    ) {
      return false;
    }
    const acceptedAt = this.#clock.now();
    this.#repository.database
      .transaction(() => {
        this.#operations.acceptSteer(scope, receipt.mutationId, acceptedAt);
        this.#completion.recordAccepted(scope, applicationThreadId, {
          operationId: receipt.applicationOperationId,
          acceptedAt,
          backendCorrelation,
          attachmentIds: receipt.attachments.map(({ id }) => id),
        });
        this.#repository.acceptSteered(
          scope,
          applicationThreadId,
          receipt.queuedInputId,
          {
            steerOperationId: receipt.mutationId,
            expectedState:
              receipt.state === "failed_unknown"
                ? "failed"
                : receipt.state === "uncertain"
                  ? "uncertain"
                  : "dispatching",
            acceptedAt,
            backendCorrelation,
          },
        );
      })
      .immediate();
    return true;
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closing = true;
    this.#steerWaits.clear();
    for (const handle of this.#retryTimers.values()) {
      this.#scheduler.cancel(handle);
    }
    this.#retryTimers.clear();
    for (const { timer } of this.#settlementChecks.values()) this.#scheduler.cancel(timer);
    this.#settlementChecks.clear();
    for (const { timer } of this.#steerChecks.values()) this.#scheduler.cancel(timer);
    this.#steerChecks.clear();
    for (const { timer } of this.#observationPublicationTimers.values()) this.#scheduler.cancel(timer);
    this.#observationPublicationTimers.clear();
    this.#closePromise = (async () => {
      await Promise.allSettled([...this.#recoveryByScope.values()]);
      await Promise.allSettled([...this.#inflightOperations]);
      while (this.#threadTails.size > 0) {
        await Promise.allSettled([...this.#threadTails.values()]);
      }
      for (const handle of this.#retryTimers.values()) {
        this.#scheduler.cancel(handle);
      }
      this.#retryTimers.clear();
      this.#closed = true;
    })();
    return this.#closePromise;
  }

  async #recoverScope(scope: RequestScope): Promise<void> {
    const recoveryRows = this.#repository.listRecoveryRequired(scope);
    const recoveries = recoveryRows.map((item) =>
      this.#serialize(scope, item.applicationThreadId, async () => {
        let current = item;
        if (current.deliveryMode === "steer") {
          if (!current.reconciliationToken) {
            throw new Error("queued_input_steer_receipt_missing");
          }
          const receipt = this.#operations.getSteer(
            scope,
            current.reconciliationToken,
          );
          if (
            receipt.source !== "queued_input" ||
            receipt.threadId !== current.applicationThreadId ||
            receipt.queuedInputId !== current.id
          ) {
            throw new Error("queued_input_steer_receipt_mismatch");
          }
          if (receipt.state === "prepared") {
            if (current.state !== "dispatching") {
              throw new Error("queued_input_prepared_steer_state_mismatch");
            }
            this.#restoreQueuedSteer(scope, receipt, "dispatching");
            await this.#emitQueueChanged(scope, current.applicationThreadId);
            await this.#dispatchAfterDurableTransition(
              scope,
              current.applicationThreadId,
            );
            return;
          }
          if (
            receipt.state !== "uncertain" &&
            receipt.state !== "dispatched" &&
            receipt.state !== "pending_materialization"
          ) {
            throw new Error("queued_input_steer_recovery_state_mismatch");
          }
          if (receipt.state === "dispatched" || receipt.state === "pending_materialization") {
            if (current.state !== "dispatching") {
              throw new Error("queued_input_pending_steer_state_mismatch");
            }
            await this.#reconcileQueuedSteer(scope, receipt, { recoverIfUnresolved: true });
            return;
          }
          if (current.state === "dispatching") {
            current = this.#repository.markSteerUncertain(
              scope,
              current.applicationThreadId,
              current.id,
              {
                steerOperationId: receipt.mutationId,
                allowQueueIfUnused: receipt.target?.kind === "turn",
                diagnostic:
                  "The server restarted before Steer acceptance was proven.",
                now: this.#clock.now(),
              },
            );
            await this.#emitQueueChanged(scope, current.applicationThreadId);
          }
          await this.#reconcileQueuedSteer(scope, receipt);
          return;
        }
        if (current.state === "dispatching") {
          current = this.#repository.markUncertain(
            scope,
            current.applicationThreadId,
            current.id,
            {
              now: this.#clock.now(),
              diagnostic:
                "The server restarted before submission acceptance was proven.",
            },
          );
          await this.#emitQueueChanged(scope, current.applicationThreadId);
        }
        await this.#reconcile(scope, current);
      }),
    );
    await Promise.all(recoveries);

    const activeHeads = this.#repository.listActiveHeads(scope);
    await Promise.all(
      activeHeads.map((head) =>
        this.#serialize(scope, head.applicationThreadId, async () => {
          await this.#releaseStaleSteerRetry(scope, head.applicationThreadId);
          const current = this.#repository.findDispatchHead(scope, head.applicationThreadId);
          if (current?.state === "retry_wait" && !isResolvedSteer(current)) {
            this.#scheduleRetry(scope, current);
            return;
          }
          if (current?.state === "pending" || current?.state === "retry_wait") {
            await this.#dispatchAfterDurableTransition(scope, current.applicationThreadId);
          }
        }),
      ),
    );
  }

  /** A stale exact target releases the queue immediately, even during backoff.
   * A missing runtime or a pending interaction is not evidence of settlement. */
  async #releaseStaleSteerRetry(
    scope: RequestScope,
    threadId: string,
    check?: { changed: boolean },
  ): Promise<boolean> {
    const waiting = this.#repository.listRetryingSteers(scope, threadId);
    if (!waiting.length) return false;
    const stale = new Set<string | null>();
    try {
      await this.#gateway.withConversation(scope, threadId, async conversation => {
        const inspect = async (turnId: string | null) => {
          if (conversation.authoritativelySettled) return true;
          if (turnId === null) return false;
          try {
            const current = await conversation.steerTarget?.({ admittedTarget: { kind: "turn", turnId } });
            return current?.kind === "turn" && current.turnId !== turnId;
          } catch (error) {
            return isSteerTargetUnavailable(error);
          }
        };
        // Acquisition activity is covered by the initial read. If a replacement
        // arrived during that read, take one fresh observation on the same lease.
        if (check) check.changed = false;
        for (const { turnId } of waiting) {
          if (await inspect(turnId)) stale.add(turnId);
        }
        if (check?.changed) {
          for (const { turnId } of waiting) {
            if (!stale.has(turnId) && await inspect(turnId)) stale.add(turnId);
          }
        }
      });
    } catch {
      // Acquisition failure during this check leaves the original deadline intact.
      return false;
    }
    if (!stale.size) return false;
    for (const { id, turnId } of this.#repository.listRetryingSteers(scope, threadId)) {
      if (stale.has(turnId)) {
        this.#repository.demotePendingRequestedSteer(scope, threadId, id, { now: this.#clock.now() });
      }
    }
    this.#cancelRetryTimer(scope, threadId);
    await this.#emitQueueChanged(scope, threadId);
    return true;
  }

  async #dispatchThread(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<void> {
    let activeHead = this.#repository.findDispatchHead(scope, applicationThreadId);
    const key = threadKey(scope, applicationThreadId);
    if (this.#steerWaits.get(key)?.id !== activeHead?.id) this.#steerWaits.delete(key);
    // Reconciliation remains available throughout Stop, even while new
    // provider effects are held. A timer or new admission cannot resume work.
    if (this.#pauses.isHeld(scope, applicationThreadId)) {
      this.#cancelRetryTimer(scope, applicationThreadId);
      if (activeHead?.state === "uncertain" && activeHead.deliveryMode === "submit") {
        await this.#reconcile(scope, activeHead, { acceptanceOnly: true });
      }
      // A late "not accepted" reconciliation can restore authoritative
      // idle without a new run-state event. Recheck on durable transitions
      // as well as on the original Stop notification.
      if (this.#pauses.isStopping(scope, applicationThreadId)) {
        await this.#settlePausedQueue(scope, applicationThreadId);
      }
      return;
    }
    if (isWaitingSteer(activeHead)) {
      this.#scheduleRequestedSteer(scope, activeHead);
      return;
    }
    if (this.#isDispatchBlocked(scope, applicationThreadId, "submit")) {
      this.#cancelRetryTimer(scope, applicationThreadId);
      return;
    }
    if (activeHead?.state === "uncertain" && activeHead.deliveryMode === "submit") {
      // A late native acknowledgment/history entry can resolve a timed-out
      // ordinary send. This automatic check only recognizes acceptance; it
      // never turns missing evidence into permission to resend the input.
      await this.#reconcile(scope, activeHead, { acceptanceOnly: true });
      activeHead = this.#repository.findDispatchHead(scope, applicationThreadId);
      if (activeHead?.state === "uncertain") return;
    }
    if (isWaitingSteer(activeHead)) {
      this.#scheduleRequestedSteer(scope, activeHead);
      return;
    }
    // Settlement can be replayed without any sendable input. Do not acquire
    // a provider or capture its history just to discover that claimHead will
    // refuse an empty queue, a blocked head, or a retry whose timer is not due.
    if (
      !activeHead ||
      (activeHead.state !== "pending" && activeHead.state !== "retry_wait") ||
      (activeHead.state === "retry_wait" &&
        (activeHead.nextAttemptAt === null || activeHead.nextAttemptAt > this.#clock.now()))
    ) {
      if (activeHead?.state === "retry_wait") {
        if (!this.#retryTimers.has(threadKey(scope, applicationThreadId))) {
          this.#scheduleRetry(scope, activeHead);
        }
      } else {
        this.#cancelRetryTimer(scope, applicationThreadId);
      }
      return;
    }
    // TEMPORARY DIAGNOSTIC (SEDES_DEBUG_DELIVERY): dispatch timings.
    const debugDispatch = process.env.SEDES_DEBUG_DELIVERY
      ? (step: string, since: number) =>
          console.error(
            `[delivery-dispatch] thread=${applicationThreadId} step=${step} ms=${Date.now() - since}`,
          )
      : undefined;
    const dispatchStart = Date.now();
    let conversationAcquired = false;
    try {
      await this.#gateway.withConversation(
        scope,
        applicationThreadId,
        async (conversation) => {
          conversationAcquired = true;
          debugDispatch?.("withConversation acquire", dispatchStart);
          if (!conversation.authoritativelySettled) {
            // Live turns wake us at settlement. Only retry a lagging idle
            // projection or a runtime whose authority is still being acquired.
            const observed = await conversation.inputState?.();
            if (!observed?.authoritative || observed.runState === "idle" || observed.runState === "failed") {
              this.schedulePendingDispatch(scope, applicationThreadId);
            }
            return;
          }
          const anchorStart = Date.now();
          const retryAnchor = await conversation.captureSubmissionRetryAnchor();
          debugDispatch?.("captureSubmissionRetryAnchor", anchorStart);
          const claimed = this.#repository.database
            .transaction(() => {
              // Steer admission and actor changes can race the anchor read.
              if (!conversation.authoritativelySettled || this.#isDispatchBlocked(scope, applicationThreadId, "submit")) {
                return undefined;
              }
              return this.#repository.claimHead(
                scope,
                applicationThreadId,
                retryAnchor,
                this.#clock.now(),
              );
            })
            .immediate();
          if (!claimed) {
            this.#scheduleCurrentHead(scope, applicationThreadId);
            return;
          }
          await this.#submitClaimed(scope, applicationThreadId, conversation, claimed, undefined, debugDispatch);
        },
      );
      debugDispatch?.("withConversation total", dispatchStart);
    } catch (error) {
      if (conversationAcquired) throw error;
      throw new QueuedInputConversationAcquisitionError(error);
    }
  }

  async #submitClaimed(
    scope: RequestScope,
    applicationThreadId: string,
    conversation: QueuedInputConversation,
    claimed: QueuedInputRecord,
    canSubmitImmediately?: () => boolean,
    debugDispatch?: (step: string, since: number) => void,
  ): Promise<ImmediateSubmitOutcome> {
    this.#cancelRetryTimer(scope, applicationThreadId);
    this.#publishQueueChanged(
      scope,
      applicationThreadId,
      conversation.generation,
    );
    let accepted: SubmitTurnResult | undefined;
    let outcome: ImmediateSubmitOutcome = "unconfirmed";
    const submitStart = Date.now();
    try {
      if (claimed.inputOrigin?.kind === "automatic_retry" && !claimed.automaticRetryExecutionSource) {
        throw new Error("automatic_retry_execution_source_missing");
      }
      const attachmentDelivery =
        await conversation.materializeAttachments(claimed.attachments);
      const request: Parameters<QueuedInputConversation["submit"]>[0] = {
        applicationOperationId: claimed.mutationId,
        mutationId: claimed.mutationId,
        source:
          claimed.inputOrigin?.kind === "automatic_retry"
            ? claimed.automaticRetryExecutionSource!
            : claimed.triggerKind === "user"
            ? { kind: "user" }
            : {
                kind: "automation",
                automationId: claimed.sourceAutomationId!,
                automationRunId: claimed.sourceAutomationRunId!,
              },
        reconciliationToken: claimed.reconciliationToken!,
        text: claimed.text,
        ...(claimed.hasThreadReferenceBody ? { hasThreadReferenceBody: true } : {}),
        ...(claimed.selectedSkillId === null
          ? {}
          : { selectedSkillId: claimed.selectedSkillId }),
        contextExcerpts: claimed.contextExcerpts,
        attachments: attachmentDelivery.attachments,
        ...(attachmentDelivery.attachments.length > 0
          ? {
              attachmentBytes: attachmentDelivery.canonicalBytes,
              attachmentEvidence: attachmentDelivery.canonicalEvidence,
            }
          : {}),
        taskContexts: claimed.taskContexts,
        ...(claimed.inputOrigin === null
          ? {}
          : { inputOrigin: claimed.inputOrigin }),
      };
      this.#assertQueueOpen(scope, claimed);
      accepted = await conversation.submit(request, canSubmitImmediately,
        () => this.#assertQueueOpen(scope, claimed));
    } catch (error) {
      outcome = this.#classifySubmissionFailure(
        scope,
        applicationThreadId,
        claimed,
        error,
      );
    }
    debugDispatch?.("conversation.submit", submitStart);
    if (accepted) {
      if (
        accepted.reconciliationToken !== claimed.reconciliationToken ||
        accepted.completionCorrelation !== claimed.mutationId
      ) {
        this.#repository.database
          .transaction(() => {
            this.#repository.markUncertain(
              scope,
              applicationThreadId,
              claimed.id,
              {
                now: this.#clock.now(),
                reconciliationToken: claimed.reconciliationToken!,
                backendCorrelation: accepted.completionCorrelation,
                diagnostic:
                  "The backend accepted the submission with an invalid reconciliation identity.",
              },
            );
          })
          .immediate();
        this.#publishQueueChanged(
          scope,
          applicationThreadId,
          conversation.generation,
        );
        return "unconfirmed";
      }
      try {
        this.#repository.database
          .transaction(() => {
            this.#repository.markAccepted(
              scope,
              applicationThreadId,
              claimed.id,
              {
                expectedState: "dispatching",
                acceptedAt: this.#clock.now(),
                backendCorrelation: accepted.completionCorrelation,
              },
            );
          })
          .immediate();
        outcome = "accepted";
      } catch (persistenceError) {
        try {
          this.#repository.database
            .transaction(() => {
              this.#repository.markUncertain(
                scope,
                applicationThreadId,
                claimed.id,
                {
                  now: this.#clock.now(),
                  reconciliationToken: accepted.reconciliationToken,
                  backendCorrelation: accepted.completionCorrelation,
                  diagnostic:
                    "The backend accepted the submission, but its durable acceptance record could not be completed.",
                },
              );
            })
            .immediate();
        } catch (uncertaintyPersistenceError) {
          throw new AggregateError(
            [persistenceError, uncertaintyPersistenceError],
            "Accepted submission could not be durably recorded.",
          );
        }
      }
    }
    // Publish the committed row change before yielding. Otherwise actor
    // controls can advance the thread revision while the old queue is visible.
    this.#publishQueueChanged(scope, applicationThreadId, conversation.generation);
    if (accepted) {
      try {
        const replayStart = Date.now();
        await conversation.replayAuthoritativeCompletions();
        debugDispatch?.("replayAuthoritativeCompletions", replayStart);
      } catch {
        // Durable acceptance is authoritative. Snapshot establishment
        // and the process-wide completion observer replay terminal turns.
      }
    }
    this.#scheduleCurrentHead(scope, applicationThreadId);
    // A failed report may have released a waiting Submit without starting
    // a turn. There will be no settlement event to wake that next message.
    if (!accepted && (isAgentResultInput(claimed) || claimed.inputOrigin?.kind === "agent_request")) {
      const current = this.#repository.get(scope, applicationThreadId, claimed.id);
      if (current.state === "cancelled" || current.nonBlockingFailure === 1 || current.failureAcknowledgedAt !== null) {
        this.schedulePendingDispatch(scope, applicationThreadId);
      }
    }
    return outcome;
  }

  async #dispatchAfterDurableTransition(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<void> {
    try {
      await this.#dispatchThread(scope, applicationThreadId);
    } catch (error) {
      if (!(error instanceof QueuedInputConversationAcquisitionError)) {
        throw error;
      }
      this.schedulePendingDispatch(scope, applicationThreadId);
    }
    this.#scheduleRequestedSteerHead(scope, applicationThreadId);
  }

  #classifySubmissionFailure(
    scope: RequestScope,
    applicationThreadId: string,
    claimed: QueuedInputRecord,
    error: unknown,
  ): ImmediateSubmitOutcome {
    const transition = this.#repository.database.transaction(() => {
      if (
        !(error instanceof BackendError) ||
        error.crossedSubmissionBoundary ||
        error.category === "submission_unknown"
      ) {
        this.#repository.markUncertain(scope, applicationThreadId, claimed.id, {
          now: this.#clock.now(),
          diagnostic:
            error instanceof BackendError
              ? safeDiagnostic(error.safeMessage)
              : "Submission acceptance could not be proven.",
        });
        return "unconfirmed";
      }
      if (error.category === "invalid_state" && !error.withdrawn) {
        const restored = this.#repository.handleInvalidState(
          scope,
          applicationThreadId,
          claimed.id,
          {
            now: this.#clock.now(),
            diagnostic: safeDiagnostic(error.safeMessage),
            retryPolicy: this.#retryPolicy,
            pausedBeforeDispatch: error instanceof QueueDeliveryPaused,
          },
        );
        if (restored.state === "pending" && this.#withdrawStaleNotice(scope, restored)) return "not_sent";
      } else {
        this.#repository.handleCleanFailure(
          scope,
          applicationThreadId,
          claimed.id,
          {
            expectedState: "dispatching",
            retryable: error.retryable,
            failureReason: error.delivery,
            withdrawn: error.withdrawn,
            diagnostic: safeDiagnostic(error.safeMessage),
            now: this.#clock.now(),
            retryPolicy: this.#retryPolicy,
          },
        );
      }
      return error.category === "invalid_state" ? "busy" : "failed";
    });
    return transition.immediate();
  }

  async #reconcile(
    scope: RequestScope,
    item: QueuedInputRecord,
    options?: { readonly acceptanceOnly: true },
  ): Promise<void> {
    if (item.state !== "uncertain") return;
    if (item.deliveryMode === "steer") {
      if (!item.reconciliationToken) {
        throw new Error("queued_input_steer_receipt_missing");
      }
      const receipt = this.#operations.getSteer(
        scope,
        item.reconciliationToken,
      );
      if (
        receipt.source !== "queued_input" ||
        receipt.queuedInputId !== item.id ||
        receipt.threadId !== item.applicationThreadId
      ) {
        throw new Error("queued_input_steer_receipt_mismatch");
      }
      await this.#reconcileQueuedSteer(scope, receipt);
      return;
    }
    let reconciliation;
    try {
      reconciliation = await this.#gateway.reconcileSubmission(
        scope,
        item.applicationThreadId,
        {
          applicationOperationId: item.mutationId,
          ...(options?.acceptanceOnly ? { preserveUnknownOutcome: true as const } : {}),
          ...(item.reconciliationToken
            ? { reconciliationToken: item.reconciliationToken }
            : {}),
          ...(item.retryAnchor ? { retryAnchor: item.retryAnchor } : {}),
          ...(item.attachments.length > 0
            ? { attachments: item.attachments }
            : {}),
        },
      );
    } catch {
      // Reconciliation transport/backend failures cannot prove non-acceptance.
      // The row remains uncertain and continues to block later queue entries.
      return;
    }
    if (options?.acceptanceOnly && reconciliation.status !== "accepted" &&
        !(reconciliation.status === "not_accepted" && (!reconciliation.retryable || item.immediateSubmitOnly))) return;
    if (reconciliation.status === "unresolved" || reconciliation.status === "dispatched" ||
        reconciliation.status === "pending_materialization") return;
    if (reconciliation.status === "failed_unknown") {
      // Tracking is terminal, so the head must not stay uncertain forever.
      // As with a terminal Steer, the user drops it or restores it for an
      // explicit resend; later entries wait for that decision.
      this.#repository.database.transaction(() => {
        this.#repository.failSubmitUnknown(scope, item.applicationThreadId, item.id, {
          diagnostic: safeDiagnostic(
            `Delivery outcome is unknown. The backend may already have received this input. Nothing was resent. Review the conversation before sending again. ${reconciliation.diagnostic.text}`,
          ),
          now: this.#clock.now(),
        });
      }).immediate();
      await this.#emitQueueChanged(scope, item.applicationThreadId);
      return;
    }
    if (reconciliation.status === "accepted") {
      const completionIdentity = reconciliation.completionIdentity;
      this.#repository.database.transaction(() => {
        this.#repository.markAccepted(
          scope,
          item.applicationThreadId,
          item.id,
          {
            expectedState: "uncertain",
            acceptedAt: this.#clock.now(),
            backendCorrelation: item.mutationId,
          },
        );
        if (completionIdentity) {
          this.#completion.observeCompletion(
            scope,
            item.applicationThreadId,
            item.mutationId,
            {
              completionIdentity,
              observedAt: this.#clock.now(),
              createAttention: true,
            },
          );
        }
      })();
    } else {
      this.#repository.database
        .transaction(() => {
          this.#repository.handleCleanFailure(
            scope,
            item.applicationThreadId,
            item.id,
            {
              expectedState: "uncertain",
              retryable: reconciliation.retryable,
              diagnostic:
                reconciliation.diagnostic?.text ?? "The backend proved that submission was not accepted.",
              ...(!reconciliation.retryable ? { failureReason: "not_sent" as const } : {}),
              now: this.#clock.now(),
              retryPolicy: this.#retryPolicy,
            },
          );
        })
        .immediate();
    }
    await this.#emitQueueChanged(scope, item.applicationThreadId,
      reconciliation.status === "accepted" ? new Set([item.mutationId]) : undefined);
    this.#scheduleCurrentHead(scope, item.applicationThreadId);
  }

  #scheduleCurrentHead(scope: RequestScope, applicationThreadId: string): void {
    if (this.#closing || this.#closed) return;
    if (this.#pauses.isHeld(scope, applicationThreadId)) {
      this.#cancelRetryTimer(scope, applicationThreadId);
      return;
    }
    const head = this.#repository.findDispatchHead(scope, applicationThreadId);
    const key = threadKey(scope, applicationThreadId);
    if (this.#steerWaits.get(key)?.id !== head?.id) this.#steerWaits.delete(key);
    if (isWaitingSteer(head)) {
      this.#scheduleRequestedSteer(scope, head);
    } else if (head?.state === "retry_wait") {
      this.#scheduleRetry(scope, head);
    } else {
      this.#cancelRetryTimer(scope, applicationThreadId);
    }
  }

  #scheduleRequestedSteerHead(
    scope: RequestScope,
    applicationThreadId: string,
  ): void {
    if (this.#closing || this.#closed) return;
    const candidate = this.#steerCandidate(scope, applicationThreadId);
    if (candidate) this.#scheduleRequestedSteer(scope, candidate);
  }

  /**
   * Selection and reservation use the same ordering, including when waiting
   * next-turn messages precede one or more unconfirmed Steers.
   */
  #steerCandidate(
    scope: RequestScope,
    applicationThreadId: string,
  ): QueuedInputRecord | undefined {
    if (this.#pauses.isHeld(scope, applicationThreadId)) return;
    const frontier = this.#repository.findDispatchHead(
      scope,
      applicationThreadId,
    );
    return isWaitingSteer(frontier) ? frontier : undefined;
  }

  #scheduleRequestedSteer(scope: RequestScope, item: QueuedInputRecord): void {
    if (
      this.#closing ||
      this.#closed ||
      this.#pauses.isHeld(scope, item.applicationThreadId) ||
      !isWaitingSteer(item) ||
      item.resolvedSteerTarget === null
    ) {
      return;
    }
    const key = threadKey(scope, item.applicationThreadId);
    if (item.state === "retry_wait" && (item.nextAttemptAt === null || item.nextAttemptAt > this.#clock.now())) {
      this.#scheduleRetry(scope, item);
      return;
    }
    const wait = this.#steerWaits.get(key);
    if (wait?.id === item.id && !wait.retryOnce) return;
    this.#steerWaits.delete(key);
    if (this.#isDispatchBlocked(scope, item.applicationThreadId, "steer")) {
      this.schedulePendingDispatch(scope, item.applicationThreadId);
      return;
    }
    if (this.#scheduledSteerIntents.has(key)) return;
    this.#cancelRetryTimer(scope, item.applicationThreadId);
    this.#scheduledSteerIntents.add(key);
    let deferredRetryScheduled = false;
    void this.steerUserInput(scope, item.applicationThreadId, item.id, {
      mutationId: item.mutationId,
      target: item.resolvedSteerTarget,
    })
      .then((result) => {
        if (result.status !== "restored") return;
        this.#resolveUnsentSteer(scope, item, {
          diagnostic: "The targeted turn no longer accepts Steer input.",
        });
      })
      .catch((error: unknown) => {
        // Reconciliation can put an earlier Steer back at the head between
        // scheduling and reservation. Leave this one pending for its turn.
        if (error instanceof SteerBlockedByEarlierInputError || error instanceof QueueDeliveryPaused) return;
        if (error instanceof QueuedInputConversationAcquisitionError) {
          this.#resolveUnsentSteer(scope, item, "retry");
          return;
        }
        // The reservation release already recorded the retry or its terminal disposition.
        const delivery = this.#repository.resolveDelivery(scope, item.applicationThreadId, item.id);
        if (canRetrySteer(delivery, error)) return;
        if (
          error instanceof DomainError &&
          error.code === "operation_outcome_uncertain"
        ) {
          deferredRetryScheduled = true;
          this.schedulePendingDispatch(scope, item.applicationThreadId);
          return;
        }
        const refusal = error instanceof BackendError && !error.crossedSubmissionBoundary
          ? error.steerRejectionReason : undefined;
        if (refusal === "interaction_pending" || refusal === "runtime_transition") {
          this.#steerWaits.set(key, { id: delivery.id, mutationId: delivery.mutationId, retryOnce: false });
          return;
        }
        if (isSteerTargetUnavailable(error) ||
            (refusal === "queue_fallback_available" && !delivery.isUserInput)) {
          this.#resolveUnsentSteer(scope, item, "fallback");
          return;
        }
        this.#resolveUnsentSteer(scope, item, {
          diagnostic: error instanceof DomainError
            ? error.message
            : error instanceof BackendError
              ? error.safeMessage
              : "Steer could not be delivered before the provider boundary.",
        });
      })
      .finally(() => {
        this.#scheduledSteerIntents.delete(key);
        if (!deferredRetryScheduled && !this.#closing && !this.#closed) {
          const next = this.#steerCandidate(scope, item.applicationThreadId);
          if (!next) return;
          // A reservation can have replaced the scheduled head with a
          // parent. Its first member identifies that exact original intent.
          const sameIntent = next.id === item.id || next.batchMembers?.[0]?.queuedInputId === item.id;
          // A failed durable transition can leave the same intent pending.
          // Yield through the retry scheduler instead of recursively filling
          // the microtask queue and starving every HTTP request.
          if (sameIntent && this.#steerWaits.get(key)?.id === next.id) {
            // A decision or transition may have completed while the unsent
            // reservation was restored. Recheck once per actor notification.
            if (wait?.id !== next.id) this.#recheckSteerWait(scope, next);
          } else if (sameIntent && next.retryCount === item.retryCount && next.state === "pending") {
            this.schedulePendingDispatch(scope, item.applicationThreadId);
          } else {
            this.#scheduleRequestedSteer(scope, next);
          }
        }
      }).catch(this.#onBackgroundError);
  }

  #recheckSteerWait(scope: RequestScope, item: QueuedInputRecord): void {
    const threadId = item.applicationThreadId;
    const key = threadKey(scope, threadId);
    const wait = this.#steerWaits.get(key);
    if (!wait || wait.id !== item.id) return;
    const retryOnce = () => {
      if (this.#steerWaits.get(key) !== wait) return;
      wait.retryOnce = true;
      this.schedulePendingDispatch(scope, threadId);
    };
    void this.#track(async () => {
      const state = await this.#gateway.withConversation(scope, threadId, conversation => conversation.inputState?.());
      if (!state || state.runState === "waiting_for_approval" || state.runState === "waiting_for_input") return;
      // A stale actor observation must not cause a provider polling loop.
      // After the single retry, only new input activity or settlement wakes it.
      retryOnce();
    }).catch(retryOnce);
  }

  #resolveUnsentSteer(
    scope: RequestScope,
    { applicationThreadId, id: originalId }: QueuedInputRecord,
    outcome: "fallback" | "retry" | { readonly diagnostic: string },
  ): void {
    try {
      const current = this.#repository.resolveDelivery(scope, applicationThreadId, originalId);
      const { id } = current;
      if (
        !isResolvedSteer(current) ||
        (current.state !== "pending" && current.state !== "retry_wait")
      ) {
        return;
      }
      const now = this.#clock.now();
      if (outcome === "fallback") {
        this.#repository.demotePendingRequestedSteer(scope, applicationThreadId, id, { now });
      } else if (outcome === "retry") {
        this.#repository.retryUnsentSteer(scope, applicationThreadId, id, {
          reason: "acquisition",
          diagnostic: "The conversation was unavailable before Steer delivery.",
          now, policy: this.#retryPolicy, random: this.#random,
        });
      } else {
        this.#repository.failPendingRequestedSteer(scope, applicationThreadId, id, {
          diagnostic: safeDiagnostic(outcome.diagnostic), now,
        });
      }
      // Both demotion and a proven-unsent automated Steer can release
      // earlier work after the last settlement notification.
      void this.#track(async () => {
        await this.#emitQueueChanged(scope, applicationThreadId).catch(
          () => undefined,
        );
        await this.#serialize(scope, applicationThreadId, () =>
          this.#dispatchAfterDurableTransition(scope, applicationThreadId));
      }).catch(() => undefined);
    } catch {
      // A concurrent cancellation, restoration, or authoritative transition
      // owns the final durable state.
    }
  }

  /** A timer is not settlement evidence. In particular, do not reconcile a
   * dispatched Steer on the strength of a timer for an older Queue entry. */
  #retryDispatch(scope: RequestScope, threadId: string): Promise<void> {
    return this.#track(async () => {
      await this.whenRecovered(scope);
      await this.#serialize(scope, threadId, () => this.#dispatchThread(scope, threadId));
    });
  }

  /** A committed completion may release the next input without blocking its current observer. */
  schedulePendingDispatch(
    scope: RequestScope,
    applicationThreadId: string,
  ): void {
    if (this.#closing || this.#closed || this.#pauses.isHeld(scope, applicationThreadId)) return;
    const activeHead = this.#repository.findDispatchHead(
      scope,
      applicationThreadId,
    );
    if (activeHead?.state !== "pending" &&
        !(activeHead?.state === "retry_wait" && isResolvedSteer(activeHead))) return;
    if (activeHead.state === "retry_wait" && activeHead.nextAttemptAt !== null &&
        activeHead.nextAttemptAt > this.#clock.now()) {
      this.#scheduleRetry(scope, activeHead);
      return;
    }
    const key = threadKey(scope, applicationThreadId);
    const wait = this.#steerWaits.get(key);
    if (wait?.id === activeHead.id && !wait.retryOnce) return;
    // Replayed terminal evidence must not restart an already scheduled queue
    // attempt; sustained replay could otherwise keep postponing dispatch.
    if (this.#retryTimers.has(key)) return;
    const handle = this.#scheduler.schedule(
      this.#retryPolicy.baseDelayMilliseconds,
      () => {
        if (this.#retryTimers.get(key) !== handle) return;
        this.#retryTimers.delete(key);
        void this.#retryDispatch(scope, applicationThreadId).catch(
          (error) => {
            if (error instanceof QueuedInputConversationAcquisitionError) {
              this.schedulePendingDispatch(scope, applicationThreadId);
            }
          },
        );
      },
    );
    this.#retryTimers.set(key, handle);
  }

  #scheduleSubmissionPublication(scope: RequestScope, applicationThreadId: string, correlation: string): void {
    if (this.#closing || this.#closed) return;
    const key = threadKey(scope, applicationThreadId);
    const pending = this.#observationPublicationTimers.get(key);
    if (pending) {
      pending.acceptedCorrelations.add(correlation);
      return;
    }
    const acceptedCorrelations = new Set([correlation]);
    const timer = this.#scheduler.schedule(0, () => {
      if (this.#observationPublicationTimers.get(key)?.timer !== timer) return;
      this.#observationPublicationTimers.delete(key);
      if (this.#closing || this.#closed) return;
      void this.#track(() => this.#serialize(scope, applicationThreadId, async () => {
        await this.#emitQueueChanged(scope, applicationThreadId, acceptedCorrelations);
        this.#scheduleCurrentHead(scope, applicationThreadId);
        this.schedulePendingDispatch(scope, applicationThreadId);
      })).catch(() => undefined);
    });
    this.#observationPublicationTimers.set(key, { timer, acceptedCorrelations });
  }

  #scheduleRetry(
    scope: RequestScope,
    item: QueuedInputRecord,
    minimumDelayMilliseconds = 0,
  ): void {
    if (
      this.#closing ||
      this.#closed ||
      item.state !== "retry_wait" ||
      item.nextAttemptAt === null
    ) {
      return;
    }
    const key = threadKey(scope, item.applicationThreadId);
    this.#cancelRetryTimer(scope, item.applicationThreadId);
    const delay = Math.max(
      minimumDelayMilliseconds,
      item.nextAttemptAt - this.#clock.now(),
      0,
    );
    const handle = this.#scheduler.schedule(delay, () => {
      if (this.#retryTimers.get(key) !== handle) return;
      this.#retryTimers.delete(key);
      void this.#retryDispatch(scope, item.applicationThreadId).catch(
        () => {
          if (this.#closing || this.#closed) return;
          try {
            const current = this.#repository.findDispatchHead(
              scope,
              item.applicationThreadId,
            );
            if (current?.state === "retry_wait") {
              this.#scheduleRetry(
                scope,
                current,
                this.#retryPolicy.baseDelayMilliseconds,
              );
            }
          } catch {
            // Durable state remains authoritative. Repository unavailability is
            // retried by startup recovery rather than surfacing an unhandled task.
          }
        },
      );
    });
    this.#retryTimers.set(key, handle);
  }

  #cancelRetryTimer(scope: RequestScope, applicationThreadId: string): void {
    const key = threadKey(scope, applicationThreadId);
    const handle = this.#retryTimers.get(key);
    if (handle === undefined) return;
    this.#scheduler.cancel(handle);
    this.#retryTimers.delete(key);
  }

  async #emitQueueChanged(
    scope: RequestScope,
    applicationThreadId: string,
    acceptedCorrelations?: ReadonlySet<string>,
  ): Promise<void> {
    this.#observeDurableState(scope, applicationThreadId);
    try {
      await this.#gateway.withConversation(
        scope,
        applicationThreadId,
        async (conversation) => {
          this.#publishQueueProjection(scope, applicationThreadId, conversation.generation);
          if (acceptedCorrelations) {
            // Terminal evidence may have passed this attached actor before the DB acquired the acceptance anchor.
            // Only replay newly accepted correlations still missing that evidence after the observer chain drains.
            const missing = new Set<string>();
            for (const id of acceptedCorrelations) {
              const observation = this.#completion.get(scope, applicationThreadId, id);
              if (observation.applicationTurnId === null) missing.add(observation.backendCorrelation ?? id);
            }
            if (missing.size) await conversation.replayAuthoritativeCompletions(missing);
          }
        },
      );
    } catch (error) {
      // The durable queue is included in the next snapshot. Event delivery
      // cannot change a committed queue transition into an operation failure.
      this.#onBackgroundError(error);
    }
  }

  #publishQueueChanged(
    scope: RequestScope,
    applicationThreadId: string,
    generation: string,
  ): void {
    this.#observeDurableState(scope, applicationThreadId);
    this.#publishQueueProjection(scope, applicationThreadId, generation);
  }

  #observeDurableState(scope: RequestScope, applicationThreadId: string): void {
    try { this.#onDurableQueueChanged?.(scope, applicationThreadId); }
    catch (error) { this.#onBackgroundError(error); }
    let records: readonly QueuedInputRecord[];
    try {
      records = this.#repository.listForObservers(scope, applicationThreadId);
    } catch (error) {
      this.#onBackgroundError(error);
      return;
    }
    for (const item of records) {
      try {
        this.#onDurableInputChanged(scope, applicationThreadId, item);
      } catch (error) {
        // A failed observer must not hide other committed inputs or block UI
        // publication. Startup and settlement replay the same durable records.
        this.#onBackgroundError(error);
      }
    }
  }

  #publishQueueProjection(
    scope: RequestScope,
    applicationThreadId: string,
    generation: string,
  ): void {
    const { threadRevision, queuePause, queue } = this.#captureQueueProjection(scope, applicationThreadId);
    try {
      this.#publisher.publish(scope, applicationThreadId, {
        type: "queue_changed",
        generation,
        threadRevision,
        queuePause,
        items: queue,
      });
    } catch (error) {
      // One transport subscriber cannot poison durable queue progression.
      this.#onBackgroundError(error);
    }
  }

  #serialize<T>(
    scope: RequestScope,
    applicationThreadId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const key = threadKey(scope, applicationThreadId);
    const predecessor = this.#threadTails.get(key) ?? Promise.resolve();
    const result = predecessor.catch(() => undefined).then(operation);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.#threadTails.set(key, tail);
    void tail.then(() => {
      if (this.#threadTails.get(key) === tail) {
        this.#threadTails.delete(key);
      }
    });
    return result;
  }

  #track<T>(operation: () => Promise<T>): Promise<T> {
    this.#assertOpen();
    const result = operation();
    const completion = result.then(
      () => undefined,
      () => undefined,
    );
    this.#inflightOperations.add(completion);
    void completion.then(() => this.#inflightOperations.delete(completion));
    return result;
  }

  #assertRetryPolicy(): void {
    if (
      !Number.isSafeInteger(this.#retryPolicy.maximumRetries) ||
      this.#retryPolicy.maximumRetries < 0 ||
      !Number.isSafeInteger(this.#retryPolicy.baseDelayMilliseconds) ||
      this.#retryPolicy.baseDelayMilliseconds < 1 ||
      !Number.isSafeInteger(this.#retryPolicy.maximumDelayMilliseconds) ||
      this.#retryPolicy.maximumDelayMilliseconds <
        this.#retryPolicy.baseDelayMilliseconds ||
      this.#retryPolicy.maximumDelayMilliseconds >
        MAXIMUM_TIMER_DELAY_MILLISECONDS
    ) {
      throw new Error("queued_input_retry_policy_invalid");
    }
  }

  #assertOpen(): void {
    if (this.#closing || this.#closed) {
      throw new Error("queued_input_dispatcher_closed");
    }
  }
}
