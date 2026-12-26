import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import { backendConversationEventSchema, backendConversationSnapshotSchema, type BackendConversationEvent, type BackendConversationSnapshot,
  type DriverInteraction, type SequencedBackendEvent } from "../../../shared/protocol/backend.js";
import { boundDisplayText, boundText } from "../../conversations/payload-policy.js";
import { BackendError, type AttachConversationInput, type BackendEventListener, type ConversationHandle,
  type EstablishProjectionInput, type HistoryPageInput, type InteractionResponseInput, type InterruptConversationInput,
  type LocateTurnInput, type RegisteredBackendActionInput, type SubmitTurnInput, type SteerTurnInput, type SteerTurnResult } from "../contracts.js";
import type { AntigravityBinding } from "./binding.js";
import type { UsageSnapshot } from "../../../shared/protocol/conversation.js";
import { hasOutstandingBackgroundActivity } from "../../../shared/protocol/background-activity.js";
import { antigravityCapabilities, antigravityConfigOption, antigravityConfigValue, antigravitySelectOptions } from "./catalog.js";
import { unavailable, unsupported, type AntigravityDriver } from "./driver.js";
import { antigravityHistoryPage, antigravityWindowSnapshot, locateAntigravityTurn, projectAntigravityHistory, type AntigravityProjection } from "./history.js";
import { antigravityInputOutcome, type AntigravityAttachment, type AntigravityCommand, type AntigravityEvent,
  type AntigravityHistory, type AntigravityOutcome, type AntigravitySetup } from "./port.js";
import { buildAntigravityPrompt } from "./submission.js";
import { settleObservedAntigravityArchive } from "./archive-preparation.js";
import { AntigravityUsage } from "./usage.js";
import { antigravityFailureError, antigravityReadError, antigravityReleaseError, antigravitySettingDiagnostic, antigravitySettingRejection, antigravityTransportError } from "./errors.js";
import { attachmentDiagnostic } from "../../diagnostics/attachment-diagnostics.js";

const receiptPollIntervalMs = 1_000;

export class AntigravityHandle implements ConversationHandle {
  #releaseQuota?: () => void;
  readonly automaticEviction = "client_detach" as const;
  readonly binding;
  readonly #lifetime = new AbortController();
  readonly #control = new AbortController();
  readonly #rawListeners = new Set<(event: BackendConversationEvent) => void>();
  readonly #listeners = new Set<BackendEventListener>();
  readonly #journal: SequencedBackendEvent[] = [];
  readonly #permissions = new Map<string, AntigravityAttachment["pendingPermissions"][number]>();
  readonly #resolvedPermissions = new Set<string>();
  #permissionReadChanges?: Set<string>;
  #permissionSequence: number;
  readonly #activePromptIds = new Set<string>();
  readonly #receipts = new Map<string, AntigravityOutcome>();
  readonly #steersAwaitingHistoryRead = new Set<string>();
  // The queue serializes new Steers. Only its current unsent input can wait
  // for readable native activity, independently of earlier retained receipts.
  #steerAwaitingNativeState?: { operationId: string };
  readonly #acknowledgedOperations = new Set<string>();
  readonly #receiptWaiters = new Set<() => void>();
  readonly #receiptPolledAt = new Map<string, number>();
  readonly #controlOperations = new Map<string, AntigravityCommand["type"]>();
  readonly #ackReady = new Set<string>();
  readonly #ackAttemptedAt = new Map<string, number>();
  readonly #inFlightRequests = new Set<string>();
  readonly #waitingOperations = new Set<string>();
  readonly #requestedSetters = new Set<string>();
  readonly #appliedSetters = new Set<string>();
  readonly #configurationApplications = new Map<string, Promise<void>>();
  readonly #accounting;
  #native!: AntigravityHistory;
  #nativeProjection!: AntigravityProjection;
  #projection!: AntigravityProjection;
  #lastHistoryReadAt = -Infinity;
  #lastSteerRecheckAt = -Infinity;
  #accountedRevision?: string;
  #lastAccountingAttemptAt = -Infinity;
  #deferredHistoryRefresh?: ReturnType<typeof setTimeout>;
  #setup: AntigravitySetup;
  #loading: boolean;
  #sequence = 0;
  #journalBytes = 0;
  #after: number;
  #closed = false;
  #closing?: Promise<void>;
  #drained = false;
  #loop?: Promise<void>;
  #queue: Promise<unknown> = Promise.resolve();
  #pendingSubmit?: string;
  #streaming = false;
  #disconnected = false;
  #recovering = false;
  #observationGapReported = false;
  #ownerUnavailable = false;
  // Background work confirmed before the first disconnect; unknown afterwards.
  #backgroundBeforeDisconnect?: BackendConversationSnapshot["backgroundActivity"];
  #serviceRetired = false;
  #contextUsage?: UsageSnapshot["context"];
  #configurationSequence: number;
  constructor(readonly driver: AntigravityDriver, readonly attached: AttachConversationInput,
    readonly detail: AntigravityBinding, readonly attachment: AntigravityAttachment) {
    this.binding = attached.binding; this.#setup = attachment.setup; this.#after = attachment.retainedAfterSequence;
    this.#loading = attachment.loading === true;
    this.#disconnected = attachment.closed === true;
    this.#permissionSequence = attachment.throughSequence;
    this.#configurationSequence = attachment.throughSequence;
    this.#accounting = new AntigravityUsage(driver.input.usage, this.binding, detail.nativeNamespaceKey);
    this.#control.signal.addEventListener("abort", () => this.#cancelDeferredHistoryRefresh(), { once: true });
  }
  get retirementBlocked(): boolean { return !!this.#pendingSubmit || this.#ackReady.size > 0 || [...this.#controlOperations].some(([id, kind]) =>
    (kind === "set_config" || kind === "set_mode") && this.#requestedSetters.has(id) && !this.#appliedSetters.has(id)) || [...this.#receipts.values()].some(value =>
    value.status === "pending" || value.status === "failed" && value.failure.delivery === "sent_outcome_unknown"); }
  /**
   * A replaced execution-host service retired this runtime and every process
   * it launched. Vouch only when no receipt, permission, setter or request is
   * outstanding and no background work was running before the disconnect.
   */
  get providerServiceReplacementSafe(): boolean | undefined {
    if (this.#closed || this.retirementBlocked || this.#streaming || this.#permissions.size > 0 || this.#inFlightRequests.size > 0 ||
      this.#waitingOperations.size > 0 || this.#controlOperations.size > 0 || this.#configurationApplications.size > 0) return false;
    if (!this.#serviceRetired) return undefined;
    return !hasOutstandingBackgroundActivity(this.#backgroundBeforeDisconnect);
  }
  get scope() { return { binding: this.detail, key: this.driver.input.correlationKey }; }
  get identity() { return { sessionId: this.detail.sessionId, cwd: this.detail.canonicalWorkspacePath }; }
  async initialize(): Promise<void> {
    if (!this.#loading && !this.#disconnected) this.driver.input.modeCatalog.observe(this.#setup);
    // Control is independent of transcript acquisition and revoked on owner loss.
    if (!this.#disconnected) this.attached.onControlReady?.({ generation: this.attachment.generation, lifetime: this.#control.signal,
      interrupt: input => this.interrupt(input), reconcileInterrupt: input => this.reconcileInterrupt(input) });
    for (const pending of this.attachment.pendingPermissions) this.#permissions.set(pending.requestId, pending);
    this.#observeActivePrompts(this.attachment.activePromptIds);
    await this.#refresh(false);
    // A freshly attached owner can recover an uncertain steer before any new
    // native row or receipt transition. Active IDs were seeded as pending.
    for (const id of this.#activePromptIds) {
      const receipt = this.#receipts.get(id);
      if (receipt?.status === "pending" && !receipt.strandedAfterPermissionRejection && !this.#nativeProjection.stagedSteers.has(id))
        this.attached.onSteerStatusChanged?.({ backendCorrelation: id });
    }
    for (const operationId of this.attachment.retainedOperationIds) {
      if (this.#receipts.has(operationId) || this.#acknowledgedOperations.has(operationId)) continue;
      this.#observeReceipt(operationId, await this.driver.input.port.outcome({ handleId: this.attachment.handleId, operationId }, this.#lifetime.signal)
        .catch(error => { throw antigravityReadError(error, this.#lifetime.signal); }));
    }
    this.#syncQuota();
    this.#loop = this.#observe();
  }
  #syncQuota(): void {
    if (this.#closed || this.#loading || this.#recovering || this.#disconnected || this.#ownerUnavailable || this.#control.signal.aborted) {
      this.#releaseQuota?.();
      this.#releaseQuota = undefined;
    } else {
      this.#releaseQuota ??= this.driver.input.accountUsage?.retain({ applicationThreadId: this.binding.applicationThreadId,
        handleId: this.attachment.handleId, generation: this.attachment.generation });
    }
  }
  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const work = this.#queue.then(operation); this.#queue = work.catch(() => undefined); return work;
  }
  #assert(): void { if (this.#closed || this.#control.signal.aborted) throw unavailable("The Antigravity session is disconnected."); }
  #emit(event: BackendConversationEvent): void {
    if (this.#closed) return;
    const validated = backendConversationEventSchema.parse(event);
    const sequenced = { handleSequence: ++this.#sequence, event: validated };
    this.#journal.push(sequenced); this.#journalBytes += Buffer.byteLength(JSON.stringify(sequenced));
    while (this.#journal.length > 1024 || this.#journalBytes > 16 * 1024 * 1024) {
      const removed = this.#journal.shift(); if (!removed) break;
      this.#journalBytes -= Buffer.byteLength(JSON.stringify(removed));
    }
    for (const listener of this.#rawListeners) { try { listener(validated); } catch { /* Observers cannot change provider authority. */ } }
    for (const listener of this.#listeners) { try { listener(sequenced); } catch { /* Independent observer boundary. */ } }
    if (event.type === "interaction_opened") for (const wake of this.#receiptWaiters) wake();
  }
  #observeActivePrompts(ids: readonly string[]): void {
    // A page can arrive after a local dispatch or settlement. Merge exact IDs
    // and let the corresponding operation outcome retire each pending prompt.
    for (const id of ids) {
      if (this.#acknowledgedOperations.has(id)) continue;
      this.#activePromptIds.add(id);
      if (!this.#receipts.has(id)) this.#receipts.set(id, { status: "pending" });
    }
  }
  #observeReceipt(operationId: string, outcome: AntigravityOutcome): AntigravityOutcome {
    if (!this.#controlOperations.has(operationId)) outcome = antigravityInputOutcome(outcome);
    if (this.#acknowledgedOperations.has(operationId)) return outcome;
    const previous = this.#receipts.get(operationId);
    this.#receipts.set(operationId, outcome);
    if (!this.#controlOperations.has(operationId) && !isDeepStrictEqual(previous, outcome))
      this.attached.onSteerStatusChanged?.({ backendCorrelation: operationId });
    return outcome;
  }
  #setOwnerUnavailable(unavailable: boolean, recheckRetained = false): void {
    if (this.#ownerUnavailable === unavailable && !recheckRetained) return;
    this.#ownerUnavailable = unavailable;
    this.#notifySteerReceipts();
  }
  #notifySteerReceipts(): void {
    for (const id of this.#receipts.keys()) if (!this.#controlOperations.has(id))
      this.attached.onSteerStatusChanged?.({ backendCorrelation: id });
  }
  recheckSteerAfterHistoryRead(operationId: string): void {
    if (!this.#closed && !this.#control.signal.aborted && !this.#acknowledgedOperations.has(operationId)) this.#steersAwaitingHistoryRead.add(operationId);
  }
  async #refresh(emit: boolean, force = false): Promise<void> {
    const previousUsage = this.#projection?.usage;
    await this.#acknowledgeAbandoned(this.#lifetime.signal, force)
      .catch(error => { throw antigravityReadError(error, this.#lifetime.signal); });
    // Operation outcomes have independent retention. A dropped event page must
    // not leave a completed request permanently pending in this handle.
    for (const [operationId, outcome] of this.#receipts) if (!this.#inFlightRequests.has(operationId) && (outcome.status === "pending" ||
      outcome.status === "failed" && outcome.failure.delivery === "sent_outcome_unknown")) await this.#pollReceipt(operationId);
    await this.#settleControls();
    for (const operationId of this.#ackReady) await this.#ackReceipt(operationId, true, true);
    // Notifications and receipt waits share one bounded history cadence. They
    // still process control events immediately; native history also polls when
    // no ACP events arrive, because children and continuations can write it.
    const awaitingNativeState = this.#steerAwaitingNativeState;
    let changed = false, checkedHistory = false;
    if (force || !this.#native || performance.now() - this.#lastHistoryReadAt >= 250) {
      this.#cancelDeferredHistoryRefresh();
      const history = await this.driver.input.port.readHistory({ ...this.identity,
        ...(this.#native ? { knownRevision: this.#native.native.revision } : {}) }, this.#lifetime.signal)
        .catch(error => { throw antigravityReadError(error, this.#lifetime.signal); });
      this.#lastHistoryReadAt = performance.now();
      checkedHistory = true;
      if (history && history.native.revision !== this.#native?.native.revision) {
        const projected = projectAntigravityHistory(history.native, this.scope);
        for (const id of projected.stagedSteers) if (!this.#nativeProjection?.stagedSteers.has(id))
          this.attached.onSteerStatusChanged?.({ backendCorrelation: id });
        for (const id of this.#nativeProjection?.stagedSteers ?? []) if (!projected.stagedSteers.has(id))
          this.attached.onSteerStatusChanged?.({ backendCorrelation: id });
        // A callback can finish while its native execution is still writing.
        // Recheck such receipts once the native inventory actually settles.
        if (projected.quiescent && !this.#nativeProjection?.quiescent) {
          for (const [id, receipt] of this.#receipts) if (receipt.status !== "pending" && !this.#controlOperations.has(id))
            this.attached.onSteerStatusChanged?.({ backendCorrelation: id });
        }
        this.#native = history; this.#nativeProjection = projected; changed = true;
      }
      if (!this.#nativeProjection) throw unavailable("Antigravity did not supply an initial history snapshot.");
    } else this.#deferHistoryRefresh();
    // Keep native evidence separate from transient transport, permission and
    // usage state so unchanged history can still publish those transitions.
    const projection = { ...this.#nativeProjection, snapshot: { ...this.#nativeProjection.snapshot },
      usage: { ...this.#nativeProjection.usage } };
    if (this.#contextUsage) projection.usage.context = this.#contextUsage;
    if (this.#loading) projection.snapshot.runState = "reconciling";
    if (projection.snapshot.runState === "reconciling" && this.#streaming) projection.snapshot.runState = "running";
    if (this.#permissions.size && (projection.snapshot.runState === "running" || projection.snapshot.runState === "reconciling"))
      projection.snapshot.runState = "running";
    if (this.#disconnected) projection.snapshot.runState = "disconnected";
    if (this.#pendingSubmit && projection.snapshot.runState === "idle" && !Object.values(projection.snapshot.turnsById).some(
      turn => turn.completionCorrelations?.includes(this.#pendingSubmit!))) projection.snapshot.runState = "starting";
    // Recent agy releases keep an ACP callback open across non-daemon wakes.
    // A terminal native turn still completes once, independently of when the
    // execution host will admit the next ordinary prompt.
    for (const id of this.#activePromptIds) if (this.#receipts.get(id)?.status !== "pending") this.#activePromptIds.delete(id);
    // Recovery and admission reads can fail independently of observation.
    // Signal once on a fresh, healthy read even if the revision did not
    // change. Repeated forced refreshes cannot accelerate this cadence.
    if (checkedHistory && this.#lastHistoryReadAt - this.#lastSteerRecheckAt >= receiptPollIntervalMs) {
      if (awaitingNativeState && this.#steerAwaitingNativeState === awaitingNativeState &&
          !this.#disconnected && !this.#closed && !this.#control.signal.aborted &&
          (this.#activePromptIds.size || this.#nativeProjection.steerTargetKnown)) {
        this.#steersAwaitingHistoryRead.add(awaitingNativeState.operationId);
        this.#steerAwaitingNativeState = undefined;
      }
      if (this.#steersAwaitingHistoryRead.size) {
        this.#lastSteerRecheckAt = this.#lastHistoryReadAt;
        const pending = [...this.#steersAwaitingHistoryRead];
        this.#steersAwaitingHistoryRead.clear();
        for (const id of pending) this.attached.onSteerStatusChanged?.({ backendCorrelation: id });
      }
    }
    const foregroundSettled = projection.snapshot.runState === "idle";
    if (this.#activePromptIds.size && !this.#loading && (foregroundSettled || projection.snapshot.runState === "reconciling"))
      projection.snapshot.runState = "running";
    if (this.#disconnected && projection.snapshot.backgroundActivity) {
      // Newer native evidence of background work invalidates the idle proof
      // taken before the disconnect; it never restores one.
      if (hasOutstandingBackgroundActivity(projection.snapshot.backgroundActivity)) this.#backgroundBeforeDisconnect = projection.snapshot.backgroundActivity;
      projection.snapshot.backgroundActivity = this.#disconnectedBackground(projection.snapshot.backgroundActivity);
    }
    if (emit && this.#projection) this.#diff(this.#projection.snapshot, projection.snapshot);
    this.#projection = projection;
    if (foregroundSettled) this.#streaming = false;
    if (emit && JSON.stringify(previousUsage) !== JSON.stringify(projection.usage)) this.#emit({ type: "usage_changed", usage: projection.usage });
    if (this.#accountedRevision !== this.#native.native.revision && (changed || performance.now() - this.#lastAccountingAttemptAt >= 250)) {
      this.#lastAccountingAttemptAt = performance.now();
      if (this.#accounting.update(this.#native.native, projection, emit ? "live" : "history")) this.#accountedRevision = this.#native.native.revision;
    }
    for (const turn of Object.values(projection.snapshot.turnsById)) for (const correlation of turn.completionCorrelations ?? []) {
      if (this.#pendingSubmit === correlation) this.#pendingSubmit = undefined;
      // Publication is asynchronous and may need retry even after the provider
      // outcome was acknowledged; native equality is not application receipt
      // acknowledgement. Retry at the bounded history-check cadence.
      if (checkedHistory || this.#receipts.has(correlation)) this.attached.onSubmissionObserved?.({ backendCorrelation: correlation });
      if (turn.status !== "in_progress" && this.#receipts.get(correlation)?.status !== "pending") await this.#ackReceipt(correlation, true);
    }
  }
  #cancelDeferredHistoryRefresh(): void {
    if (this.#deferredHistoryRefresh !== undefined) clearTimeout(this.#deferredHistoryRefresh);
    this.#deferredHistoryRefresh = undefined;
  }
  #deferHistoryRefresh(): void {
    if (this.#deferredHistoryRefresh !== undefined || this.#closed || this.#control.signal.aborted) return;
    // Flush the trailing event even if the provider goes quiet and observe()
    // enters its one-second long poll. Repeated chunks never postpone the flush.
    const timer = setTimeout(() => {
      void this.#serialize(async () => {
        if (this.#deferredHistoryRefresh !== timer || this.#closed || this.#control.signal.aborted) return;
        this.#deferredHistoryRefresh = undefined;
        try { await this.#refresh(true); }
        catch (error) {
          this.#reportObservation("disconnected", "deferred_refresh", error);
          this.#markDisconnected();
        }
      }).catch(() => undefined);
    }, Math.max(1, Math.ceil(250 - (performance.now() - this.#lastHistoryReadAt))));
    this.#deferredHistoryRefresh = timer; timer.unref();
  }
  #markDisconnected(): void {
    if (this.#closed || this.#control.signal.aborted) return;
    this.#cancelDeferredHistoryRefresh();
    const before = this.#projection.snapshot;
    if (!this.#disconnected) this.#backgroundBeforeDisconnect = before.backgroundActivity;
    this.#disconnected = true; this.#recovering = true; this.#streaming = false;
    this.#syncQuota();
    const snapshot: BackendConversationSnapshot = { ...before, runState: "disconnected",
      ...(before.backgroundActivity ? { backgroundActivity: this.#disconnectedBackground(before.backgroundActivity) } : {}) };
    this.#projection = { ...this.#projection, snapshot };
    this.#diff(before, snapshot);
  }
  /** Retirement of the whole service settles background work confirmed idle before the disconnect. */
  #disconnectedBackground(activity: NonNullable<BackendConversationSnapshot["backgroundActivity"]>) {
    return this.#serviceRetired && this.#backgroundBeforeDisconnect && !hasOutstandingBackgroundActivity(this.#backgroundBeforeDisconnect)
      ? this.#backgroundBeforeDisconnect : { ...activity, state: "unknown" as const };
  }
  #observeServiceRetired(): void {
    if (this.#serviceRetired || this.#closed) return;
    this.#serviceRetired = true;
    const before = this.#projection.snapshot;
    if (!before.backgroundActivity) return;
    const snapshot: BackendConversationSnapshot = { ...before, backgroundActivity: this.#disconnectedBackground(before.backgroundActivity) };
    this.#projection = { ...this.#projection, snapshot };
    this.#diff(before, snapshot);
  }
  #diff(before: BackendConversationSnapshot, after: BackendConversationSnapshot): void {
    if (before.turnsById !== after.turnsById || before.itemsById !== after.itemsById) for (const id of after.orderedBackendTurnIds) {
      const turn = after.turnsById[id]!; const previous = before.turnsById[id];
      if (!previous) this.#emit({ type: "turn_started", turn: { ...turn, status: "in_progress", endedBy: undefined, completedAt: undefined, failure: undefined } });
      for (const itemId of turn.orderedBackendItemIds) {
        const item = after.itemsById[itemId]!;
        if (JSON.stringify(item) === JSON.stringify(before.itemsById[itemId])) continue;
        this.#emit({ type: item.status === "streaming" ? before.itemsById[itemId] ? "item_updated" : "item_started" : "item_completed", item });
      }
      if (JSON.stringify(turn) === JSON.stringify(previous)) continue;
      // A late diagnostic can enrich a proven failure without settling the
      // same operation again. A newly correlated submission still needs its
      // completion even when the native turn was already terminal.
      if (turn.status === "in_progress" || (previous?.status === turn.status &&
          isDeepStrictEqual(previous.completionCorrelations, turn.completionCorrelations))) {
        this.#emit({ type: "turn_updated", turn });
      } else {
        this.#emit({ type: "turn_completed", turn, ...(!this.#streaming ? { completionProvenance: "recovered" as const } : {}) });
      }
    }
    if (before.runState !== after.runState || before.activeBackendTurnId !== after.activeBackendTurnId)
      this.#emit({ type: "run_state_changed", state: after.runState, ...(after.activeBackendTurnId ? { activeBackendTurnId: after.activeBackendTurnId } : {}) });
    if (JSON.stringify(before.backgroundActivity) !== JSON.stringify(after.backgroundActivity) && after.backgroundActivity)
      this.#emit({ type: "background_activity_changed", activity: after.backgroundActivity });
  }
  #reportObservation(outcome: "disconnected" | "recovered" | "handle_closed", stage?: string, error?: unknown): void {
    if (this.#closed || this.#control.signal.aborted) return;
    if (outcome === "disconnected" && this.#observationGapReported) return;
    if (outcome === "recovered" && !this.#observationGapReported) return;
    this.#observationGapReported = outcome === "disconnected";
    const { applicationThreadId, backendInstanceId, executionEnvironmentId } = this.binding;
    attachmentDiagnostic("antigravity_thread_observation", {
      applicationThreadId, backendInstanceId, executionEnvironmentId, stage, outcome,
    }, error);
  }
  async #observe(): Promise<void> {
    while (!this.#closed) {
      let stage = "observe";
      try {
        const observed = await this.driver.input.port.observe({ handleId: this.attachment.handleId, afterSequence: this.#after }, this.#lifetime.signal);
        await this.#serialize(async () => {
          if (this.#closed) return;
          stage = "apply_observation";
          const replayGap = observed.retainedAfterSequence > this.#after;
          if (replayGap) {
            this.#recovering = true; this.#streaming = false;
            if (this.#loading) {
              // The load response or a human decision may have fallen out of
              // the bounded replay. Recover the exact handle's current state.
              const retained = await this.driver.input.port.attachExisting(this.identity, this.#lifetime.signal);
              if (!retained || retained.handleId !== this.attachment.handleId || retained.generation !== this.attachment.generation)
                throw unavailable("The Antigravity session load is no longer retained.");
              this.#applyRetainedSetup(retained);
              this.#applyRetainedPermissions(retained);
            }
            this.#emit({ type: "resnapshot_required", reason: "sequence_gap" });
          }
          for (const event of observed.events) if (event.sequence > this.#after) this.#accept(event);
          // ACP events have already entered the retained handle journal. Their
          // acknowledgement is independent of passive SQLite acquisition.
          this.#observeActivePrompts(observed.activePromptIds);
          this.#after = observed.throughSequence;
          stage = "acknowledge";
          await this.driver.input.port.acknowledge({ handleId: this.attachment.handleId, throughSequence: this.#after }, this.#lifetime.signal);
          this.#disconnected = observed.closed;
          stage = "refresh";
          await this.#refresh(true, this.#recovering || observed.closed);
          this.#recovering = false;
          this.#setOwnerUnavailable(observed.closed, replayGap);
          this.#syncQuota();
          this.#reportObservation(observed.closed ? "handle_closed" : "recovered");
        });
        if (observed.closed) { this.#control.abort(); this.#emit({ type: "resnapshot_required", reason: "provider_handle_closed" }); return; }
      } catch (error) {
        if (this.#closed) return;
        // Store the emitted state as well: an unchanged native revision on
        // reconnect must still produce the restoring state transition.
        const firstGap = !this.#recovering;
        await this.#serialize(async () => {
          this.#reportObservation("disconnected", stage, error);
          this.#markDisconnected();
        });
        // Reconnect only to retained authority; a missing owner cannot authorize
        // launching/replaying a prompt from this handle.
        const changed = new Set<string>();
        this.#permissionReadChanges = changed;
        try {
          const retained = await this.driver.input.port.attachExisting(this.identity, this.#lifetime.signal);
          await this.#serialize(async () => {
            if (this.#closed || this.#control.signal.aborted) return;
            if (!retained || retained.handleId !== this.attachment.handleId || retained.generation !== this.attachment.generation) {
              this.#control.abort(); this.#notifySteerReceipts();
              this.#emit({ type: "resnapshot_required", reason: "provider_handle_closed" }); return;
            }
            this.#applyRetainedSetup(retained);
            this.#observeActivePrompts(retained.activePromptIds);
            this.#applyRetainedPermissions(retained, changed);
            this.#disconnected = retained.closed === true;
            // Exact retained ownership is independent of transcript reads.
            this.#setOwnerUnavailable(this.#disconnected, firstGap);
            this.#syncQuota();
          });
          if (this.#control.signal.aborted) return;
        } catch { if (!this.#closed) this.#setOwnerUnavailable(true); }
        finally { if (this.#permissionReadChanges === changed) this.#permissionReadChanges = undefined; }
        if (this.driver.input.port.serviceReplaced) {
          // The retained owner retired with its service and can never return.
          // Stay disconnected until the backend is rebuilt; do not keep polling.
          await this.#serialize(async () => { this.#observeServiceRetired(); this.#notifySteerReceipts(); });
          return;
        }
        await delay(500, undefined, { signal: this.#lifetime.signal }).catch(() => undefined);
      }
    }
  }
  #openPermission(pending: AntigravityAttachment["pendingPermissions"][number]): void {
    if (this.#resolvedPermissions.has(pending.requestId)) return;
    const current = this.#permissions.get(pending.requestId);
    if (current && isDeepStrictEqual(permissionInteraction(current), permissionInteraction(pending))) return;
    this.#permissionReadChanges?.add(pending.requestId);
    this.#permissions.set(pending.requestId, pending);
    this.#emit({ type: "interaction_opened", interaction: permissionInteraction(pending) });
  }
  #applyRetainedPermissions(retained: AntigravityAttachment, changed?: ReadonlySet<string>): void {
    if (retained.throughSequence < this.#permissionSequence) return;
    const pendingIds = new Set(retained.pendingPermissions.map(pending => pending.requestId));
    for (const id of this.#permissions.keys()) if (!changed?.has(id) && !pendingIds.has(id)) this.#resolvePermission(id);
    for (const pending of retained.pendingPermissions) if (!changed?.has(pending.requestId)) this.#openPermission(pending);
    // Inventory supersedes older permission events still awaiting delivery.
    // A local response completed during this read wins.
    this.#permissionSequence = retained.throughSequence;
    for (const id of this.#resolvedPermissions) if (!pendingIds.has(id)) this.#resolvedPermissions.delete(id);
  }
  #resolvePermission(id: string): void {
    this.#permissionReadChanges?.add(id);
    if (this.#permissions.delete(id)) this.#emit({ type: "interaction_resolved", backendInteractionId: id });
  }
  #accept(event: AntigravityEvent): void {
    if (event.kind === "permission") {
      if (event.sequence <= this.#permissionSequence) return;
      this.#permissionSequence = event.sequence;
      this.#openPermission(event);
    } else if (event.kind === "permission_resolved") {
      if (event.sequence <= this.#permissionSequence) return;
      this.#permissionSequence = event.sequence;
      this.#resolvePermission(event.requestId); this.#resolvedPermissions.delete(event.requestId);
    } else if (event.kind === "operation") {
      if (!this.#acknowledgedOperations.has(event.operationId)) this.#observeReceipt(event.operationId, event.outcome);
      for (const wake of this.#receiptWaiters) wake();
      if (event.operationId === this.#pendingSubmit && event.outcome.status !== "pending") this.#pendingSubmit = undefined;
    } else if (event.kind === "session_loaded") {
      if (event.sequence > this.#configurationSequence) {
        this.#configurationSequence = event.sequence; this.#loading = false;
        this.#applySetup({ initialize: this.#setup.initialize, session: event.session });
      }
    } else if (event.kind === "update") {
      const update = event.notification.update;
      if (!this.#loading && update.sessionUpdate === "config_option_update" && event.sequence > this.#configurationSequence) {
        this.#configurationSequence = event.sequence;
        this.#applyConfigOptions(update.configOptions);
      }
      if (update.sessionUpdate === "usage_update" && Number.isSafeInteger(update.used) && update.used >= 0 &&
        Number.isSafeInteger(update.size) && update.size > 0) {
        this.#contextUsage = { usedTokens: update.used, windowTokens: update.size, percent: update.used * 100 / update.size };
      }
      if (!this.#loading && !this.#recovering && event.sequence > this.attachment.throughSequence &&
        (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk")) this.#streaming = true;
    } else { this.#disconnected = true; }
  }
  async establishProjection(input: EstablishProjectionInput) {
    return this.#serialize(async () => {
      input.signal.throwIfAborted(); await this.#refresh(true, true); input.signal.throwIfAborted();
      const sequence = this.#sequence;
      const page = antigravityHistoryPage(this.#projection.snapshot, { limit: 50, signal: input.signal });
      const { previousCursor } = page;
      const snapshot = backendConversationSnapshotSchema.parse(antigravityWindowSnapshot(this.#projection.snapshot, page));
      return { handleSequence: sequence, snapshot, history: { operational: true, ...(previousCursor ? { previousCursor } : {}) },
        subscribeFromNext: (listener: BackendEventListener) => {
          if ((this.#journal[0]?.handleSequence ?? sequence + 1) > sequence + 1) listener({ handleSequence: this.#sequence,
            event: { type: "resnapshot_required", reason: "buffer_overflow" } });
          else for (const event of this.#journal) if (event.handleSequence > sequence) listener(event);
          this.#listeners.add(listener);
          for (const pending of this.#permissions.values()) this.#emit({ type: "interaction_opened", interaction: permissionInteraction(pending) });
          return () => { this.#listeners.delete(listener); };
        } };
    });
  }
  async history(input: HistoryPageInput) { this.#assert(); return antigravityHistoryPage(this.#projection.snapshot, input); }
  async locateTurn(input: LocateTurnInput) { this.#assert(); return locateAntigravityTurn(this.#projection.snapshot, input); }
  #capabilities() {
    return antigravityCapabilities(this.#setup, this.driver.connection.id);
  }
  async backendCapabilities() { this.#assert(); return this.#capabilities(); }
  async usage() { this.#assert(); return this.#projection.usage; }
  isNativeRecoveryTurn(backendTurnId: string): boolean { return backendTurnId.startsWith("continuation:"); }
  async captureSubmissionRetryAnchor(): Promise<string> {
    this.#assert(); await this.#serialize(() => this.#refresh(true, true));
    if (this.#projection.snapshot.runState !== "idle" || this.#pendingSubmit) throw unsupported("Wait for the current Antigravity turn to settle.");
    return this.#native.native.revision;
  }
  async #request(operationId: string, command: AntigravityCommand): Promise<AntigravityOutcome> {
    this.#assert();
    if (this.#steerAwaitingNativeState?.operationId === operationId) this.#steerAwaitingNativeState = undefined;
    const setter = command.type === "set_config" || command.type === "set_mode";
    if (setter) this.driver.assertPermissionLaunch(this.binding.applicationThreadId, this.attachment.skipToolPermissions);
    const newSetter = setter && !this.#requestedSetters.has(operationId);
    if (newSetter) this.#requestedSetters.add(operationId);
    if (command.type !== "prompt" && command.type !== "steer") this.#controlOperations.set(operationId, command.type);
    this.#receipts.set(operationId, { status: "pending" });
    this.#inFlightRequests.add(operationId);
    try {
      const outcome = await this.driver.input.port.request({ handleId: this.attachment.handleId, operationId, command }, this.#lifetime.signal);
      const observed = this.#receipts.get(operationId);
      const retained = observed && (observed.status !== "pending" && outcome.status !== "completed" ||
        observed.status === "pending" && observed.strandedAfterPermissionRejection && outcome.status === "pending") ? observed : outcome;
      if (retained.status === "pending" && (command.type === "prompt" || command.type === "steer")) this.#activePromptIds.add(operationId);
      return this.#observeReceipt(operationId, retained);
    } catch (error) {
      const mapped = antigravityTransportError(error, command);
      if (mapped instanceof BackendError && !mapped.crossedSubmissionBoundary) {
        if (newSetter) this.#requestedSetters.delete(operationId);
        if (mapped.steerRejectionReason === "runtime_transition" && mapped.backendCode === "antigravity_native_state_unavailable")
          this.#steerAwaitingNativeState = { operationId };
        this.#receipts.delete(operationId); this.#controlOperations.delete(operationId); throw mapped;
      }
      this.#receipts.set(operationId, { status: "failed", failure: { code: "antigravity_delivery_unknown", delivery: "sent_outcome_unknown" } });
      throw mapped instanceof BackendError ? mapped : unknown();
    } finally { this.#inFlightRequests.delete(operationId); }
  }
  async #wait(operationId: string, deadline = Date.now() + 30_000): Promise<AntigravityOutcome> {
    this.#waitingOperations.add(operationId);
    try {
      while (Date.now() < deadline) {
        try { this.#assert(); } catch { throw unknown(); }
        const cached = this.#receipts.get(operationId);
        let outcome: AntigravityOutcome;
        try { outcome = cached && cached.status !== "pending" ? cached : await this.#pollReceipt(operationId); }
        catch { throw unknown(); }
        if (outcome.status === "failed") { await this.#ackReceipt(operationId); throw outcomeError(outcome); }
        if (outcome.status === "completed") return outcome;
        await this.#waitForReceipt(Math.min(receiptPollIntervalMs, deadline - Date.now())).catch(() => { throw unknown(); });
      }
      throw unknown();
    } finally { this.#waitingOperations.delete(operationId); }
  }
  async #pollReceipt(operationId: string, force = false): Promise<AntigravityOutcome> {
    const cached = this.#receipts.get(operationId);
    if (!force && cached && Date.now() - (this.#receiptPolledAt.get(operationId) ?? 0) < receiptPollIntervalMs) return cached;
    this.#receiptPolledAt.set(operationId, Date.now());
    const outcome = await this.driver.input.port.outcome({ handleId: this.attachment.handleId, operationId }, this.#lifetime.signal)
      .catch(error => { throw antigravityReadError(error, this.#lifetime.signal); });
    return this.#observeReceipt(operationId, outcome);
  }
  #waitForReceipt(milliseconds: number): Promise<void> {
    this.#lifetime.signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const finish = () => { clearTimeout(timer); this.#receiptWaiters.delete(finish); this.#lifetime.signal.removeEventListener("abort", abort); resolve(); };
      const abort = () => { finish(); reject(this.#lifetime.signal.reason); };
      const timer = setTimeout(finish, Math.max(0, milliseconds));
      this.#receiptWaiters.add(finish); this.#lifetime.signal.addEventListener("abort", abort, { once: true });
    });
  }
  async #ackReceipt(operationId: string, consumedTerminal = false, retry = false): Promise<void> {
    const outcome = this.#receipts.get(operationId);
    if (!outcome || outcome.status === "pending") return;
    if (outcome.status === "failed" && outcome.failure.delivery === "sent_outcome_unknown" && !consumedTerminal) return;
    this.#ackReady.add(operationId);
    if (retry && Date.now() - (this.#ackAttemptedAt.get(operationId) ?? 0) < 1000) return;
    this.#ackAttemptedAt.set(operationId, Date.now());
    try { await this.driver.input.port.acknowledgeOperation({ handleId: this.attachment.handleId, operationId }, this.#lifetime.signal); }
    catch { return; }
    this.releaseOperationTracking(operationId);
  }
  releaseOperationTracking(operationId: string): void {
    if (this.#pendingSubmit === operationId) this.#pendingSubmit = undefined;
    this.#acknowledgedOperations.add(operationId);
    this.#steersAwaitingHistoryRead.delete(operationId);
    this.#activePromptIds.delete(operationId);
    this.#receipts.delete(operationId);
    this.#receiptPolledAt.delete(operationId);
    this.#ackReady.delete(operationId); this.#controlOperations.delete(operationId);
    this.#ackAttemptedAt.delete(operationId);
  }
  async #settleControls(): Promise<void> {
    for (const [operationId, kind] of this.#controlOperations) {
      if (this.#inFlightRequests.has(operationId) || this.#waitingOperations.has(operationId)) continue;
      const outcome = this.#receipts.get(operationId);
      if (outcome?.status === "completed" && (kind === "set_config" || kind === "set_mode")) {
        try { await this.#applyConfigResult(operationId, outcome); }
        catch { continue; } // Retain accepted control proof until its current configuration can be read.
      }
      if (outcome && outcome.status !== "pending") await this.#ackReceipt(operationId, false, true);
    }
  }
  async #afterSubmissionDispatch<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) {
      // An exact native rejection remains definitive. Every other failure after
      // dispatch leaves delivery uncertain, including a read classified as
      // safely retryable when used before any submission.
      if (error instanceof BackendError && error.category === "rejected" && !error.crossedSubmissionBoundary) throw error;
      throw unknown();
    }
  }
  async #configure(): Promise<void> {
    this.driver.assertPermissionLaunch(this.binding.applicationThreadId, this.attachment.skipToolPermissions);
    for (const [id, kind] of this.#controlOperations) if (kind === "set_config" || kind === "set_mode") {
      const value = this.#receipts.get(id);
      if (value?.status === "pending" || value?.status === "failed" && value.failure.delivery === "sent_outcome_unknown")
        await this.#pollReceipt(id).catch(() => { throw unconfirmedSetting(); });
    }
    await this.#settleControls();
    if ([...this.#controlOperations].some(([id, kind]) => (kind === "set_config" || kind === "set_mode") &&
      (this.#receipts.get(id)?.status === "pending" || this.#receipts.get(id)?.status === "failed" ||
        this.#requestedSetters.has(id) && !this.#appliedSetters.has(id))))
      throw unconfirmedSetting();
    const settings = this.driver.input.settings.get(this.attached.scope, this.binding.applicationThreadId);
    const currentModel = antigravityConfigValue(this.#setup, "model");
    const targetModel = settings.modelId ?? currentModel;
    this.#assertSelection(targetModel, settings.thinkingLevel ??
      (currentModel === targetModel ? antigravityConfigValue(this.#setup, "thought_level") : undefined), antigravitySettingRejection);
    const selections = [["model", settings.modelId, "model"], ["thought_level", settings.thinkingLevel, "thinking level"],
      ["mode", settings.modeId, "mode"]] as const;
    for (const [category, requested, label] of selections) {
      if (!requested) continue;
      const option = this.#selector(category, requested, antigravitySettingRejection);
      if (option.currentValue === requested) continue;
      const configId = option.id;
      // An external native setting change can require applying the same desired
      // revision again. It is a new setter invocation, not a replay of an old
      // acknowledged result from before that external change.
      const operationId = `config:${randomUUID()}`;
      try {
        await this.#request(operationId, { type: "set_config", origin: "session_configuration", configId, value: requested });
        const result = await this.#wait(operationId);
        await this.#applyConfigResult(operationId, result);
      } catch (error) {
        const setting = `${label} "${requested}"`;
        if (error instanceof BackendError && error.category === "rejected" && !error.retryable) {
          throw antigravitySettingRejection(`Antigravity rejected ${setting}. Choose another setting.`);
        }
        throw unconfirmedSetting(setting);
      }
      await this.#ackReceipt(operationId);
      if (antigravityConfigValue(this.#setup, category) !== requested) {
        throw unconfirmedSetting(`${label} "${requested}"`, false);
      }
    }
    // A later setter can also change an earlier selection. Check the complete
    // result before dispatch so a native reset cannot silently change effort.
    for (const [category, requested, label] of selections) {
      if (requested && this.#selector(category, requested, antigravitySettingRejection).currentValue !== requested) {
        throw unconfirmedSetting(`${label} "${requested}"`, false);
      }
    }
    const model = antigravityConfigValue(this.#setup, "model"), effort = antigravityConfigValue(this.#setup, "thought_level");
    this.#assertSelection(model, effort, antigravitySettingRejection);
  }
  #selector(category: "model" | "thought_level" | "mode", requested: string, reject = unsupported) {
    const option = antigravityConfigOption(this.#setup, category);
    if (!option?.id || option.type !== "select") throw reject(antigravitySettingDiagnostic(category, requested, "selector"));
    if (!antigravitySelectOptions(option).some(value => value.value === requested))
      throw reject(antigravitySettingDiagnostic(category, requested, "value"));
    return option;
  }
  #assertSelection(model: string | undefined, effort: string | undefined, reject = unsupported): void {
    if (!model) throw reject("Antigravity has no current model. Choose an available model.");
    if (!(effort ? this.driver.input.modelPolicy.isSelectionAllowed({ modelId: model, reasoningEffort: effort }) :
      this.driver.input.modelPolicy.isModelWithoutReasoningEffortAllowed({ modelId: model })))
      throw reject("Choose an Antigravity model and reasoning effort allowed by this backend.");
  }
  async #applyConfigResult(operationId: string, outcome: AntigravityOutcome): Promise<void> {
    if (outcome.status !== "completed" || this.#appliedSetters.has(operationId) || !this.#requestedSetters.has(operationId)) return;
    const existing = this.#configurationApplications.get(operationId);
    if (existing) return existing;
    // Response delivery and notification delivery can race across SSH. Refresh
    // the exact retained owner after success; its sequence fences older events
    // without confusing a delayed earlier notification with a newer setting.
    const work = (async () => {
      const retained = await this.driver.input.port.attachExisting(this.identity, this.#lifetime.signal).catch(() => { throw unknown(); });
      if (!retained || retained.handleId !== this.attachment.handleId || retained.generation !== this.attachment.generation) throw unknown();
      this.#applyRetainedSetup(retained);
      this.#appliedSetters.add(operationId);
    })();
    this.#configurationApplications.set(operationId, work);
    try { await work; } finally { this.#configurationApplications.delete(operationId); }
  }
  #applyRetainedSetup(retained: AntigravityAttachment): void {
    if (retained.throughSequence < this.#configurationSequence) return;
    this.#configurationSequence = retained.throughSequence;
    this.#loading = retained.loading === true;
    this.#applySetup(retained.setup);
  }
  #applyConfigOptions(configOptions: SessionConfigOption[]): void {
    this.#applySetup({ ...this.#setup, session: { ...this.#setup.session, configOptions } });
  }
  #applySetup(setup: AntigravitySetup): void {
    const before = this.#capabilities();
    this.#setup = setup;
    if (!this.#loading) this.driver.input.modeCatalog.observe(this.#setup);
    const capabilities = this.#capabilities();
    if (JSON.stringify(before) !== JSON.stringify(capabilities)) this.#emit({ type: "capabilities_changed", capabilities });
  }
  async submit(input: SubmitTurnInput) {
    this.#assert();
    if (this.#pendingSubmit || this.#projection.snapshot.runState !== "idle") throw unsupported("Wait for the current Antigravity turn to settle.");
    await this.#configure();
    const prompt = await buildAntigravityPrompt(this.scope, input, this.driver.input.agentTools?.instructions(
      this.driver.toolSource(this.binding.applicationThreadId, this.attached.workspace.summary.id), this.attachment.toolPeerStamp));
    this.driver.assertPermissionLaunch(this.binding.applicationThreadId, this.attachment.skipToolPermissions);
    this.#pendingSubmit = input.applicationOperationId; this.#streaming = true;
    let outcome: AntigravityOutcome;
    try { outcome = await this.#request(input.applicationOperationId, { type: "prompt", prompt }); }
    catch (error) { if (error instanceof BackendError && !error.crossedSubmissionBoundary) this.#pendingSubmit = undefined; throw error; }
    if (outcome.status === "failed") { this.#pendingSubmit = undefined; await this.#ackReceipt(input.applicationOperationId).catch(() => undefined); throw outcomeError(outcome); }
    return this.#afterSubmissionDispatch(async () => {
      const deadline = Date.now() + 30_000;
      let firstRead = true;
      while (Date.now() < deadline) {
        await this.#serialize(() => this.#refresh(true, firstRead)); firstRead = false;
        const turn = Object.values(this.#projection.snapshot.turnsById).find(value => value.completionCorrelations?.includes(input.applicationOperationId));
        if (turn) return { accepted: true as const, reconciliationToken: input.reconciliationToken,
          completionCorrelation: input.applicationOperationId, backendTurnId: turn.backendTurnId };
        const receipt = this.#receipts.get(input.applicationOperationId);
        if (receipt?.status === "failed") { this.#pendingSubmit = undefined; await this.#ackReceipt(input.applicationOperationId); throw outcomeError(receipt); }
        await delay(50, undefined, { signal: this.#lifetime.signal });
      }
      throw unknown();
    });
  }
  async steer(input: SteerTurnInput): Promise<SteerTurnResult> {
    this.#assert();
    if (input.target.kind !== "conversation") throw unsupported("Antigravity steer targets the conversation.");
    this.#assertSelection(antigravityConfigValue(this.#setup, "model"), antigravityConfigValue(this.#setup, "thought_level"));
    const prompt = await buildAntigravityPrompt(this.scope, { ...input, source: { kind: "user" } },
      this.driver.input.agentTools?.instructions(this.driver.toolSource(this.binding.applicationThreadId, this.attached.workspace.summary.id), this.attachment.toolPeerStamp), "steer");
    this.driver.assertPermissionLaunch(this.binding.applicationThreadId, this.attachment.skipToolPermissions);
    const outcome = await this.#request(input.applicationOperationId, { type: "steer", prompt });
    if (outcome.status === "failed" && outcome.failure.delivery !== "sent_outcome_unknown") { await this.#ackReceipt(input.applicationOperationId).catch(() => undefined); throw outcomeError(outcome); }
    this.#streaming = true;
    // Host admission proves the exact request is owned. Native input may
    // materialize much later, while Antigravity is still working on the turn.
    await this.#serialize(() => this.#refresh(true, true)).catch(() => undefined);
    const evidence = { reconciliationToken: input.reconciliationToken, completionCorrelation: input.applicationOperationId };
    const turn = Object.values(this.#projection.snapshot.turnsById).find(value => value.completionCorrelations?.includes(input.applicationOperationId));
    if (turn) return { status: "accepted", ...evidence, backendTurnId: turn.backendTurnId };
    const receipt = this.#receipts.get(input.applicationOperationId) ?? outcome;
    if (receipt.status === "failed" && receipt.failure.delivery !== "sent_outcome_unknown") { await this.#ackReceipt(input.applicationOperationId); throw outcomeError(receipt); }
    if (this.#closed || this.#control.signal.aborted || this.#ownerUnavailable) throw unknown();
    if (receipt.status === "pending" && receipt.strandedAfterPermissionRejection) throw unknown();
    if (this.#nativeProjection.stagedSteers.has(input.applicationOperationId)) return { status: "pending_materialization", ...evidence };
    // A terminal callback can still await a native commit or cancellation
    // drain. Its receipt transition triggers exact reconciliation.
    return { status: "dispatched", ...evidence };
  }
  async interrupt(input: InterruptConversationInput): Promise<void> {
    input.signal?.throwIfAborted();
    if (input.deadlineAt <= Date.now()) throw unknown();
    await this.#request(input.applicationOperationId, { type: "cancel" }); await this.#wait(input.applicationOperationId, input.deadlineAt);
    await this.#serialize(() => this.#refresh(true, true)).catch(() => undefined);
    await this.#ackReceipt(input.applicationOperationId);
  }
  async reconcileInterrupt(input: InterruptConversationInput) { return this.#reconcileReceipt(input.applicationOperationId, "cancel"); }
  async perform(input: RegisteredBackendActionInput) {
    this.#assert();
    if (input.action !== "set_model" && input.action !== "set_thinking_level") throw unsupported("This action is unavailable for Antigravity.");
    if (this.#projection.snapshot.runState !== "idle") throw unsupported("Wait for Antigravity to settle before changing settings.");
    if (input.action === "set_model" && input.provider !== this.driver.connection.id) throw unsupported("The model belongs to a different connection.");
    const value = input.action === "set_model" ? input.modelId : input.level;
    const configId = this.#selector(input.action === "set_model" ? "model" : "thought_level", value).id;
    this.#assertSelection(input.action === "set_model" ? value : antigravityConfigValue(this.#setup, "model"),
      input.action === "set_thinking_level" ? value : antigravityConfigValue(this.#setup, "thought_level"));
    await this.#request(input.applicationOperationId, { type: "set_config", origin: "thread_action", configId, value });
    const outcome = await this.#wait(input.applicationOperationId);
    try { await this.#applyConfigResult(input.applicationOperationId, outcome); }
    catch { return { accepted: true as const }; }
    await this.#ackReceipt(input.applicationOperationId);
    return { accepted: true as const };
  }
  async reconcileAction(input: RegisteredBackendActionInput) { return this.#reconcileReceipt(input.applicationOperationId, "set_config"); }
  async respond(input: InteractionResponseInput): Promise<void> {
    const request = this.#permissions.get(input.interactionId)?.request;
    if (!request) throw unsupported("The Antigravity interaction is no longer pending.");
    const selected = input.kind === "decision" ? input.selectedActionId : input.kind === "choice" && input.selectedOptionIds.length === 1 ? input.selectedOptionIds[0] : undefined;
    const option = request.options.find(option => option.optionId === selected);
    if (input.kind !== "cancel" && !option) throw unsupported("The selected interaction response is invalid.");
    if (option?.kind === "allow_once" || option?.kind === "allow_always")
      this.driver.assertPermissionLaunch(this.binding.applicationThreadId, this.attachment.skipToolPermissions);
    await this.#request(input.applicationOperationId, { type: "permission", requestId: input.interactionId,
      response: { outcome: input.kind === "cancel" ? { outcome: "cancelled" } : { outcome: "selected", optionId: selected! } } });
    await this.#wait(input.applicationOperationId);
    if (this.#permissions.has(input.interactionId)) this.#resolvedPermissions.add(input.interactionId);
    this.#resolvePermission(input.interactionId);
    await this.#ackReceipt(input.applicationOperationId);
  }
  async reconcileInteractionResponse(input: InteractionResponseInput) { return this.#reconcileReceipt(input.applicationOperationId, "permission"); }
  async #reconcileReceipt(operationId: string, kind: AntigravityCommand["type"]) {
    this.#controlOperations.set(operationId, kind);
    try { const cached = this.#receipts.get(operationId);
      const value = cached?.status === "completed" || cached?.status === "failed" && cached.failure.delivery !== "sent_outcome_unknown"
        ? cached : await this.#pollReceipt(operationId, true);
      this.#receipts.set(operationId, value);
      if (value.status === "completed" && (kind === "set_config" || kind === "set_mode")) {
        try { await this.#applyConfigResult(operationId, value); }
        catch { return { outcome: "accepted" as const }; }
      }
      await this.#ackReceipt(operationId);
      return { outcome: value.status === "completed" ? "accepted" as const : value.status === "failed" && value.failure.delivery !== "sent_outcome_unknown" ? "not_applied" as const : "unknown" as const }; }
    catch { return { outcome: "unknown" as const }; }
  }
  subscribe(listener: (event: BackendConversationEvent) => void) { this.#rawListeners.add(listener); return () => { this.#rawListeners.delete(listener); }; }
  async #acknowledgeAbandoned(signal?: AbortSignal, force = false): Promise<void> {
    const now = Date.now();
    const candidates = [...this.#receipts].filter(([id, outcome]) => !this.#inFlightRequests.has(id) &&
      (force || now - (this.#receiptPolledAt.get(id) ?? 0) >= receiptPollIntervalMs || outcome.status === "completed" ||
        outcome.status === "failed" && outcome.failure.delivery !== "sent_outcome_unknown")).map(([id]) => id);
    const { acknowledged, pending } = await this.driver.acknowledgeAbandonedOperations(this.binding.applicationThreadId,
      this.attachment.handleId, candidates, signal);
    for (const id of pending) { this.#receiptPolledAt.set(id, now); this.#receipts.set(id, { status: "pending" }); }
    for (const id of acknowledged) this.releaseOperationTracking(id);
  }
  retryCloseAfterStop(): Promise<void> { return this.close(); }
  close(): Promise<void> {
    return this.#closing ??= this.#close().catch(error => { this.#closing = undefined; throw error; });
  }
  async #close(): Promise<void> {
    if (!this.#drained) {
      this.#closed = true; this.#syncQuota(); this.#lifetime.abort(); this.#control.abort(); await this.#loop;
      // Leave unconfirmed results with their owner. Retrying release must not
      // read history, acknowledge outcomes or acquire a new provider.
      if (!this.driver.input.port.serviceReplaced) {
        await this.#acknowledgeAbandoned(AbortSignal.timeout(5000), true).catch(() => undefined);
        await settleObservedAntigravityArchive(this.driver, this.attached, this.attachment);
      }
      this.#drained = true;
    }
    await this.driver.input.port.release({ handleId: this.attachment.handleId }).catch(error => { throw antigravityReleaseError(error); });
    this.#accounting.close(); this.#listeners.clear(); this.#rawListeners.clear(); this.driver.handles.delete(this);
  }
}

function permissionInteraction({ requestId: id, request, openedAt }: AntigravityAttachment["pendingPermissions"][number]): DriverInteraction {
  const base = { backendInteractionId: id, sourceLabel: boundDisplayText("Antigravity"), title: boundDisplayText(request.toolCall.title || "Permission required"),
    openedAt, secret: false, destructive: true, cancellable: true };
  if (request.toolCall.toolCallId.startsWith("interaction_")) return { ...base, kind: "choice", destructive: false, multiple: false,
    options: request.options.map(option => ({ backendOptionId: option.optionId, label: boundDisplayText(option.name) })) };
  return { ...base, kind: "decision", message: boundText(request.toolCall.title || "Antigravity requests permission to continue."),
    actions: request.options.map((option, index) => ({ backendActionId: option.optionId, label: boundDisplayText(option.name),
      role: option.kind.startsWith("reject") ? "reject" : index === 0 ? "primary" : "alternative" })) };
}
// A setter can have an unknown outcome while the prompt is provably unsent.
// Its receipt stays tracked and must settle before another setter or prompt.
function unconfirmedSetting(setting = "the requested settings", retryable = true): BackendError {
  return new BackendError({ category: "unavailable", retryable, crossedSubmissionBoundary: false, delivery: "not_sent",
    safeMessage: `Antigravity could not confirm ${setting}. The prompt was not sent.` });
}
function unknown(): BackendError { return new BackendError({ category: "submission_unknown", retryable: false, crossedSubmissionBoundary: true,
  safeMessage: "The Antigravity operation outcome is not yet known. It has not been resent." }); }
function outcomeError(outcome: Extract<AntigravityOutcome, { status: "failed" }>): BackendError {
  return antigravityFailureError(outcome.failure);
}
