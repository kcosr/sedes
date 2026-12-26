import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { prepareCached } from "../db/prepared-statements.js";
import type { ClientOrigin, ThreadInputContext } from "../../shared/protocol/thread-input.js";
import { DirectInputRepository } from "../db/repositories/direct-input-repository.js";
import { automaticallyCheckedSteerSql } from "../db/repositories/conversation-operation-repository.js";
import { MAXIMUM_ACTIVE_QUEUED_INPUTS, QueuedInputRepository } from "../db/repositories/queued-input-repository.js";
import { runningSteerTarget } from "./steer-target.js";
import type { RequestScope } from "../identity/identity-provider.js";
import type { ConversationInputRuntimeObservation, ConversationActorManager } from "./conversation-actor-manager.js";
import type { ThreadApplicationPresentationReader } from "./thread-application-service.js";
import { directInputRuntimeReady, initialThreadSettingsReady, threadInputDeliveryAvailability } from "./thread-input-readiness.js";
import { DomainError } from "../domain/errors.js";
import { boundDisplayText } from "./payload-policy.js";

type RecognitionTarget = { readonly threadId: string; readonly activityToken: string; readonly sourceTurnId?: string };
type ActivityRecord = {
  scope: RequestScope;
  token: string;
  durable: string;
  runtime: string;
  observation?: ConversationInputRuntimeObservation;
};
type DurableObservation = {
  threadTitle: string;
  backingState: string;
  availability: string;
  activityRevision: number;
  userInputRevision: number;
  inventoryState: string;
  progressParkRevision: number;
  workspaceAvailable: string;
  workspaceRemovedAt: number | null;
  projectRemovedAt: number | null;
  pending: number;
  blockingInputs: number;
  preparing: number;
  manualRecovery: number;
};
type Captured = {
  readonly durable: string;
  readonly context: ThreadInputContext;
  readonly observation?: ConversationInputRuntimeObservation;
  /** A bound owner is replacing its retained snapshot; authority is neither current nor lost. */
  readonly pending: boolean;
};
type Waiter = {
  scope: RequestScope;
  target: RecognitionTarget;
  deadline: number;
  resolve: (target: RecognitionTarget | undefined) => void;
};
type ReplacementWaiter = { scope: RequestScope; threadId: string; deadline: number; resolve: () => void };
const MAX_ACTIVITY_CONTEXTS = 4_096;
const MAX_SETTLEMENT_WAITERS = 256;
const SETTLEMENT_TIMEOUT_MILLISECONDS = 5_000;

function key(scope: Pick<RequestScope, "tenantId" | "principalId">, threadId: string): string {
  return `${scope.tenantId}\0${scope.principalId}\0${threadId}`;
}
function terminal(observation?: ConversationInputRuntimeObservation): boolean {
  return observation?.sourceTurnStatus === "completed" || observation?.sourceTurnStatus === "failed" || observation?.sourceTurnStatus === "interrupted";
}
function settling(observation?: ConversationInputRuntimeObservation): boolean {
  return observation?.authoritative === true || observation?.reestablishing === true;
}
// Semantic facts only. The owner generation fences eviction, restart, and owner
// replacement; projection generation is excluded so an equivalent replacement
// snapshot, and the retained facts observed while it is installed, keep the token.
function runtimeKey(observation: ConversationInputRuntimeObservation | undefined, dormant: boolean): string {
  return JSON.stringify(observation ? [
    observation.ownerGeneration, settling(observation), observation.runState, observation.settled,
    observation.sourceTurnId, observation.sourceTurnStatus, observation.blockingInteractionIds,
  ] : dormant ? "dormant" : "unavailable");
}

/** Local, non-attaching activity authority. Tokens are never reused after eviction or restart. */
export class ThreadActivityService {
  readonly #states = new Map<string, ActivityRecord>();
  readonly #waiters = new Set<Waiter>();
  readonly #replacements = new Set<ReplacementWaiter>();
  readonly #origins: DirectInputRepository;
  readonly #queue: QueuedInputRepository;
  readonly #unsubscribe: () => void;
  #timer?: ReturnType<typeof setInterval>;
  #closed = false;

  constructor(readonly input: {
    readonly database: Database.Database;
    readonly actors: Pick<ConversationActorManager, "observeInputRuntime" | "isInputRuntimeDormant" | "isInputRuntimeInitializing" | "subscribeInputActivity">;
    readonly presentation: Pick<ThreadApplicationPresentationReader, "readCached">;
    readonly now?: () => number;
  }) {
    this.#origins = new DirectInputRepository(input.database);
    this.#queue = new QueuedInputRepository(input.database);
    this.#unsubscribe = input.actors.subscribeInputActivity((scope, threadId) => {
      const stateKey = key(scope, threadId);
      const before = this.#states.get(stateKey);
      if (!before) return;
      // Text deltas do not change input authority. Avoid querying durable state
      // for every streamed token while still observing every readiness edge,
      // including the end of an equivalent in-place replacement.
      const observation = input.actors.observeInputRuntime(scope, threadId);
      const dormant = !observation && input.actors.isInputRuntimeDormant(scope, threadId);
      if (before.runtime === runtimeKey(observation, dormant) &&
          (observation?.reestablishing ?? false) === (before.observation?.reestablishing ?? false)) return;
      try { this.#capture(before.scope, threadId); } catch { this.#states.delete(stateKey); }
      this.#drainWaiters();
    });
  }

  async capture(scope: RequestScope, threadId: string): Promise<ThreadInputContext> {
    // Authorize before waiting or reading presentation, then capture current
    // authority again after the cached (non-attaching) policy read. An in-place
    // replacement is pending, not lost: answer from its outcome within the
    // settlement bound, since a caller re-checks only once. No provider call.
    const deadline = this.#now() + SETTLEMENT_TIMEOUT_MILLISECONDS;
    let observed = this.#capture(scope, threadId);
    if (observed.pending) observed = await this.#afterReplacement(observed, scope, threadId, deadline);
    const { context: before, durable } = observed;
    if (this.#closed || before.authority !== "current" && before.manualListenStatus === "unavailable") return before;
    const presentation = await this.input.presentation.readCached(scope, threadId);
    observed = this.#capture(scope, threadId);
    if (observed.pending) observed = await this.#afterReplacement(observed, scope, threadId, deadline);
    const current = observed.context;
    const interactive = presentation.interactionMode === "interactive";
    const settingsReady = interactive && initialThreadSettingsReady(presentation);
    const writable = settingsReady && presentation.inputTargetAvailable;
    if (before.activityToken !== current.activityToken) {
      // A runtime can attach or change turns during the policy read. Ask for a fresh
      // check only when durable policy and user input stayed put across the transition.
      const retryable = writable && durable === observed.durable && before.userInputRevision === current.userInputRevision &&
        before.manualListenStatus !== "unavailable" && current.manualListenStatus !== "unavailable";
      return { ...current, automaticListenEligible: false, manualListenStatus: retryable ? "initializing" : "unavailable",
        steer: { availability: "unavailable" } };
    }
    return { ...current,
      automaticListenEligible: current.automaticListenEligible && settingsReady,
      manualListenStatus: writable ? current.manualListenStatus : "unavailable",
      steer: interactive ? current.steer : { availability: "unsupported" },
    };
  }

  async #afterReplacement(captured: Captured, scope: RequestScope, threadId: string, deadline: number): Promise<Captured> {
    while (captured.pending && !this.#closed && this.#now() < deadline && this.#replacements.size < MAX_SETTLEMENT_WAITERS) {
      await new Promise<void>(resolve => {
        this.#replacements.add({ scope: { ...scope }, threadId, deadline, resolve });
        this.#startTimer();
      });
      captured = this.#capture(scope, threadId);
    }
    return captured;
  }

  #capture(scope: RequestScope, threadId: string): Captured {
    const stored = prepareCached(this.input.database, `SELECT
      thread.title AS threadTitle, thread.backing_state AS backingState, thread.availability,
      thread.input_activity_revision AS activityRevision, inventory.inventory_state AS inventoryState,
      thread.user_input_revision AS userInputRevision, inventory.progress_park_revision AS progressParkRevision,
      workspace.availability AS workspaceAvailable, workspace.removed_at AS workspaceRemovedAt,
      project.removed_at AS projectRemovedAt,
      queue.pending, queue.blockingInputs,
      EXISTS (SELECT 1 FROM mutation_receipts receipt WHERE receipt.tenant_id = thread.tenant_id
        AND receipt.principal_id = thread.owner_principal_id AND receipt.thread_id = thread.id
        AND receipt.result_code = 'prepared') AS preparing,
      (EXISTS (SELECT 1 FROM mutation_receipts receipt WHERE receipt.tenant_id = thread.tenant_id
        AND receipt.principal_id = thread.owner_principal_id AND receipt.thread_id = thread.id
        AND ((receipt.result_code = 'uncertain' AND NOT ${automaticallyCheckedSteerSql}) OR (receipt.operation_kind = 'conversation_steer'
          AND receipt.result_code IN ('dispatched','pending_materialization') AND json_extract(receipt.result_json, '$.source') IS NOT 'queued_input')))
        OR EXISTS (SELECT 1 FROM conversation_creation_attempts attempt WHERE attempt.tenant_id = thread.tenant_id
          AND attempt.owner_principal_id = thread.owner_principal_id AND attempt.application_thread_id = thread.id
          AND attempt.force_reset_at IS NULL AND attempt.phase NOT IN ('bound','aborted_unpersisted'))) AS manualRecovery
      FROM application_threads thread
      JOIN thread_principal_state inventory ON inventory.tenant_id = thread.tenant_id
        AND inventory.principal_id = thread.owner_principal_id AND inventory.thread_id = thread.id
      JOIN workspaces workspace ON workspace.tenant_id = thread.tenant_id
        AND workspace.owner_principal_id = thread.owner_principal_id AND workspace.id = thread.workspace_id
      JOIN projects project ON project.tenant_id = workspace.tenant_id
        AND project.owner_principal_id = workspace.owner_principal_id AND project.id = workspace.project_id
      CROSS JOIN (
        SELECT coalesce(sum(batch_size), 0) AS pending, count(*) FILTER (WHERE non_blocking_failure = 0) AS blockingInputs
        FROM queued_inputs WHERE tenant_id = @tenantId AND owner_principal_id = @principalId
          AND application_thread_id = @threadId
          AND (state IN ('pending','retry_wait','dispatching','uncertain')
            OR (state = 'failed' AND failure_acknowledged_at IS NULL))
      ) queue
      WHERE thread.tenant_id = @tenantId AND thread.owner_principal_id = @principalId AND thread.id = @threadId
    `).get({ tenantId: scope.tenantId, principalId: scope.principalId, threadId }) as DurableObservation | undefined;
    if (!stored) throw new DomainError("not_found", "The input target is unavailable.");
    const observation = this.input.actors.observeInputRuntime(scope, threadId);
    const dormant = !observation && this.input.actors.isInputRuntimeDormant(scope, threadId);
    // Refresh the canonical display title on every read without making a rename an input-activity boundary.
    const durable = JSON.stringify([
      stored.activityRevision, stored.backingState, stored.availability,
      // Manual lifecycle changes advance activityRevision. Completing a
      // scheduled move shares the finishing turn's input boundary.
      stored.inventoryState === "archived" || stored.inventoryState === "snoozed",
      stored.workspaceAvailable, stored.workspaceRemovedAt, stored.projectRemovedAt,
    ]);
    const runtime = runtimeKey(observation, dormant);
    const stateKey = key(scope, threadId);
    const before = this.#states.get(stateKey);
    // A terminal bookend and its matching idle are one boundary, including when
    // either side is observed through an equivalent replacement snapshot. Every
    // other transition, including running again after idle, creates a fresh token.
    const matchingSettlement = before?.durable === durable && terminal(before.observation) && terminal(observation) &&
      before.observation?.ownerGeneration === observation?.ownerGeneration &&
      before.observation?.sourceTurnId === observation?.sourceTurnId &&
      settling(before.observation) && settling(observation) &&
      !before.observation?.settled && observation?.settled &&
      JSON.stringify(before.observation?.blockingInteractionIds) === JSON.stringify(observation?.blockingInteractionIds);
    const token = before && (before.durable === durable && before.runtime === runtime || matchingSettlement)
      ? before.token : randomUUID();
    this.#states.delete(stateKey);
    this.#states.set(stateKey, { scope: { ...scope }, token, durable, runtime, ...(observation ? { observation } : {}) });
    while (this.#states.size > MAX_ACTIVITY_CONTEXTS) this.#states.delete(this.#states.keys().next().value!);
    const targetAvailable = stored.availability === "available" && stored.workspaceAvailable === "available" &&
      stored.workspaceRemovedAt === null && stored.projectRemovedAt === null &&
      stored.inventoryState !== "archived" && stored.inventoryState !== "snoozed";
    const authority = stored.backingState === "unbound" ? "unbound"
      : stored.backingState === "bound" && observation?.authoritative ? "current" : "unavailable";
    const steerSupported = observation?.backendCapabilities.deliveryModes.includes("steer") === true;
    // Admission queues a Steer behind this same predicate, so never advertise one it would not admit.
    const operationBlocksSteer = stored.preparing !== 0 || stored.manualRecovery !== 0;
    const steerTarget = authority === "current" && targetAvailable && !operationBlocksSteer &&
      observation && stored.pending < MAXIMUM_ACTIVE_QUEUED_INPUTS && !this.#queue.hasSteerBlockingInput(scope, threadId)
      ? runningSteerTarget(observation)
      : undefined;
    // A dormant thread can be attached by ordinary input admission. Its cached
    // presentation supplies local permission to attempt input, not live provider
    // acceptance. A retained runtime, when present, must affirm its own support.
    const inputDelivery = threadInputDeliveryAvailability({
      backingState: stored.backingState, inventoryState: stored.inventoryState,
      available: targetAvailable, interactive: true, settingsReady: true,
      exclusivePendingSteer: stored.manualRecovery !== 0,
      runState: observation?.runState ?? "idle",
      submitSupported: observation ? observation.backendCapabilities.deliveryModes.includes("submit") : true,
      queuedInputCount: stored.pending,
    });
    const canAttempt = !this.#closed && stored.pending < MAXIMUM_ACTIVE_QUEUED_INPUTS &&
      (inputDelivery.submit || inputDelivery.queue);
    // A known Submit-capable owner can be settling or starting a turn. It has the
    // same bounded wait as an attaching owner, but neither can grant permission yet.
    let manualListenStatus: ThreadInputContext["manualListenStatus"] = "unavailable";
    if (canAttempt) {
      if (dormant) manualListenStatus = "ready";
      else if (observation?.authoritative) manualListenStatus = directInputRuntimeReady(observation) ? "ready" : "initializing";
      else if (!observation && this.input.actors.isInputRuntimeInitializing(scope, threadId)) manualListenStatus = "initializing";
    }
    return {
      observation, durable,
      pending: stored.backingState === "bound" && observation?.reestablishing === true,
      context: {
        threadId, threadTitle: boundDisplayText(stored.threadTitle).text, activityToken: token, authority,
        userInputRevision: stored.userInputRevision,
        progressMuted: stored.inventoryState === "parked",
        progressParkRevision: stored.progressParkRevision,
        runState: observation?.runState ?? null,
        ...(observation?.sourceTurnId ? { sourceTurnId: observation.sourceTurnId } : {}),
        automaticListenEligible: !this.#closed && targetAvailable && authority === "current" &&
          observation!.settled && observation!.backendCapabilities.deliveryModes.includes("submit") && observation!.blockingInteractionIds.length === 0 &&
          stored.pending < MAXIMUM_ACTIVE_QUEUED_INPUTS && stored.blockingInputs === 0 && !operationBlocksSteer,
        manualListenStatus,
        steer: authority !== "current" ? { availability: "unavailable" }
          : steerTarget ? { availability: "available", target: steerTarget }
          : steerSupported ? { availability: "unavailable" } : { availability: "unsupported" },
      },
    };
  }

  async summaryVoiceCurrent(
    scope: RequestScope,
    threadId: string,
    turnId: string,
    userInputRevision: number,
  ): Promise<boolean> {
    let captured = this.#capture(scope, threadId);
    if (captured.pending) {
      captured = await this.#afterReplacement(captured, scope, threadId, this.#now() + SETTLEMENT_TIMEOUT_MILLISECONDS);
    }
    const { context, observation } = captured;
    return !this.#closed && context.authority === "current" &&
      context.userInputRevision === userInputRevision && context.sourceTurnId === turnId &&
      observation?.settled === true && !observation.activeTurnId && terminal(observation) &&
      (context.runState === "idle" || (context.runState === "failed" && observation.sourceTurnStatus === "failed"));
  }

  originForTurn(scope: RequestScope, threadId: string, turnId: string): ClientOrigin | undefined {
    const observed = this.input.actors.observeInputRuntime(scope, threadId, turnId);
    return this.#origins.turnOrigin(scope, threadId, turnId,
      observed?.sourceTurnId === turnId ? observed.firstInput : undefined);
  }

  /** Total: voice context failures degrade to announce-only and never block the notification itself. */
  notificationContext(scope: RequestScope, threadId: string, sourceTurnId?: string): {
    readonly origin?: ClientOrigin;
    readonly recognitionTarget?: RecognitionTarget;
    readonly settlement?: Promise<RecognitionTarget | undefined>;
  } {
    let provenance: { readonly origin?: ClientOrigin } = {};
    try {
      const origin = sourceTurnId ? this.originForTurn(scope, threadId, sourceTurnId) : undefined;
      if (origin) provenance = { origin };
    } catch { /* Advisory attribution is optional; announce without it. */ }
    try {
      const { context: current, observation, pending } = this.#capture(scope, threadId);
      if (this.#closed || current.authority !== "current" && !pending ||
          sourceTurnId && current.sourceTurnId !== sourceTurnId) return provenance;
      const target: RecognitionTarget = { threadId, activityToken: current.activityToken,
        ...(sourceTurnId ? { sourceTurnId } : {}) };
      if (!sourceTurnId || !terminal(observation) || observation?.authoritative && observation.settled) {
        return { ...provenance, recognitionTarget: target };
      }
      // A terminal turn awaits its matching settlement, including one observed
      // through an equivalent replacement snapshot that is still being installed.
      if (this.#waiters.size >= MAX_SETTLEMENT_WAITERS) return provenance;
      const settlement = new Promise<RecognitionTarget | undefined>(resolve => {
        this.#waiters.add({ scope: { ...scope }, target, deadline: this.#now() + SETTLEMENT_TIMEOUT_MILLISECONDS, resolve });
      });
      this.#startTimer();
      return { ...provenance, recognitionTarget: target, settlement };
    } catch { return provenance; }
  }

  close(): void {
    this.#closed = true;
    this.#unsubscribe();
    clearInterval(this.#timer);
    this.#timer = undefined;
    for (const waiter of this.#waiters) waiter.resolve(undefined);
    this.#waiters.clear();
    for (const waiter of this.#replacements) waiter.resolve();
    this.#replacements.clear();
    this.#states.clear();
  }

  #now(): number { return (this.input.now ?? Date.now)(); }

  #startTimer(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => this.#drainWaiters(), 25);
    this.#timer.unref?.();
  }

  #drainWaiters(): void {
    for (const waiter of this.#waiters) {
      let captured: Captured | undefined;
      try { captured = this.#capture(waiter.scope, waiter.target.threadId); } catch { /* Target disappeared. */ }
      let done = true;
      let result: RecognitionTarget | undefined;
      // Loss of authority or the deadline releases announce-only speech; newer
      // activity releases the original, now stale, target; replacement keeps waiting.
      if (!captured || this.#now() >= waiter.deadline || captured.context.authority !== "current" && !captured.pending) result = undefined;
      else if (captured.context.activityToken !== waiter.target.activityToken) result = waiter.target;
      else if (captured.pending || !captured.observation?.settled) done = false;
      else result = waiter.target;
      if (done) { this.#waiters.delete(waiter); waiter.resolve(result); }
    }
    for (const waiter of this.#replacements) {
      let pending = false;
      try { pending = this.#capture(waiter.scope, waiter.threadId).pending; } catch { /* Answered by the re-capture. */ }
      if (!pending || this.#now() >= waiter.deadline) { this.#replacements.delete(waiter); waiter.resolve(); }
    }
    if (this.#waiters.size === 0 && this.#replacements.size === 0) { clearInterval(this.#timer); this.#timer = undefined; }
  }
}
