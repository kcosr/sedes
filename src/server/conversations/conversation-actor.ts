import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { LiveSpeechTracker, type CaptureEarlyReply, type EarlyReplySource } from "./early-reply-observation.js";
import { ConversationNativeEffectFence } from "./conversation-native-effect-fence.js";
import type { ClassifiedAssistantResult } from "../../shared/protocol/completion-result.js";
import type { NonblockingQuestionsPayload } from "../../shared/protocol/questions.js";
import { hasOutstandingBackgroundActivity } from "../../shared/protocol/background-activity.js";
import type {
  BackendConversationEvent,
  BackendProviderStartedReply,
  BackendCapabilityDocument,
  BackendEffectiveSettings,
  BackendTurn,
} from "../../shared/protocol/backend.js";
import {
  conversationTurnSourceRevision,
  MAXIMUM_NORMALIZED_TIMELINE_ITEMS,
  type ConversationItem,
  type ConversationTurn,
  type ThreadRunState,
} from "../../shared/protocol/conversation.js";
import type {
  BackendActionResult,
  BackendMutationReconciliation,
  BackendCheckpointRef,
  BranchCheckpointSelection,
  ConversationHandle,
  RecoverModelFailureInput,
  InterruptConversationInput,
  EstablishedBackendProjection,
  InteractionResponseInput,
  LocateTurnResult,
  RegisteredBackendActionInput,
  SteerTurnInput,
  SteerTurnResult,
  SubmitTurnInput,
  SubmitTurnResult,
  Unsubscribe,
} from "../backends/contracts.js";
import { BackendError } from "../backends/contracts.js";
import type { UsageSnapshot } from "../../shared/protocol/conversation.js";
import type { HistoryPage } from "../../shared/protocol/conversation.js";
import type { ExecutionEnvironmentLease } from "../execution/contracts.js";
import type { ComposerAttachmentDescriptor } from "../../shared/protocol/composer-attachments.js";
import type { ComposerAttachmentDeliveryService } from "../composer-attachments/composer-attachment-delivery-service.js";
import {
  branchingAllowsSelectedCompletedTurnForSourceState,
  ConversationProjector,
  projectedThreadForkSourceCapability,
  projectedTurnForkCapability,
  type ProjectedConversationTimeline,
  type ProjectionApplication,
  type ProjectedThreadEvent,
  type ActorThreadEvent,
} from "./conversation-projector.js";
import { SerializedMailbox } from "./serialized-mailbox.js";
import { checkSteerDispatch } from "./steer-target.js";
import {
  ProjectionEventCoalescer,
  type ProjectionCoalescerOutput,
  type ProjectionEventClock,
  type ProjectionEventScheduler,
} from "./projection-event-coalescer.js";
import {
  backendDeliveryInput,
  type ApplicationSteerTurnInput,
  type ApplicationSubmitTurnInput,
} from "./delivery-input-projection.js";
import type { PrepareDeliveryInputSnapshot } from "../db/repositories/delivery-input-snapshot-repository.js";
import { selectedSummarySource, type SummarySourceTurn } from "./turn-summary-source.js";
import { projectProviderStartedReply, recordProviderReplyDiagnostic, sameProviderReplySource, type ProviderReplyContext, type ProviderStartedReplyObservation } from "./provider-started-reply.js";
import { deliveryDiagnosticsEnabled } from "../diagnostics/delivery-diagnostic-output.js";
import { reportBackgroundError } from "../report-background-error.js";
import { DomainError } from "../domain/errors.js";
import { projectedCompletion } from "./completion-result-projection.js";
import type { BoundedText } from "../../shared/protocol/payload.js";
import { boundText, MAX_LIVE_PROGRESS_BYTES } from "./payload-policy.js";
import type { ApplicationPublicationAnchor } from "../../shared/protocol/application-publications.js";

export const DEFAULT_PROJECTION_UPDATE_INTERVAL_MILLISECONDS = 50;
export const DEFAULT_MAXIMUM_PENDING_PROJECTION_ITEMS = 512;
export const DEFAULT_MAXIMUM_PENDING_PROJECTION_BYTES = 16 * 1_024 * 1_024;
export const MAXIMUM_TARGETED_TURN_LOOKUP_CANDIDATES = 12_800;
const RECONNECT_RETRY_DELAYS_MS = [1000, 2000, 5000, 10_000, 20_000, 40_000];
const RECONNECT_RECOVERY_DEADLINE_MS = 120_000;
const MAXIMUM_REMEMBERED_COMPLETION_PROVENANCES = 512;

function interruptsCompletionObservation(reason: string): boolean {
  // These backend causes rebuild a projection while provider observation
  // remains continuous. Transport gaps and unknown projector causes do not.
  return reason !== "page_overlay_capacity_changed" && reason !== "buffer_overflow" && reason !== "persistence_pending" &&
    reason !== "history_changed" && reason !== "ambiguous_correlation" && reason !== "contradictory_state";
}

function supportsTurnThroughput(
  capabilities: BackendCapabilityDocument | undefined,
  turns: readonly BackendTurn[],
): boolean {
  return capabilities?.turnThroughput === "supported" ||
    turns.every((turn) => turn.throughput === undefined);
}

function assertTurnThroughputSupported(
  capabilities: BackendCapabilityDocument | undefined,
  turns: readonly BackendTurn[],
): void {
  if (supportsTurnThroughput(capabilities, turns)) return;
  throw new BackendError({
    category: "invalid_state",
    retryable: false,
    crossedSubmissionBoundary: false,
    backendCode: "backend_turn_throughput_unsupported",
    safeMessage: "The backend returned unsupported turn throughput measurements.",
  });
}

/** A terminal backend turn's own times, as completion observers receive them. */
function turnTimes(
  turn: Pick<BackendTurn, "startedAt" | "completedAt">,
): { readonly startedAt?: string; readonly completedAt?: string } {
  return {
    ...(turn.startedAt ? { startedAt: turn.startedAt } : {}),
    ...(turn.completedAt ? { completedAt: turn.completedAt } : {}),
  };
}

type AncillaryBackendEvent = Extract<
  BackendConversationEvent,
  {
    readonly type:
      | "interaction_opened"
      | "interaction_resolved"
      | "capabilities_changed"
      | "usage_changed"
      | "notice";
  }
>;

type CaptureProviderReplyContext = () => (ProviderReplyContext & { readonly isCurrent?: () => boolean }) | undefined;

interface CapturedProviderReply {
  readonly proof: BackendProviderStartedReply;
  readonly context: NonNullable<ReturnType<CaptureProviderReplyContext>>;
  readonly observedAt: number;
  readonly deadline: number;
  readonly gapRevision: number;
}

export type ConversationActorEvent =
  | { readonly type: "provider_started_reply"; readonly observation: ProviderStartedReplyObservation }
  | {
      readonly type: "live_progress";
      readonly progressParkRevision?: number;
      readonly applicationTurnId: string;
      readonly applicationItemId: string;
      readonly phase: "provisional" | "partial";
      readonly backendCorrelations: readonly string[];
      readonly text: BoundedText;
    }
  | {
      readonly type: "nonblocking_questions";
      readonly turnId: string;
      readonly sourceItemId: string;
      readonly payload: NonblockingQuestionsPayload;
    }
  | {
      readonly type: "projection_replaced";
      readonly state: ConversationActorSnapshotState;
    }
  | {
      readonly type: "projection_events";
      readonly generation: string;
      readonly events: readonly ActorThreadEvent[];
    }
  | {
      readonly type: "backend_event";
      readonly generation: string;
      readonly event: AncillaryBackendEvent;
    }
  | {
      /**
       * Durable application observers use the backend turn identity to match
       * an accepted submission. This is not a browser projection event.
       */
      readonly type: "authoritative_completion";
      readonly backendCorrelation: string;
      readonly backendCorrelations: readonly string[];
      readonly backendTurnId: string;
      readonly applicationTurnId: string;
      readonly completionIdentity: string;
      readonly provenance: "live" | "recovered";
      readonly outcome: "completed" | "interrupted" | "failed";
      readonly result: BoundedText;
      readonly classifiedResult: ClassifiedAssistantResult | null;
      /** The backend turn's own start and end, when it reports them. */
      readonly startedAt?: string;
      readonly completedAt?: string;
    }
  | {
      /** A backend user turn now durably carries an application submission. */
      readonly type: "authoritative_submission";
      readonly backendCorrelation: string;
      readonly backendTurnId: string;
    };

export type ConversationActorListener = (event: ConversationActorEvent) => void;

export type TurnSummaryProjection = Pick<ProjectedConversationTimeline, "turnsById" | "itemsById">;

/** A newer authoritative capture can replace this one before publication. */
export class SupersededSummarySourceError extends DomainError {
  constructor(message: string) {
    super("runtime_unavailable", message, true);
  }
}

/** The digest depends only on the ordered user/assistant messages. Revisions
 * identify those immutable replacements within a single actor generation. */
function sameSummaryMessages(left: TurnSummaryProjection, right: TurnSummaryProjection, id: string): boolean {
  const before = left.turnsById[id];
  const after = right.turnsById[id];
  if (!before || !after || before.status !== after.status) return false;
  if (before === after && left.itemsById === right.itemsById) return true;
  const messages = (turn: typeof before, source: TurnSummaryProjection) => turn.orderedItemIds.filter(itemId => {
    const item = source.itemsById[itemId];
    return item?.kind === "user_message" || item?.kind === "assistant_message";
  });
  const captured = messages(before, left);
  const current = messages(after, right);
  return captured.length === current.length && captured.every((itemId, index) =>
    current[index] === itemId && left.itemsById[itemId]!.revision === right.itemsById[itemId]!.revision);
}

export interface ConversationActorSnapshotState {
  readonly timeline: ProjectedConversationTimeline;
  readonly backendCapabilities: BackendCapabilityDocument;
  readonly usage: UsageSnapshot;
  readonly history?: {
    readonly operational: boolean;
    /** Backend-opaque and server-internal; never send this value to a client. */
    readonly previousCursor?: string;
  };
}

export interface ConversationActorInputState {
  readonly state: ConversationActorSnapshotState;
  readonly authoritative: boolean;
  /**
   * A retained snapshot is being replaced in place. Authority is pending, not
   * lost: `state` still carries the retained facts until the replacement lands.
   */
  readonly reestablishing: boolean;
  /** Main-turn settlement of `state`; false unless authoritative or reestablishing. */
  readonly settled: boolean;
  /** Server-internal identities used only to detect changes to pending input. */
  readonly blockingInteractionIds: readonly string[];
}

export interface ConversationActorHistoryCapture {
  readonly generation: string;
  readonly page: HistoryPage;
}

export type ConversationActorLocateTurnResult =
  | {
      readonly status: "found";
      readonly page: HistoryPage;
    }
  | { readonly status: "not_found" }
  | { readonly status: "search_limit_reached" };

type ResolvedBranchCheckpointCommon = {
  readonly reference: BackendCheckpointRef;
  readonly effectiveSettings: BackendEffectiveSettings;
  readonly branching: AvailableBackendBranchingCapability;
};

export type ResolvedBranchCheckpoint = ResolvedBranchCheckpointCommon &
  (
    | {
        readonly boundaryKind: "completed_turn_inclusive";
        readonly sourceTurnId: string;
        readonly sourceTurnCompletedAt: string | null;
        readonly backendTurnId: string;
      }
    | {
        readonly boundaryKind: "provider_snapshot_at_acceptance";
        readonly sourceTurnId: null;
        readonly sourceTurnCompletedAt: null;
        readonly backendTurnId: null;
      }
  );

export type AvailableBackendBranchingCapability = Extract<
  BackendCapabilityDocument["branching"],
  { readonly availability: "available" }
>;

export type ActorBranchCheckpointSelection =
  | { readonly kind: "latest_completed" }
  | { readonly kind: "latest_provider_snapshot" }
  | {
      readonly kind: "selected_completed_turn";
      readonly turnId: string;
      readonly expectedTurnRevision: number;
    };

/**
 * The sole in-process owner of one attached backend conversation.
 *
 * Driver callbacks enter the same mailbox as user mutations, so an event can
 * never race a submit, steer, interrupt, response, or registered action.
 */
export class ConversationActor {
  /** Stable across projection refreshes, including the first snapshot after Submit. */
  readonly ownerGeneration = randomUUID();
  readonly #earlyReply?: LiveSpeechTracker;
  readonly #captureProviderReplyContext?: CaptureProviderReplyContext;
  #providerReplyGapRevision = 0;
  #providerReplyAuthorityRevision = 0;
  #providerReplyHasEarlierHistory = false;
  #recoveredProviderReplyTurns?: ReadonlySet<string>;
  readonly #observedProviderReplies = new Set<string>();
  readonly #providerReplyObservations = new WeakMap<ProviderStartedReplyObservation, {
    readonly context: CapturedProviderReply["context"];
    readonly orderedTurnIds: readonly string[];
  }>();
  readonly #readProgressParkRevision?: () => number | undefined;
  // Freeze the park revision on first live sight of an assistant item, before
  // it has necessarily been classified as commentary or gained a voice audience.
  readonly #progressOpenings = new Map<string, {turnId: string; revision?: number}>();
  #earlyReplyGapRevision = 0;
  #earlyReplyBaselineRevision = 0;
  readonly #handle: ConversationHandle;
  readonly hasArchiveOwnerProbe: boolean;
  readonly #environmentLease: ExecutionEnvironmentLease | undefined;
  readonly #attachmentDelivery: ComposerAttachmentDeliveryService;
  readonly #drainAuthoritativeObservers?: () => Promise<void>;
  readonly #onInputStateChanged?: () => void;
  readonly #onTerminalTurn?: (applicationTurnId: string, outcome: Exclude<BackendTurn["status"], "in_progress">) => void;
  readonly #persistDeliveryInputSnapshot?: (
    input: PrepareDeliveryInputSnapshot,
  ) => void;
  readonly #removeDeliveryInputSnapshot?: (operationId: string) => void;
  readonly #projector: ConversationProjector;
  readonly #resolveBranchCheckpoint?: (
    selection: BranchCheckpointSelection,
  ) => Promise<BackendCheckpointRef>;
  readonly #mailbox = new SerializedMailbox();
  readonly #listeners = new Set<ConversationActorListener>();
  // Preserve live acceptance replays and explicit recovery evidence across
  // projection retries without retaining unbounded turn history.
  readonly #completionProvenances = new Map<string, "live" | "recovered">();
  readonly #publishedUnsubmittedCompletions = new Set<string>();
  readonly #pendingInteractions = new Map<string, Extract<AncillaryBackendEvent, { type: "interaction_opened" }>>();
  readonly #closeListeners = new Set<() => void>();
  readonly #coalescer: ProjectionEventCoalescer;
  #unsubscribeProjection?: Unsubscribe;
  #unsubscribeHandleEvents?: Unsubscribe;
  #started = false;
  #closing = false;
  #explicitStopPending = false;
  #closed = false;
  #closePromise?: Promise<void>;
  #idleCloseAttempt?: Promise<boolean>;
  #establishmentAbort?: AbortController;
  readonly #historyAborts = new Set<AbortController>();
  #establishing = false;
  #replacingProjection = false;
  #handleCloseProven = false;
  #leaseReleaseProven = false;
  #cleanupRetry: Promise<void> | undefined;
  #executionCloseBegun = false;
  #executionCloseFinished = false;
  #establishmentEpoch = 0;
  #completionObservationGapRevision = 0;
  #completionBaselineGapRevision = 0;
  #completionGapRecoveryQueued = false;
  #projectionRecoveryFailureSequence = 0;
  #projectionRecoveryRequired = false;
  #lastProjectionReconnect?: AbortSignal;
  #cancelReconnectRecovery?: () => void;
  #handleReplacementRequired = false;
  #awaitingAuthoritativeIdle?: { readonly recipientSubmitId?: string; readonly submitId?: string; readonly uncertainSubmitId?: string };
  #synchronousCoalescerOutputs?: ProjectionCoalescerOutput[];
  #snapshotState?: ConversationActorSnapshotState;
  #snapshotTimelineDirty = false;
  #inventoryTurnId: string | undefined;

  readonly #nativeEffects: ConversationNativeEffectFence;
  readonly #providerIdleObservers = new Set<() => void>();
  #providerWasIdle = false;

  constructor(input: {
    readonly nativeEffects?: ConversationNativeEffectFence;
    readonly handle: ConversationHandle;
    readonly hasArchiveOwnerProbe?: boolean;
    /** Installed before establishment so durable observers cannot miss startup events. */
    readonly initialObserver?: ConversationActorListener;
    readonly captureEarlyReply?: CaptureEarlyReply;
    readonly captureProviderReplyContext?: CaptureProviderReplyContext;
    readonly readProgressParkRevision?: () => number | undefined;
    readonly onEarlyProgressSkipped?: (source: EarlyReplySource) => void;
    readonly onInputStateChanged?: () => void;
    readonly onTerminalTurn?: (applicationTurnId: string, outcome: Exclude<BackendTurn["status"], "in_progress">) => void;
    /** Absent only for a passive history projection with no execution authority. */
    readonly environmentLease?: ExecutionEnvironmentLease;
    readonly attachmentDelivery: ComposerAttachmentDeliveryService;
    readonly drainAuthoritativeObservers?: () => Promise<void>;
    readonly persistDeliveryInputSnapshot?: (
      input: PrepareDeliveryInputSnapshot,
    ) => void;
    readonly removeDeliveryInputSnapshot?: (operationId: string) => void;
    readonly projector: ConversationProjector;
    readonly resolveBranchCheckpoint?: (
      selection: BranchCheckpointSelection,
    ) => Promise<BackendCheckpointRef>;
    readonly projectionClock?: ProjectionEventClock;
    readonly projectionScheduler?: ProjectionEventScheduler;
    readonly projectionUpdateIntervalMilliseconds?: number;
    readonly maximumPendingProjectionItems?: number;
    readonly maximumPendingProjectionBytes?: number;
  }) {
    this.#handle = input.handle;
    this.#captureProviderReplyContext = input.captureProviderReplyContext;
    this.hasArchiveOwnerProbe = input.hasArchiveOwnerProbe === true;
    this.#readProgressParkRevision = input.readProgressParkRevision;
    this.#nativeEffects = input.nativeEffects ?? new ConversationNativeEffectFence();
    if (input.initialObserver) this.#listeners.add(input.initialObserver);
    this.#environmentLease = input.environmentLease;
    if (input.captureEarlyReply && input.environmentLease) this.#earlyReply = new LiveSpeechTracker(input.captureEarlyReply, input.onEarlyProgressSkipped);
    this.#attachmentDelivery = input.attachmentDelivery;
    this.#drainAuthoritativeObservers = input.drainAuthoritativeObservers;
    this.#onInputStateChanged = input.onInputStateChanged;
    this.#onTerminalTurn = input.onTerminalTurn;
    this.#persistDeliveryInputSnapshot = input.persistDeliveryInputSnapshot;
    this.#removeDeliveryInputSnapshot = input.removeDeliveryInputSnapshot;
    this.#projector = input.projector;
    this.#handle.setProviderFeatureCoordinator?.({
      run: operation => this.#enqueue(operation),
      isIdle: () => this.authoritativelySettled && !this.readOnly,
      subscribeIdle: listener => {
        this.#providerIdleObservers.add(listener);
        return () => this.#providerIdleObservers.delete(listener);
      },
    });
    this.#resolveBranchCheckpoint = input.resolveBranchCheckpoint;
    this.#coalescer = new ProjectionEventCoalescer({
      intervalMilliseconds:
        input.projectionUpdateIntervalMilliseconds ??
        DEFAULT_PROJECTION_UPDATE_INTERVAL_MILLISECONDS,
      maximumPendingItems:
        input.maximumPendingProjectionItems ??
        DEFAULT_MAXIMUM_PENDING_PROJECTION_ITEMS,
      maximumPendingBytes:
        input.maximumPendingProjectionBytes ??
        DEFAULT_MAXIMUM_PENDING_PROJECTION_BYTES,
      ...(input.projectionClock ? { clock: input.projectionClock } : {}),
      ...(input.projectionScheduler
        ? { scheduler: input.projectionScheduler }
        : {}),
      emit: (output) => this.#enqueueCoalescerOutput(output),
    });
  }

  async start(input: { readonly signal: AbortSignal }): Promise<void> {
    if (this.#started || this.#closing || this.#closed) {
      throw new Error("conversation_actor_start_state_invalid");
    }
    this.#started = true;
    this.#unsubscribeHandleEvents = this.#handle.subscribe((event) => {
      this.#noteProviderReplyBoundary(event);
      if (event.type === "resnapshot_required") {
        this.noteEarlyReplyObservationGap();
      }
      if (event.type === "resnapshot_required" && interruptsCompletionObservation(event.reason)) {
        // Raw evidence remains observable while a replacement snapshot has
        // detached the sequenced subscription.
        this.#completionObservationGapRevision += 1;
        if (event.reason === "sequence_gap") this.#observeProjectionReconnect();
      }
      if (
        event.type === "resnapshot_required" &&
        event.reason === "provider_handle_closed"
      ) {
        // Projection replacement deliberately detaches its sequenced
        // subscriber before capturing a new baseline. Keep irreversible
        // handle closure observable through the independent raw event rail.
        this.#handleReplacementRequired = true;
        this.#cancelReconnectRecovery?.();
        this.#notifyInputStateChanged();
        this.#establishmentAbort?.abort(
          new Error("conversation_actor_handle_replacement_required"),
        );
      }
    });
    try {
      await this.#mailbox.enqueue(() => this.#establishProjection(input.signal));
    } catch (error) {
      this.#projectionRecoveryRequired = true;
      throw error;
    }
  }

  get timeline(): ProjectedConversationTimeline {
    if (!this.#started || this.#closed || !this.#snapshotState) {
      throw new Error("conversation_actor_projection_unavailable");
    }
    return this.#projector.timeline();
  }

  captureApplicationPublicationAnchor(): ApplicationPublicationAnchor | undefined {
    const observed = this.peekInputRuntime();
    if (!observed?.authoritative || observed.settled) return undefined;
    return this.#projector.captureApplicationPublicationAnchor();
  }

  /** Application-only publication uses the same mailbox/event rail as native projection. */
  refreshApplicationPublications(): Promise<void> {
    return this.#enqueue(() => this.#applyProjection(this.#projector.refreshApplicationPublications()));
  }

  /** Main-turn readiness is independent of background work and cleanup safety. */
  get authoritativelySettled(): boolean {
    if (!this.#started || this.#closing || this.#closed || this.#handleReplacementRequired || !this.#snapshotState || this.#projectionRecoveryRequired) return false;
    const state = this.#projector.runState;
    return !this.#awaitingAuthoritativeIdle && (state === "idle" || state === "failed");
  }

  get startingRecipientSubmitId(): string | undefined {
    return this.#awaitingAuthoritativeIdle?.recipientSubmitId;
  }

  /** Acknowledgement can arrive before the new turn appears in the timeline. */
  get startingSubmitId(): string | undefined {
    return this.#awaitingAuthoritativeIdle?.submitId;
  }

  get supportsSettledConversationSteer(): boolean {
    return this.#handle.supportsSettledConversationSteer === true;
  }

  get automaticEviction(): ConversationHandle["automaticEviction"] {
    return this.#handle.automaticEviction;
  }

  /** A provider-control lifetime can expire before its sequenced projection-gap notification arrives. */
  noteEarlyReplyObservationGap(): void {
    this.#earlyReplyGapRevision += 1;
    this.#earlyReply?.projectionGap();
  }

  /** A replacement control withdraws its predecessor's early offers while ordinary progress is still possible. */
  withdrawEarlyReplyAuthority(): void {
    this.#earlyReply?.withdrawAuthority();
  }

  resolveEarlyProgress(itemId: string, disposition: "settled" | "deferred"): void {
    this.#earlyReply?.resolveProgress(itemId, disposition);
  }

  /** The actor owner has withdrawn. No more progress can be published through this actor. */
  retireEarlyReplyAuthority(): void {
    this.#earlyReply?.finish("authority_lost");
  }

  get readOnly(): boolean {
    return this.#environmentLease === undefined;
  }

  /** Archive, policy changes and other maintenance require native quiescence. */
  get canEvict(): boolean {
    return this.#canRetire(false);
  }

  /** Archive alone can use explicit native quiescence without completing history. */
  get canRetireForArchive(): boolean {
    return this.#canRetire(false, true);
  }

  get hasPendingInteraction(): boolean {
    return this.#pendingInteractions.size > 0;
  }

  /** Positive local evidence also blocks a disconnected projection. */
  get archiveHasLiveWork(): boolean {
    const background = this.#snapshotState && this.#projector.backgroundActivity;
    return this.hasPendingInteraction || background?.state === "known" && hasOutstandingBackgroundActivity(background);
  }

  /** Positive work that could still belong to this provider after a lost connection. */
  get hasObservedArchiveWork(): boolean {
    if (!this.hasArchiveOwnerProbe || this.readOnly) return false;
    if (this.archiveHasLiveWork || this.#awaitingAuthoritativeIdle || this.#handle.retirementBlocked) return true;
    if (!this.#snapshotState) return false;
    const runState = this.#projector.runState;
    return this.#projector.activeTurnId !== undefined || ["starting", "running", "waiting_for_approval", "waiting_for_input", "stopping"].includes(runState);
  }

  /** A lost projection alone cannot establish provider work or quiescence. */
  get archiveStateUncertain(): boolean {
    if (this.readOnly || this.archiveHasLiveWork) return false;
    if (!this.#snapshotState) return this.initialProjectionUnavailable;
    const runState = this.#projector.runState;
    return runState === "disconnected" || runState === "reconciling";
  }

  /** An established owner's live rail can recover without opening a replacement.
   * Hold admission while a disconnected owner reports its final disposition. */
  async waitForArchiveReadiness(signal: AbortSignal): Promise<void> {
    while (!this.#closed && !this.#closing && this.archiveStateUncertain && !this.canRetireForArchive) {
      await wait(100, undefined, { signal });
    }
  }

  /**
   * Retirement after a management-confirmed provider service replacement.
   * The replaced service's processes are retired, so a runtime left
   * disconnected by that replacement may close when its handle vouches for
   * local release. Any unresolved Sedes or provider work keeps the fence.
   */
  get canRetireAfterProviderReplacement(): boolean {
    if (!this.#started || this.#closing || this.#closed) return false;
    // A history reader owns no provider work.
    if (this.readOnly) return true;
    // The replaced runtime can never settle obligations it still held. A
    // handle that reports them vetoes even a settled or self-closed runtime,
    // which may not have observed the replacement yet.
    if (this.#handle.providerServiceReplacementSafe === false) return false;
    if (this.#canRetire(false)) return true;
    if (this.#handle.providerServiceReplacementSafe !== true || !this.#snapshotState || this.#projectionRecoveryRequired) return false;
    const timeline = this.#projector.timeline();
    return (
      timeline.runState === "disconnected" &&
      timeline.activeTurnId === undefined &&
      !this.#awaitingAuthoritativeIdle &&
      !this.#handle.retirementBlocked &&
      this.#pendingInteractions.size === 0 &&
      !hasOutstandingBackgroundActivity(timeline.backgroundActivity) &&
      !timeline.orderedTurnIds.some(id => timeline.turnsById[id]?.status === "in_progress")
    );
  }

  /** A resident native owner may allow idle presentation detachment only. */
  get initialProjectionUnavailable(): boolean {
    return this.#started && !this.#closing && !this.#closed && !this.#snapshotState && this.#projectionRecoveryRequired;
  }

  get canAutomaticallyEvict(): boolean {
    // Failed establishment used to close immediately. Retain its control for
    // recovery, but let the ordinary retention/budget policy bound that grace.
    if (this.initialProjectionUnavailable) return true;
    return this.#canRetire(this.#handle.automaticEviction === "client_detach");
  }

  #canRetire(clientDetach: boolean, archive = false): boolean {
    if (!this.#started || this.#closing || this.#closed) return false;
    // A retained transcript may record an interrupted or externally active
    // provider. This reader owns no such work and is always safe to close.
    if (this.readOnly) return true;
    if (this.#handleReplacementRequired) return true;
    // These handles detach only their client. The existing provider owner
    // retains its work and will be checked under this same archive fence.
    if (archive && this.hasArchiveOwnerProbe && this.#handle.automaticEviction === "client_detach" &&
        this.archiveStateUncertain && !this.#handle.retirementBlocked) return true;
    if (!this.#snapshotState || this.#projectionRecoveryRequired) return false;
    const runState = this.#projector.runState;
    return (
      !this.#awaitingAuthoritativeIdle &&
      !this.#handle.retirementBlocked &&
      this.#pendingInteractions.size === 0 &&
      (clientDetach || !hasOutstandingBackgroundActivity(this.#projector.backgroundActivity)) &&
      (runState === "idle" || runState === "failed" ||
        archive && runState === "disconnected" && this.#handle.archiveRetirementSafe === true)
    );
  }

  get closed(): boolean {
    return this.#closed;
  }

  get replacementSafe(): boolean {
    return this.#handleCloseProven && this.#leaseReleaseProven;
  }

  get replacementRequired(): boolean {
    return this.#handleReplacementRequired;
  }

  /** Retained timeline data is not a current liveness observation after failed recovery. */
  get projectionRecoveryRequired(): boolean {
    return this.#projectionRecoveryRequired;
  }

  subscribe(listener: ConversationActorListener): Unsubscribe {
    if (!this.#started || this.#closing || this.#closed) {
      throw new Error("conversation_actor_subscription_unavailable");
    }
    this.#listeners.add(listener);
    try {
      const state = this.#materializeSnapshotState();
      if (!state) {
        throw new Error("conversation_actor_snapshot_state_unavailable");
      }
      listener({
        type: "projection_replaced",
        state,
      });
      this.#publishSnapshotSubmissions(listener);
      this.#publishSnapshotCompletions(listener);
      for (const event of this.#pendingInteractions.values()) {
        listener({ type: "backend_event", generation: state.timeline.generation, event });
      }
    } catch (error) {
      this.#listeners.delete(listener);
      throw error;
    }
    return () => {
      this.#listeners.delete(listener);
    };
  }

  onClosed(listener: () => void): Unsubscribe {
    if (this.#closed) {
      listener();
      return () => undefined;
    }
    this.#closeListeners.add(listener);
    return () => {
      this.#closeListeners.delete(listener);
    };
  }

  history(
    input: Parameters<ConversationHandle["history"]>[0],
  ): Promise<ConversationActorHistoryCapture> {
    const cancellation = new AbortController();
    this.#historyAborts.add(cancellation);
    const signal = input.signal
      ? AbortSignal.any([input.signal, cancellation.signal])
      : cancellation.signal;
    return this.#enqueue(async () => {
      signal.throwIfAborted();
      if (!this.#snapshotState) {
        throw new Error("conversation_actor_snapshot_state_unavailable");
      }
      const page = await this.#handle.history({ ...input, signal });
      assertTurnThroughputSupported(
        this.#snapshotState.backendCapabilities,
        Object.values(page.turnsById),
      );
      return {
        generation: this.#projector.generation,
        page: this.#projector.projectHistoryPage(
          page,
          {
            branching: this.#snapshotState.backendCapabilities.branching,
            sourceRunState: this.#projector.runState,
          },
        ),
      };
    }).finally(() => {
      this.#historyAborts.delete(cancellation);
    });
  }

  locateTurn(input: {
    readonly targetTurnId: string;
    readonly maximumTurnCandidates?: number;
    readonly signal?: AbortSignal;
  }): Promise<ConversationActorLocateTurnResult> {
    const cancellation = new AbortController();
    this.#historyAborts.add(cancellation);
    const signal = input.signal
      ? AbortSignal.any([input.signal, cancellation.signal])
      : cancellation.signal;
    return this.#enqueue(async () => {
      signal.throwIfAborted();
      if (!this.#snapshotState) {
        throw new Error("conversation_actor_snapshot_state_unavailable");
      }
      const result = await this.#locateBackendTurn({
        targetTurnId: input.targetTurnId,
        maximumTurnCandidates:
          input.maximumTurnCandidates ??
          MAXIMUM_TARGETED_TURN_LOOKUP_CANDIDATES,
        signal,
      });
      if (result.status !== "found") return result;
      return {
        status: "found" as const,
        page: this.#projector.projectHistoryPage(result.page, {
          branching: this.#snapshotState.backendCapabilities.branching,
          sourceRunState: this.#projector.runState,
        }),
      };
    }).finally(() => {
      this.#historyAborts.delete(cancellation);
    });
  }

  /** Capture excerpt, classification and digest in the same serialized actor read. */
  readSummarySource(turnId: string): Promise<SummarySourceTurn> {
    const cancellation = new AbortController();
    this.#historyAborts.add(cancellation);
    return this.#enqueue(async () => {
      const state = this.#materializeSnapshotState();
      const current = this.#projector.resolveCurrentTurn(turnId);
      let source: SummarySourceTurn | undefined;
      if (state && current && current.canonicalTurnId === turnId) {
        source = selectedSummarySource(current.turn, state.timeline.itemsById,
          this.#projector.assistantItemsForTurn(current.backendTurnId));
      } else {
        if (!state?.history?.operational) throw new DomainError("runtime_unavailable", "Older turn history is unavailable.");
        const result = await this.#locateBackendTurn({ targetTurnId: turnId,
          maximumTurnCandidates: MAXIMUM_TARGETED_TURN_LOOKUP_CANDIDATES, signal: cancellation.signal });
        if (result.status === "not_found") throw new DomainError("not_found", "The selected turn was not found.");
        if (result.status !== "found") throw new DomainError("runtime_unavailable", "The selected turn is outside the history search limit.");
        const page = this.#projector.projectHistoryPage(result.page, {
          branching: state.backendCapabilities.branching, sourceRunState: this.#projector.runState,
        });
        const nativeTurn = result.page.turnsById[result.page.orderedBackendTurnIds[0]!]!;
        const assistant = nativeTurn.orderedBackendItemIds.map(id => result.page.itemsById[id])
          .filter(item => item?.semanticKind === "assistant_message");
        source = selectedSummarySource(page.turnsById[turnId]!, page.itemsById, assistant);
      }
      if (!source) throw new DomainError("conflict", "The selected turn has no complete settled projection.");
      return source;
    }).finally(() => this.#historyAborts.delete(cancellation));
  }

  backendCapabilities(): Promise<BackendCapabilityDocument> {
    return this.#enqueue(() => this.#handle.backendCapabilities());
  }

  usage(): Promise<UsageSnapshot> {
    return this.#enqueue(() => this.#handle.usage());
  }

  captureSubmissionRetryAnchor(): Promise<string> {
    return this.#enqueue(() => this.#handle.captureSubmissionRetryAnchor());
  }

  replayAuthoritativeCompletions(acceptedCorrelations?: ReadonlySet<string>): Promise<void> {
    return this.#enqueue(() => this.#publishSnapshotCompletions(undefined, acceptedCorrelations));
  }

  ensureProjectionCurrent(): Promise<void> {
    return this.#enqueue(async () => {
      if (this.#handleReplacementRequired) {
        throw new Error("conversation_actor_handle_replacement_required");
      }
      if (this.#projectionRecoveryRequired) {
        await this.#recoverProjection(true);
      }
      if (this.#handleReplacementRequired) {
        throw new Error("conversation_actor_handle_replacement_required");
      }
    });
  }

  /** Release only this lost Submit's wait. It may have run, so retain the delivery snapshot. */
  reconcileSubmissionTrackingEnded(applicationOperationId: string): Promise<void> {
    return this.#enqueue(() => {
      if (this.#awaitingAuthoritativeIdle?.uncertainSubmitId !== applicationOperationId) return;
      this.#awaitingAuthoritativeIdle = undefined;
      this.#notifyInputStateChanged();
    });
  }

  reconcileSubmissionNotAccepted(
    applicationOperationId: string,
  ): Promise<void> {
    return this.#enqueue(() => {
      try {
        this.#removeDeliveryInputSnapshot?.(applicationOperationId);
      } finally {
        this.#awaitingAuthoritativeIdle = undefined;
        this.#notifyInputStateChanged();
      }
    });
  }

  resolveBranchCheckpoint(
    selection: ActorBranchCheckpointSelection,
  ): Promise<ResolvedBranchCheckpoint> {
    return this.#enqueue(() =>
      this.#resolveBranchCheckpointInMailbox(selection),
    );
  }

  withBranchCheckpoint<T>(
    selection: ActorBranchCheckpointSelection,
    operation: (checkpoint: ResolvedBranchCheckpoint) => Promise<T>,
  ): Promise<T> {
    return this.#enqueue(async () =>
      operation(await this.#resolveBranchCheckpointInMailbox(selection)),
    );
  }

  withBranchExecution<T>(
    boundaryKind:
      "completed_turn_inclusive" | "provider_snapshot_at_acceptance",
    operation: (branching: AvailableBackendBranchingCapability) => Promise<T>,
  ): Promise<T> {
    return this.#enqueue(async () => {
      const branching = this.#snapshotState?.backendCapabilities.branching;
      if (!branching || branching.availability !== "available") {
        throw new BackendError({
          category: "invalid_state",
          retryable: false,
          crossedSubmissionBoundary: false,
          safeMessage:
            branching?.availability === "unavailable"
              ? branching.reason.text
              : "This conversation cannot be branched.",
        });
      }
      const snapshotBoundary =
        boundaryKind === "provider_snapshot_at_acceptance";
      const boundarySupported = snapshotBoundary
        ? branching.boundaries.includes("latest_provider_snapshot")
        : branching.boundaries.some(
            (boundary) =>
              boundary === "latest_completed" ||
              boundary === "selected_completed_turn",
          );
      if (!boundarySupported) {
        throw new BackendError({
          category: "invalid_state",
          retryable: false,
          crossedSubmissionBoundary: false,
          safeMessage: snapshotBoundary
            ? "This backend cannot resume a latest-provider-snapshot fork."
            : "This backend cannot resume a completed-turn fork.",
        });
      }
      const sourceRunState = this.#projector.runState;
      if (
        (this.#awaitingAuthoritativeIdle &&
          (branching.sourceMustBeIdle ||
            (snapshotBoundary &&
              (sourceRunState === "idle" || sourceRunState === "failed")))) ||
        !branchingAllowsSelectedCompletedTurnForSourceState({
          branching,
          sourceRunState,
        })
      ) {
        throw new BackendError({
          category: "invalid_state",
          retryable: true,
          crossedSubmissionBoundary: false,
          safeMessage:
            "The conversation must be authoritatively idle before it can be branched.",
        });
      }
      return operation(branching);
    });
  }

  async #resolveBranchCheckpointInMailbox(
    selection: ActorBranchCheckpointSelection,
  ): Promise<ResolvedBranchCheckpoint> {
    if (!this.#resolveBranchCheckpoint) {
      throw new BackendError({
        category: "invalid_state",
        retryable: false,
        crossedSubmissionBoundary: false,
        safeMessage: "This conversation cannot be branched.",
      });
    }
    const branching = this.#snapshotState?.backendCapabilities.branching;
    if (
      !branching ||
      branching.availability !== "available" ||
      (selection.kind === "selected_completed_turn"
        ? !branching.boundaries.includes("selected_completed_turn")
        : selection.kind === "latest_provider_snapshot"
          ? !branching.boundaries.includes("latest_provider_snapshot")
          : !branching.boundaries.includes("latest_completed"))
    ) {
      throw new BackendError({
        category: "invalid_state",
        retryable: false,
        crossedSubmissionBoundary: false,
        safeMessage:
          branching?.availability === "unavailable"
            ? branching.reason.text
            : selection.kind === "selected_completed_turn"
              ? "This backend cannot fork a selected completed turn."
              : selection.kind === "latest_provider_snapshot"
                ? "This backend cannot fork its latest provider snapshot."
                : "This backend cannot fork its latest completed turn.",
      });
    }
    const sourceRunState = this.#projector.runState;
    if (
      selection.kind === "latest_completed"
        ? this.#awaitingAuthoritativeIdle ||
          (sourceRunState !== "idle" && sourceRunState !== "failed")
        : (this.#awaitingAuthoritativeIdle &&
            (branching.sourceMustBeIdle ||
              (selection.kind === "latest_provider_snapshot" &&
                (sourceRunState === "idle" || sourceRunState === "failed")))) ||
          !branchingAllowsSelectedCompletedTurnForSourceState({
            branching,
            sourceRunState,
          })
    ) {
      throw new BackendError({
        category: "invalid_state",
        retryable: true,
        crossedSubmissionBoundary: false,
        safeMessage:
          selection.kind === "latest_completed"
            ? "The conversation must be authoritatively idle before its latest completed turn can be branched."
            : selection.kind === "latest_provider_snapshot"
              ? "The conversation must have an authoritative active or idle state before its latest provider snapshot can be branched."
              : "The conversation must be authoritatively idle before it can be branched.",
      });
    }
    if (selection.kind === "latest_provider_snapshot") {
      const reference = await this.#resolveBranchCheckpoint({
        kind: "latest_provider_snapshot",
      });
      return {
        reference,
        boundaryKind: "provider_snapshot_at_acceptance",
        sourceTurnId: null,
        sourceTurnCompletedAt: null,
        backendTurnId: null,
        effectiveSettings: {
          ...(this.#snapshotState?.backendCapabilities.effectiveSettings ?? {}),
        },
        branching,
      };
    }
    const selectedInput =
      selection.kind === "selected_completed_turn"
        ? selection
        : (() => {
            const timeline = this.#projector.timeline();
            // The newest completed turn. If the backend marks it unforkable,
            // the fork fails with that reason instead of using an older turn.
            const turnId = timeline.orderedTurnIds.findLast((candidate) => {
              const turn = timeline.turnsById[candidate];
              return (
                turn?.status === "completed" && turn.endedBy === "agent_settled"
              );
            });
            const turn = turnId ? timeline.turnsById[turnId] : undefined;
            return turnId && turn
              ? { turnId, expectedTurnRevision: conversationTurnSourceRevision(turn, timeline.itemsById) }
              : undefined;
          })();
    if (
      !selectedInput?.turnId ||
      !Number.isSafeInteger(selectedInput.expectedTurnRevision) ||
      selectedInput.expectedTurnRevision < 0
    ) {
      throw new BackendError({
        category: "invalid_state",
        retryable: false,
        crossedSubmissionBoundary: false,
        safeMessage: "The selected completed turn is invalid.",
      });
    }
    const resolved = await this.#resolveSelectedTurn(selectedInput);
    const reference = await this.#resolveBranchCheckpoint(
      selection.kind === "selected_completed_turn"
        ? {
            kind: "selected_completed_turn",
            backendTurnId: resolved.backendTurnId,
            boundary: "completed_turn_inclusive",
          }
        : // The backend must fork exactly the turn recorded as the source.
          { kind: "latest_completed", backendTurnId: resolved.backendTurnId },
    );
    return {
      reference,
      boundaryKind: "completed_turn_inclusive",
      sourceTurnId: resolved.canonicalTurnId,
      sourceTurnCompletedAt: resolved.turn.completedAt ?? null,
      backendTurnId: resolved.backendTurnId,
      effectiveSettings: {
        ...(this.#snapshotState?.backendCapabilities.effectiveSettings ?? {}),
      },
      branching,
    };
  }

  async #resolveSelectedTurn(input: {
    readonly turnId: string;
    readonly expectedTurnRevision: number;
  }) {
    const current = this.#projector.resolveCurrentTurn(input.turnId);
    if (current) {
      this.#assertBranchableTurn(current.turn, input.expectedTurnRevision);
      return current;
    }
    if (!this.#snapshotState?.history?.operational) {
      throw new BackendError({
        category: "unavailable",
        retryable: false,
        crossedSubmissionBoundary: false,
        safeMessage: "This backend does not expose older normalized history.",
      });
    }
    const located = await this.#locateBackendTurn({
      targetTurnId: input.turnId,
      maximumTurnCandidates: MAXIMUM_TARGETED_TURN_LOOKUP_CANDIDATES,
    });
    if (located.status === "found") {
      const resolved = this.#projector.resolveHistoryTurn(
        located.page,
        input.turnId,
      );
      if (!resolved) {
        throw new Error("backend_targeted_history_turn_reference_missing");
      }
      this.#assertBranchableTurn(resolved.turn, input.expectedTurnRevision);
      return resolved;
    }
    if (located.status === "search_limit_reached") {
      throw new BackendError({
        category: "unavailable",
        retryable: false,
        crossedSubmissionBoundary: false,
        safeMessage:
          "The selected turn is deeper than the bounded source search.",
      });
    }
    throw new BackendError({
      category: "not_found",
      retryable: false,
      crossedSubmissionBoundary: false,
      safeMessage: "The selected completed turn was not found.",
    });
  }

  async #locateBackendTurn(input: {
    readonly targetTurnId: string;
    readonly maximumTurnCandidates: number;
    readonly signal?: AbortSignal;
  }): Promise<LocateTurnResult> {
    if (
      !Number.isSafeInteger(input.maximumTurnCandidates) ||
      input.maximumTurnCandidates <= 0
    ) {
      throw new Error("conversation_actor_turn_lookup_limit_invalid");
    }
    const result = await this.#handle.locateTurn({
      matchesBackendTurnId: (backendTurnId) =>
        this.#projector.matchesApplicationTurnId(
          backendTurnId,
          input.targetTurnId,
        ),
      maximumTurnCandidates: input.maximumTurnCandidates,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (result.status !== "found") return result;
    assertTurnThroughputSupported(
      this.#snapshotState?.backendCapabilities,
      Object.values(result.page.turnsById),
    );
    if (
      result.page.previousCursor !== undefined ||
      result.page.orderedBackendTurnIds.length !== 1 ||
      !this.#projector.matchesApplicationTurnId(
        result.page.orderedBackendTurnIds[0]!,
        input.targetTurnId,
      )
    ) {
      throw new BackendError({
        category: "invalid_state",
        retryable: false,
        crossedSubmissionBoundary: false,
        safeMessage: "The backend returned an invalid targeted history result.",
      });
    }
    return result;
  }

  #assertBranchableTurn(
    turn: {
      readonly status: string;
      readonly endedBy?: string;
      readonly revision: number;
      readonly forkUnavailableReason?: { readonly text: string };
    },
    expectedRevision: number,
  ): void {
    if (turn.revision !== expectedRevision) {
      throw new BackendError({
        category: "invalid_state",
        retryable: true,
        crossedSubmissionBoundary: false,
        safeMessage: "The selected turn changed before it could be forked.",
      });
    }
    if (turn.status !== "completed" || turn.endedBy !== "agent_settled") {
      throw new BackendError({
        category: "invalid_state",
        retryable: false,
        crossedSubmissionBoundary: false,
        safeMessage: "Only a successfully completed turn can be forked.",
      });
    }
    if (turn.forkUnavailableReason !== undefined) {
      throw new BackendError({
        category: "invalid_state",
        retryable: false,
        crossedSubmissionBoundary: false,
        safeMessage: turn.forkUnavailableReason.text,
      });
    }
  }

  /**
   * Returns the backend-derived snapshot state maintained by the exclusive
   * actor. Projection, capability, and usage events update this state in the
   * same mailbox, so an authoritative publication must not reread the backend
   * or rebuild history merely to capture an already-current state.
   */
  #isProjectorLive(state: ConversationActorSnapshotState): boolean {
    return (
      !this.#projector.invalidated &&
      state.timeline.generation === this.#projector.generation
    );
  }

  #materializeSnapshotState(): ConversationActorSnapshotState | undefined {
    if (!this.#snapshotState) return undefined;
    if (
      this.#snapshotTimelineDirty &&
      this.#isProjectorLive(this.#snapshotState)
    ) {
      this.#snapshotState = {
        ...this.#snapshotState,
        timeline: this.#projector.timeline(),
      };
      this.#snapshotTimelineDirty = false;
    }
    return this.#snapshotState;
  }

  #liveRunState(state: ConversationActorSnapshotState): ThreadRunState {
    return this.#isProjectorLive(state)
      ? this.#projector.runState
      : state.timeline.runState;
  }

  #liveActiveTurnId(state: ConversationActorSnapshotState): string | undefined {
    return this.#isProjectorLive(state)
      ? this.#projector.activeTurnId
      : state.timeline.activeTurnId;
  }

  captureSnapshotState(): Promise<ConversationActorSnapshotState> {
    return this.#enqueue(() => {
      const state = this.#materializeSnapshotState();
      if (!state) {
        throw new Error("conversation_actor_snapshot_state_unavailable");
      }
      return state;
    });
  }

  /**
   * Returns the last established actor state without entering the actor
   * mailbox or attempting projection recovery. Application-owned overlay
   * publication merges this cached value with the latest thread hub snapshot
   * after its local capture; it must never make a provider read merely to
   * publish a draft, queue, inventory, or settings change.
   */
  peekSnapshotState(): ConversationActorSnapshotState | undefined {
    return this.#materializeSnapshotState();
  }

  /** Admission has already read back the exact scoped source digest and reply.
   * An ordinary replacement can retain that authority while a later turn starts. */
  providerReplySourceCurrent(observation: ProviderStartedReplyObservation, phase: "observation" | "admission" = "observation"): boolean {
    const state = this.#materializeSnapshotState();
    const owner = this.#providerReplyObservations.get(observation);
    if (!owner || owner.context.isCurrent?.() === false || !state) return false;
    const authority = this.#projectionAuthority(state);
    if (!authority || (phase === "observation" && authority !== "current")) return false;
    // The projector can install its successor before the cached state finishes
    // its usage read. Compare against a single generation in either window.
    const timeline = state.timeline.generation === this.#projector.generation ? state.timeline : this.#projector.timeline();
    if (!timeline.turnsById[observation.applicationTurnId]) {
      if (phase !== "admission" || !this.#providerReplyHasEarlierHistory) return false;
      // Paging retires a prefix. A missing source following a still-resident
      // earlier turn was withdrawn from the observed window.
      for (const id of owner.orderedTurnIds) {
        if (id === observation.applicationTurnId) return true;
        if (timeline.turnsById[id]) return false;
      }
      return false;
    }
    return sameProviderReplySource(this.#projector, timeline, observation);
  }

  /** Fence the synchronous SQLite reconciliation after asynchronous capture. */
  assertCurrentSummarySource(
    generation: string,
    source: TurnSummaryProjection,
    ids: readonly string[],
    historical = false,
  ): void {
    const current = this.#materializeSnapshotState()?.timeline;
    if (this.#closed || this.#closing || this.#handleReplacementRequired || this.#projectionRecoveryRequired || !current) {
      throw new DomainError("runtime_unavailable", "The conversation changed while its summary state was loading.", true);
    }
    if (generation !== current.generation) {
      throw new SupersededSummarySourceError("The conversation changed while its summary state was loading.");
    }
    if (source === current) return;
    for (const id of ids) {
      // A detached provider page has independently numbered revisions. If its
      // target entered the resident window meanwhile, only a fresh resident
      // capture can authorize a clear.
      if (historical ? current.turnsById[id] !== undefined :
          source.turnsById[id]?.status !== "in_progress" && !sameSummaryMessages(source, current, id)) {
        throw new SupersededSummarySourceError("The source reply changed while its summary state was loading.");
      }
    }
  }

  #projectionAuthority(state: ConversationActorSnapshotState): "current" | "reestablishing" | undefined {
    const runState = this.#liveRunState(state);
    if (!this.#started || this.#closing || this.#closed || this.readOnly || this.#handleReplacementRequired ||
        this.#projectionRecoveryRequired || runState === "disconnected") return undefined;
    if (!this.#establishing && this.#unsubscribeProjection !== undefined &&
        state.timeline.generation === this.#projector.generation) return "current";
    // In-place projection replacement retains the original owner's foreground
    // facts. A failed replacement or a reconciling cut has no such authority.
    if (this.#replacingProjection && runState !== "reconciling") return "reestablishing";
    return undefined;
  }

  /** A result can precede normalized idle and the provider's own release
   * notification. Known background work still needs an immediate decision. */
  get inventoryTurnFinishing(): boolean {
    return !this.currentInventoryTurn() && !this.archiveHasLiveWork &&
      (!this.authoritativelySettled || this.#handle.retirementBlocked === true);
  }

  /** Synchronous inventory admission must see an accepted input even before its first turn event. */
  get hasWorkPreventingSettle(): boolean {
    const state = this.#snapshotState;
    return !this.authoritativelySettled || !state || this.#projectionAuthority(state) !== "current" ||
      this.#handle.retirementBlocked === true || this.hasPendingInteraction ||
      hasOutstandingBackgroundActivity(this.#projector.backgroundActivity) || this.currentInventoryTurn() !== undefined;
  }

  currentInventoryTurn(): string | undefined {
    const state = this.#snapshotState;
    if (!state) return undefined;
    const live = this.#isProjectorLive(state);
    const id = live ? this.#projector.activeTurnId : state.timeline.activeTurnId;
    if (!id) return undefined;
    const status = live ? this.#projector.projectedTurn(id)?.status : state.timeline.turnsById[id]?.status;
    if (status !== "in_progress") return undefined;
    // A confirmed foreground can accept an inventory action even while input is blocked.
    return this.#projectionAuthority(state) ? id : undefined;
  }

  publishOperationAvailabilityChanged(): void {
    const state = this.#snapshotState;
    if (!this.#started || !state || this.#closing || this.#closed) return;
    this.#publish({
      type: "backend_event", generation: state.timeline.generation,
      event: { type: "capabilities_changed", capabilities: state.backendCapabilities },
    });
  }

  /** Current local input facts; never queues work, repairs projection, or reads the provider. */
  peekInputState(): ConversationActorInputState | undefined {
    const state = this.#materializeSnapshotState();
    if (!this.#started || this.#closing || this.#closed || !state) return undefined;
    const runState = state.timeline.runState;
    const authority = runState === "reconciling" ? undefined : this.#projectionAuthority(state);
    const authoritative = authority === "current";
    const reestablishing = authority === "reestablishing";
    return {
      state,
      authoritative,
      reestablishing,
      // Derived from `state` and the awaiting-idle flag, which change in the
      // same synchronous steps, so a half-installed replacement cannot mix facts.
      settled: (authoritative || reestablishing) && !this.#awaitingAuthoritativeIdle &&
        (runState === "idle" || runState === "failed"),
      blockingInteractionIds: [...this.#pendingInteractions.keys()].sort(),
    };
  }

  /** Zero-copy input runtime view for high-frequency observers without cloning the full timeline. */
  peekInputRuntime(sourceTurnId?: string): {
    readonly generation: string;
    readonly authoritative: boolean;
    readonly reestablishing: boolean;
    readonly runState: ThreadRunState;
    readonly settled: boolean;
    readonly activeTurnId?: string;
    readonly sourceTurnId?: string;
    readonly sourceTurnStatus?: ConversationTurn["status"];
    readonly firstInput?: { readonly operationId?: string };
    readonly inputOperationIds: readonly string[];
    readonly unverifiedInput?: true;
    readonly blockingInteractionIds: readonly string[];
    readonly backendCapabilities: BackendCapabilityDocument;
  } | undefined {
    const state = this.#snapshotState;
    if (!this.#started || this.#closing || this.#closed || !state) return undefined;
    const live = this.#isProjectorLive(state);
    const runState = live ? this.#projector.runState : state.timeline.runState;
    const authority = runState === "reconciling" ? undefined : this.#projectionAuthority(state);
    const authoritative = authority === "current";
    const reestablishing = authority === "reestablishing";
    const activeTurnId = live ? this.#projector.activeTurnId : state.timeline.activeTurnId;
    const turnId = sourceTurnId ?? activeTurnId ?? (live ? this.#projector.lastTurnId : state.timeline.orderedTurnIds.at(-1));
    const turn = turnId ? (live ? this.#projector.projectedTurn(turnId) : state.timeline.turnsById[turnId]) : undefined;
    let firstInput: ConversationItem | undefined;
    const inputOperationIds: string[] = [];
    let unverifiedInput = false;
    for (const id of turn?.orderedItemIds ?? []) {
      const item = live ? this.#projector.projectedItem(id) : state.timeline.itemsById[id];
      if (item?.kind !== "user_message") continue;
      firstInput ??= item;
      if (item.deliveryOperationId) inputOperationIds.push(item.deliveryOperationId);
      if (!item.deliveryOperationId || item.batchMembers) unverifiedInput = true;
    }
    return {
      generation: state.timeline.generation,
      authoritative,
      reestablishing,
      runState,
      settled: (authoritative || reestablishing) && !this.#awaitingAuthoritativeIdle &&
        (runState === "idle" || runState === "failed"),
      ...(activeTurnId ? { activeTurnId } : {}),
      ...(turn ? { sourceTurnId: turn.id, sourceTurnStatus: turn.status } : {}),
      ...(firstInput?.kind === "user_message" ? { firstInput: {
        ...(firstInput.deliveryOperationId ? { operationId: firstInput.deliveryOperationId } : {}),
      } } : {}),
      inputOperationIds,
      ...(unverifiedInput ? { unverifiedInput: true as const } : {}),
      blockingInteractionIds: [...this.#pendingInteractions.keys()].sort(),
      backendCapabilities: state.backendCapabilities,
    };
  }

  /**
   * Runs an application-owned mutation in the same mailbox as turn-starting
   * backend mutations, but only while the authoritative actor is settled.
   * This closes the check/write gap for durable next-turn state without
   * coupling the actor to a specific application feature.
   */
  runIfIdle<T>(
    operation: () => T | Promise<T>,
  ): Promise<
    | { readonly executed: false }
    | { readonly executed: true; readonly value: T }
  > {
    return this.#enqueue(async () => {
      const runState = this.#projector.runState;
      if (
        this.#awaitingAuthoritativeIdle ||
        (runState !== "idle" && runState !== "failed")
      ) {
        return { executed: false };
      }
      return { executed: true, value: await operation() };
    });
  }

  #assertWorkspaceCurrent(): void {
    try { this.#environmentLease?.assertCurrent?.(); }
    catch {
      throw new BackendError({ category: "unavailable", retryable: false, crossedSubmissionBoundary: false,
        safeMessage: "The workspace root changed. Revalidate the workspace before sending new input." });
    }
  }

  submit(
    input: ApplicationSubmitTurnInput,
    canSubmitImmediately?: () => boolean,
    assertQueueOpen?: () => void,
  ): Promise<SubmitTurnResult> {
    const unavailable = () => new BackendError({
      category: "invalid_state", retryable: false, crossedSubmissionBoundary: false,
      safeMessage: "The thread is busy or no longer available for immediate submission.",
    });
    const assertImmediateAdmission = canSubmitImmediately ? () => {
      let ready;
      try { ready = canSubmitImmediately(); }
      catch (error) {
        throw new BackendError({
          category: "internal", retryable: false, crossedSubmissionBoundary: false,
          safeMessage: "The immediate submission could not be validated.",
        }, { cause: error });
      }
      if (!ready) throw unavailable();
    } : undefined;
    return this.#runStartingMutation(() =>
      this.#deliverPreparedInput(input, (prepared) =>
        this.#nativeEffects.run(() => {
          this.#assertWorkspaceCurrent();
          assertQueueOpen?.();
          assertImmediateAdmission?.();
          input.attachmentEvidence?.assertDeliverable?.();
          return this.#handle.submit(prepared);
        }),
      ),
      {
        submitId: input.applicationOperationId,
        recipientSubmitId: input.inputOrigin?.kind === "thread_notification" ? input.applicationOperationId : undefined,
        assertReady: assertImmediateAdmission ? () => {
          if (!this.authoritativelySettled) throw unavailable();
          assertImmediateAdmission();
        } : undefined,
      },
    );
  }

  materializeAttachments(
    attachments: readonly ComposerAttachmentDescriptor[],
    signal?: AbortSignal,
  ) {
    if (!this.#environmentLease) {
      throw new BackendError({ category: "invalid_state", retryable: false,
        crossedSubmissionBoundary: false, safeMessage: "Conversation history cannot stage attachments." });
    }
    if (attachments.length === 0) {
      return Promise.resolve({
        attachments: [],
        canonicalBytes: {
          read: async () => {
            throw new BackendError({
              category: "invalid_state",
              retryable: false,
              crossedSubmissionBoundary: false,
              safeMessage: "No attachment is authorized for this delivery.",
            });
          },
        },
        canonicalEvidence: { resolve: () => [] },
      });
    }
    return this.#attachmentDelivery.materialize(
      this.#environmentLease.scope,
      this.#handle.binding.applicationThreadId,
      this.#environmentLease,
      attachments,
      signal,
    );
  }

  steer(input: ApplicationSteerTurnInput, assertQueueOpen?: () => void): Promise<SteerTurnResult> {
    return this.#runStartingMutation(async () => {
      const capabilities = await this.#handle.backendCapabilities();
      if (
        !capabilities.deliveryModes.includes("steer") ||
        capabilities.steerTarget !== input.target.kind
      ) {
        throw new BackendError({
          category: "invalid_state",
          retryable: false,
          crossedSubmissionBoundary: false,
          safeMessage: "This backend does not support the requested steering target.",
        });
      }
      let target = input.target;
      if (target.kind === "turn") {
        const timeline = this.#projector.timeline();
        if (
          timeline.runState !== "running" ||
          timeline.activeTurnId !== target.turnId
        ) {
          throw new BackendError({
            category: "invalid_state",
            retryable: false,
            crossedSubmissionBoundary: false,
            safeMessage: "The active turn changed before steering.",
            steerRejectionReason: "target_no_longer_active",
          });
        }
        const backendTurnId = this.#projector.backendTurnId(target.turnId);
        if (!backendTurnId) {
          throw new BackendError({
            category: "invalid_state",
            retryable: false,
            crossedSubmissionBoundary: false,
            safeMessage: "The steering target is no longer available.",
          });
        }
        target = { kind: "turn", turnId: backendTurnId };
      }
      const result = await this.#deliverPreparedInput(
        { ...input, target },
        (prepared) => this.#nativeEffects.run(() => {
          this.#assertWorkspaceCurrent();
          assertQueueOpen?.();
          input.attachmentEvidence?.assertDeliverable?.();
          return this.#handle.steer(prepared);
        }),
      );
      if (target.kind === "turn" && result.backendTurnId !== target.turnId) {
        throw new BackendError({
          category: "internal",
          retryable: false,
          crossedSubmissionBoundary: true,
          safeMessage: "The backend acknowledged Steer for an unexpected turn.",
        });
      }
      return result;
    }, { assertReady: () => checkSteerDispatch(this, input.target.kind, input.target) });
  }

  /** Session control is independent of transcript projection and its mailbox. */
  interrupt(input: InterruptConversationInput): Promise<void> {
    if (this.#closing || this.#closed || this.#handleReplacementRequired) {
      return Promise.reject(new BackendError({
        category: "unavailable", retryable: true, crossedSubmissionBoundary: false,
        safeMessage: "The existing conversation control is unavailable.",
      }));
    }
    return this.#nativeEffects.run(() => {
      if (input.signal?.aborted || Date.now() >= input.deadlineAt || this.#closing || this.#closed) {
        throw new BackendError({ category: "unavailable", retryable: false, crossedSubmissionBoundary: false,
          safeMessage: "The conversation Stop budget or control expired before dispatch." });
      }
      return this.#handle.interrupt(input);
    });
  }

  reconcileInterrupt(input: InterruptConversationInput): Promise<BackendMutationReconciliation> {
    if (this.#closing || this.#closed || this.#handleReplacementRequired) {
      return Promise.resolve({ outcome: "unknown" });
    }
    return this.#handle.reconcileInterrupt(input);
  }

  perform(input: RegisteredBackendActionInput): Promise<BackendActionResult> {
    return input.action === "compact"
      ? this.#runStartingMutation(() => { this.#assertWorkspaceCurrent(); return this.#handle.perform(input); })
      : this.#enqueue(() => this.#handle.perform(input));
  }

  isNativeRecoveryTurn(applicationTurnId: string): boolean {
    const backendTurnId = this.#projector.backendTurnId(applicationTurnId);
    return !this.#closing && !this.#closed &&
      backendTurnId !== undefined && (this.#handle.isNativeRecoveryTurn?.(backendTurnId) ?? false);
  }

  recoverModelFailure(input: RecoverModelFailureInput): Promise<"accepted" | "uncertain" | "rejected"> {
    return this.#enqueue(async () => {
      const timeline = this.#projector.timeline();
      const head = timeline.orderedTurnIds.at(-1);
      if (!input.isCurrent() || !this.authoritativelySettled || this.readOnly ||
          !head || timeline.runState !== "failed" || timeline.turnsById[head]?.status !== "failed" ||
          this.#projector.backendTurnId(head) !== input.backendTurnId || !this.#handle.recoverModelFailure) {
        return "rejected";
      }
      return this.#nativeEffects.run(() => { this.#assertWorkspaceCurrent(); return this.#handle.recoverModelFailure!(input); });
    });
  }

  runProviderFeatureMutation<T>(operation: (context: {
    isIdle(): boolean;
    resolveTurnId(turnId: string): string | undefined;
    mutateExternal: NonNullable<ConversationHandle["mutateProviderFeature"]>;
  }) => Promise<T>): Promise<T> {
    return this.#enqueue(() => operation({
      isIdle: () => this.authoritativelySettled && !this.readOnly,
      resolveTurnId: turnId => this.#projector.backendTurnId(turnId),
      mutateExternal: input => this.#handle.mutateProviderFeature?.(input) ??
        Promise.resolve({ outcome: "rejected", safeMessage: "This conversation does not support this provider feature." }),
    }));
  }

  mutateProviderFeature(input: {
    readonly featureId: string;
    readonly schemaVersion: number;
    readonly actionId: string;
    readonly arguments: unknown;
  }): Promise<{
    readonly outcome: "accepted" | "uncertain" | "rejected";
    readonly projectedState?: unknown;
    readonly safeMessage?: string;
  }> {
    return this.#enqueue(async () => {
      if (!this.#handle.mutateProviderFeature) {
        return {
          outcome: "rejected" as const,
          safeMessage:
            "This conversation does not support durable provider features.",
        };
      }
      return this.#handle.mutateProviderFeature(input);
    });
  }

  reconcileAction(
    input: RegisteredBackendActionInput,
  ): Promise<BackendMutationReconciliation> {
    return this.#enqueue(() => this.#handle.reconcileAction(input));
  }

  respond(input: InteractionResponseInput, assertReady?: () => void): Promise<void> {
    return this.#runStartingMutation(() => this.#handle.respond(input), { assertReady });
  }

  reconcileInteractionResponse(
    input: InteractionResponseInput,
  ): Promise<BackendMutationReconciliation> {
    return this.#enqueue(() =>
      this.#handle.reconcileInteractionResponse(input),
    );
  }

  close(beforeCleanup?: Promise<void>): Promise<void> {
    if (this.#closed) {
      if (!beforeCleanup || this.replacementSafe) return Promise.resolve();
      // Only explicit Stop may retry a completed failed close. The actor
      // remains closed, and the manager retains admission until both owned
      // resources are positively released.
      if (this.#cleanupRetry) return this.#cleanupRetry;
      const retry = (async () => {
        await beforeCleanup;
        const failures: unknown[] = [];
        await this.#closeExecutionResources(failures, false, true);
        if (failures.length) throw new AggregateError(failures, "Conversation actor resources did not close cleanly.");
      })();
      this.#cleanupRetry = retry;
      void retry.finally(() => { if (this.#cleanupRetry === retry) this.#cleanupRetry = undefined; }).catch(() => undefined);
      return retry;
    }
    if (this.#closePromise) return this.#closePromise;
    this.#closing = true;
    this.#cancelReconnectRecovery?.();
    this.#earlyReply?.finish("authority_lost");
    this.#notifyInputStateChanged();
    this.#explicitStopPending = beforeCleanup !== undefined;
    this.#establishmentAbort?.abort();
    this.#abortHistoryReads("conversation_actor_history_cancelled_by_close");
    this.#closePromise = (async () => {
      // Operator Stop first fences callers, then lets the scoped provider
      // control use its confirmed observation before detachment changes it.
      if (beforeCleanup) await beforeCleanup;
      if (this.#idleCloseAttempt) {
        const closed = await this.#idleCloseAttempt;
        if (closed) return;
      }
      const failures: unknown[] = [];
      try {
        await this.#mailbox.enqueue(async () => {
          await this.#closeResources(failures);
        });
      } catch (error) {
        failures.push(error);
      } finally {
        await this.#mailbox.close();
        this.#listeners.clear();
        this.#closed = true;
        this.#publishClosed();
      }
      if (failures.length > 0) {
        throw new AggregateError(
          failures,
          "Conversation actor resources did not close cleanly.",
        );
      }
    })();
    return this.#closePromise;
  }

  async closeIfCurrent(
    expected: Pick<
      ProjectedConversationTimeline,
      "generation" | "runState" | "activeTurnId"
    >,
  ): Promise<boolean> {
    if (this.#closed || this.#closing || this.#closePromise) return false;
    return this.#closeConditionally(() => {
      const current = this.timeline;
      return (
        current.generation === expected.generation &&
        current.runState === expected.runState &&
        current.activeTurnId === expected.activeTurnId
      );
    });
  }

  async closeIfInitialProjectionUnavailable(): Promise<boolean> {
    return this.#closeConditionally(() => this.initialProjectionUnavailable);
  }

  async closeIfAutomaticallyIdle(): Promise<boolean> {
    return this.#closeConditionally(() => this.canAutomaticallyEvict, true);
  }

  async closeIfIdle(): Promise<boolean> {
    return this.#closeConditionally(() => this.canEvict, true);
  }

  async closeIfSafeForArchive(): Promise<boolean> {
    return this.#closeConditionally(() => this.canRetireForArchive, true);
  }

  async closeIfSafeAfterProviderReplacement(): Promise<boolean> {
    return this.#closeConditionally(() => this.canRetireAfterProviderReplacement, true);
  }

  async #closeConditionally(predicate: () => boolean, evicted = false): Promise<boolean> {
    if (this.#closePromise) {
      await this.#closePromise;
      return true;
    }
    if (this.#closing || this.#closed) return this.#closed;
    if (this.#idleCloseAttempt) {
      await this.#idleCloseAttempt;
      if (this.#closed) return false;
    }
    if (predicate() && this.#establishing) {
      this.#establishmentAbort?.abort();
    }
    this.#idleCloseAttempt = (async () => {
      const failures: unknown[] = [];
      const claimed = await this.#mailbox.enqueue(async () => {
        if (this.#closing || !predicate()) return false;
        this.#closing = true;
        this.#notifyInputStateChanged();
        this.#establishmentAbort?.abort();
        this.#abortHistoryReads("conversation_actor_history_cancelled_by_close");
        await this.#closeResources(failures, evicted);
        return true;
      });
      if (!claimed) return false;
      await this.#mailbox.close();
      this.#listeners.clear();
      this.#closed = true;
      this.#publishClosed();
      if (failures.length > 0) {
        throw new AggregateError(
          failures,
          "Conversation actor resources did not close cleanly.",
        );
      }
      return true;
    })();
    try {
      return await this.#idleCloseAttempt;
    } finally {
      if (!this.#closed) this.#idleCloseAttempt = undefined;
    }
  }

  #publishClosed(): void {
    const listeners = [...this.#closeListeners];
    this.#closeListeners.clear();
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Runtime ownership observers cannot make resource closure fail.
      }
    }
  }

  #enqueue<T>(operation: () => T | Promise<T>): Promise<T> {
    if (!this.#started || this.#closing || this.#closed) {
      return Promise.reject(this.#operationUnavailable());
    }
    return this.#mailbox.enqueue(() => {
      if (this.#explicitStopPending) throw this.#operationUnavailable();
      return operation();
    });
  }

  #operationUnavailable(): BackendError {
    return new BackendError({ category: "unavailable", retryable: true, crossedSubmissionBoundary: false,
      backendCode: "conversation_actor_operation_unavailable", safeMessage: "The conversation stopped before the operation was sent." });
  }

  async #establishProjection(externalSignal?: AbortSignal): Promise<void> {
    if (this.#handleReplacementRequired) {
      throw new Error("conversation_actor_handle_replacement_required");
    }
    const cancelReconnect = this.#cancelReconnectRecovery;
    const earlyReplyGapRevision = this.#earlyReplyGapRevision;
    const providerReplyGapRevision = this.#providerReplyGapRevision;
    this.#establishmentEpoch += 1;
    const epoch = this.#establishmentEpoch;
    const completionGapRevision = this.#completionObservationGapRevision;
    this.#establishmentAbort?.abort();
    const controller = new AbortController();
    this.#establishmentAbort = controller;
    const signal = externalSignal
      ? AbortSignal.any([controller.signal, externalSignal])
      : controller.signal;
    const previousSubscription = this.#unsubscribeProjection;
    this.#unsubscribeProjection = undefined;
    previousSubscription?.();
    this.#establishing = true;
    this.#notifyInputStateChanged();
    let established: EstablishedBackendProjection;
    try {
      established = await this.#handle.establishProjection({ signal });
    } finally {
      if (this.#establishmentAbort === controller) {
        this.#establishing = false;
      }
    }
    if (this.#handleReplacementRequired) {
      throw new Error("conversation_actor_handle_replacement_required");
    }
    // The established handle buffers the capture-to-subscription gap. Validate
    // capabilities before replacing either the private or browser projection.
    const backendCapabilities = await this.#handle.backendCapabilities();
    if (this.#handleReplacementRequired) {
      throw new Error("conversation_actor_handle_replacement_required");
    }
    // A bounded attempt must finish its reads before installing any authority.
    // Ordinary captures subscribe before usage so events retain their receipt order.
    const reconnectUsage = cancelReconnect ? await this.#handle.usage() : undefined;
    signal.throwIfAborted();
    assertTurnThroughputSupported(
      backendCapabilities,
      Object.values(established.snapshot.turnsById),
    );
    // Each established handle projection replays its authoritative pending
    // interactions. Retire the previous view before accepting that replay.
    this.#pendingInteractions.clear();
    const previouslyActiveTurnIds = new Set(
      this.#projector.backendTurns()
        .filter((turn) => turn.status === "in_progress")
        .map((turn) => turn.backendTurnId),
    );
    // Freeze the last accepted timeline onto #snapshotState before replacing the
    // projector generation so synchronous observers reading during the usage()
    // await never fall back to a stale pre-delta snapshot.
    this.#materializeSnapshotState();
    const timeline = this.#projector.replace(
      established.snapshot,
      established.handleSequence,
    );
    this.#providerReplyHasEarlierHistory = backendCapabilities.supportsHistory && established.history.operational && !!established.history.previousCursor;
    if (timeline.runState === "disconnected") this.#providerReplyAuthorityRevision += 1;
    // A snapshot can establish that a turn ended during a gap without replaying
    // its terminal event. Retain opening evidence only for still-running turns.
    for (const [id, opening] of this.#progressOpenings) {
      if (established.snapshot.turnsById[opening.turnId]?.status !== "in_progress") this.#progressOpenings.delete(id);
    }
    this.#earlyReply?.settleInactiveProgress(this.#projector);
    this.#projectionRecoveryRequired = false;
    this.#coalescer.reset(timeline);
    this.#unsubscribeProjection = this.#subscribeEstablished(
      established,
      epoch,
      providerReplyGapRevision,
    );
    const state = {
      timeline,
      backendCapabilities,
      usage: reconnectUsage ?? await this.#handle.usage(),
      history:
        backendCapabilities.supportsHistory && established.history.operational
          ? {
              operational: true as const,
              ...(established.history.previousCursor
                ? { previousCursor: established.history.previousCursor }
                : {}),
            }
          : { operational: false as const },
    };
    // Settlement facts change together with the retained snapshot, never
    // across the usage read, so input observers cannot see a mixed state.
    if (timeline.runState === "idle" || timeline.runState === "failed") {
      this.#awaitingAuthoritativeIdle = undefined;
    }
    const observationInterrupted = this.#completionBaselineGapRevision !== this.#completionObservationGapRevision;
    const recoveredCompletionTurnIds = new Set(established.recoveredCompletionTurnIds);
    this.#recoveredProviderReplyTurns = recoveredCompletionTurnIds;
    for (const turn of this.#projector.backendTurns()) {
      if (this.#replacingProjection && turn.status !== "in_progress" && previouslyActiveTurnIds.has(turn.backendTurnId)) {
        this.#rememberCompletionProvenance(
          `${turn.backendTurnId}:${turn.status}`,
          observationInterrupted || recoveredCompletionTurnIds.has(turn.backendTurnId) ? "recovered" : "live",
        );
      }
    }
    // A successful baseline covers only gaps known when capture began. A raw
    // gap arriving during any awaited establishment work remains fenced.
    this.#earlyReplyBaselineRevision = earlyReplyGapRevision;
    this.#completionBaselineGapRevision = completionGapRevision;
    this.#snapshotState = state;
    this.#snapshotTimelineDirty = false;
    this.#inventoryTurnId = this.currentInventoryTurn();
    this.#publish({ type: "projection_replaced", state });
    this.#publishSnapshotSubmissions();
    this.#publishSnapshotCompletions();
    // An explicit reopen can restore the observer while a background retry waits.
    // A newer connection announced during this capture still needs its own baseline.
    if (cancelReconnect === this.#cancelReconnectRecovery) cancelReconnect?.();
    if (this.#completionBaselineGapRevision !== this.#completionObservationGapRevision) {
      this.#queueCompletionGapRecovery();
    }
  }

  #queueCompletionGapRecovery(): void {
    if (this.#closing || this.#closed || this.#completionGapRecoveryQueued) return;
    this.#completionGapRecoveryQueued = true;
    // Let already queued events retain receipt order before taking a new
    // baseline. A raw gap covered by capture may never be redelivered.
    void this.#mailbox.enqueue(async () => {
      try {
        if (this.#closing || this.#closed || this.#handleReplacementRequired ||
            this.#completionBaselineGapRevision === this.#completionObservationGapRevision) return;
        await this.#recoverProjection();
        // Bound automatic work to one pass. Another voice-observation gap
        // keeps completions recovered until the next natural establishment;
        // it does not invalidate a successfully established projection.
      } finally {
        this.#completionGapRecoveryQueued = false;
      }
    }).catch(() => {
      // Recovery failure is reported by the actor's existing authority state.
    });
  }

  #progressOpening(event: BackendConversationEvent): number | undefined {
    if (!this.#readProgressParkRevision) return;
    if (event.type !== "item_started" && event.type !== "item_completed" && event.type !== "item_updated") return;
    const item = event.item;
    if (item.semanticKind !== "assistant_message") return;
    const opening = this.#progressOpenings.get(item.backendItemId);
    if (opening?.turnId === item.backendTurnId) return opening.revision;
    // Bound a pathological unfinished turn. An unknown opening cannot authorize speech.
    if (this.#progressOpenings.size >= MAXIMUM_NORMALIZED_TIMELINE_ITEMS) return;
    let revision: number | undefined;
    try {
      const current = this.#readProgressParkRevision();
      // A new live start, or a complete item introduced atomically by its backend,
      // establishes the opening. A lone delayed update or hydrated item needs
      // independent proof from a root submission prepared after the last park.
      const newItem = event.type !== "item_updated" && !this.#projector.itemForBackendId(item.backendItemId);
      if (current === 0 || newItem) revision = current;
    } catch { /* A voice read must never affect the provider conversation. */ }
    this.#progressOpenings.set(item.backendItemId, {turnId: item.backendTurnId, revision});
    return revision;
  }

  #providerReplyDiagnostic(backendTurnId: string, reason: "unsupported" | "authority_lost" | "duplicate" | "reply_mismatch" | "qualified"): void {
    if (!deliveryDiagnosticsEnabled()) return;
    recordProviderReplyDiagnostic(this.#handle.binding.applicationThreadId, this.#projector.durableTurnId(backendTurnId), reason, "actor");
  }

  #noteProviderReplyBoundary(event: BackendConversationEvent): void {
    if (event.type === "run_state_changed" && event.state === "disconnected") this.#providerReplyAuthorityRevision += 1;
    if (event.type !== "resnapshot_required") return;
    // A generic history refresh abandons unfinished joins. An already proved
    // reply survives until we lose this observer or see contrary source facts.
    if (event.reason !== "history_changed" || !event.providerStartedReply) this.#providerReplyGapRevision += 1;
    if (event.reason !== "history_changed" && event.reason !== "persistence_pending") this.#providerReplyAuthorityRevision += 1;
  }

  #captureProviderReply(event: BackendConversationEvent): CapturedProviderReply | undefined {
    const proof = event.type === "turn_completed" && event.turn.status === "completed" && !event.completionProvenance &&
      event.providerStartedReply?.backendTurnId === event.turn.backendTurnId ? event.providerStartedReply :
      event.type === "resnapshot_required" && event.reason === "history_changed" ? event.providerStartedReply : undefined;
    if (!proof) return;
    if (this.#handle.supportsProviderStartedReplies !== true) {
      this.#providerReplyDiagnostic(proof.backendTurnId, "unsupported");
      return;
    }
    if (this.readOnly || !this.#captureProviderReplyContext || this.#handleReplacementRequired || this.#projectionRecoveryRequired) return;
    const observedAt = Date.now();
    const deadline = performance.now() + 30_000;
    try {
      const context = this.#captureProviderReplyContext();
      const authorityRevision = this.#providerReplyAuthorityRevision;
      if (context) return {
        proof: { backendTurnId: proof.backendTurnId, backendItemIds: [...proof.backendItemIds], launchBackendTurnIds: [...proof.launchBackendTurnIds] },
        context: { ...context, isCurrent: () => authorityRevision === this.#providerReplyAuthorityRevision && context.isCurrent?.() !== false },
        observedAt, deadline, gapRevision: this.#providerReplyGapRevision,
      };
    } catch { /* Notification evidence cannot affect the native event rail. */ }
    return undefined;
  }

  #publishProviderReply(capture: CapturedProviderReply, corrected: boolean): void {
    const { proof, context } = capture;
    const state = this.#materializeSnapshotState();
    if (!state || this.#closed || this.#closing || this.#handleReplacementRequired ||
        this.#projectionRecoveryRequired || context.isCurrent?.() === false ||
        (corrected && (this.#providerReplyGapRevision !== capture.gapRevision || performance.now() > capture.deadline)) ||
        this.#recoveredProviderReplyTurns?.has(proof.backendTurnId)) {
      this.#providerReplyDiagnostic(proof.backendTurnId, "authority_lost");
      return;
    }
    if (this.#observedProviderReplies.has(proof.backendTurnId)) {
      this.#providerReplyDiagnostic(proof.backendTurnId, "duplicate");
      return;
    }
    const observation = projectProviderStartedReply(proof, this.#projector, state.timeline, context, capture.observedAt);
    if (!observation) {
      this.#providerReplyDiagnostic(proof.backendTurnId, "reply_mismatch");
      return;
    }
    this.#providerReplyDiagnostic(proof.backendTurnId, "qualified");
    this.#observedProviderReplies.add(proof.backendTurnId);
    if (this.#observedProviderReplies.size > MAXIMUM_REMEMBERED_COMPLETION_PROVENANCES) {
      this.#observedProviderReplies.delete(this.#observedProviderReplies.values().next().value!);
    }
    this.#providerReplyObservations.set(observation, { context, orderedTurnIds: state.timeline.orderedTurnIds });
    this.#publish({ type: "provider_started_reply", observation });
  }

  #subscribeEstablished(
    established: EstablishedBackendProjection,
    epoch: number,
    providerReplyGapRevision: number,
  ): Unsubscribe {
    let nextEarlyReplySequence: number | undefined = established.handleSequence + 1;
    let correctedEpoch: number | undefined;
    return established.subscribeFromNext((event) => {
      if (this.#closing || this.#closed) return;
      // Only the contiguous rail can settle a reply before a subsequently reported gap.
      nextEarlyReplySequence = event.handleSequence === nextEarlyReplySequence ? event.handleSequence + 1 : undefined;
      if (epoch === this.#establishmentEpoch) {
        this.#noteProviderReplyBoundary(event.event);
        if (nextEarlyReplySequence === undefined) {
          this.#providerReplyGapRevision += 1;
          this.#providerReplyAuthorityRevision += 1;
        }
      }
      const capturedReply = nextEarlyReplySequence !== undefined && epoch === this.#establishmentEpoch &&
        providerReplyGapRevision === this.#providerReplyGapRevision
        ? this.#captureProviderReply(event.event) : undefined;
      const progressParkRevision = epoch === this.#establishmentEpoch ? this.#progressOpening(event.event) : undefined;
      const earlyReplyGapRevision = this.#earlyReplyGapRevision;
      if (nextEarlyReplySequence !== undefined && epoch === this.#establishmentEpoch &&
          earlyReplyGapRevision === this.#earlyReplyBaselineRevision) {
        this.#earlyReply?.noteOrderedSettlement(event.event);
      }
      if (epoch === this.#establishmentEpoch && event.event.type === "resnapshot_required") {
        this.noteEarlyReplyObservationGap();
      }
      if (epoch === this.#establishmentEpoch && event.event.type === "resnapshot_required" &&
          interruptsCompletionObservation(event.event.reason)) {
        // Latch before enqueueing so an awaited establishment cannot miss a
        // gap reported only on the sequenced rail.
        this.#completionObservationGapRevision += 1;
      }
      // A later gap must not retroactively reclassify an earlier queued event.
      const completionGapRevision = this.#completionObservationGapRevision;
      void this.#mailbox
        .enqueue(async () => {
          if (epoch !== this.#establishmentEpoch) {
            // A single ownership correction may already cover consecutive, fully
            // witnessed terminals delivered on this rail before its mailbox drained.
            const baseline = capturedReply && established.snapshot.turnsById[capturedReply.proof.backendTurnId];
            if (capturedReply && (!baseline || baseline.status === "in_progress") &&
                correctedEpoch === this.#establishmentEpoch && this.#completionBaselineGapRevision === completionGapRevision) {
              this.#publishProviderReply(capturedReply, true);
            }
            this.#forwardRetiredRailResolution(event.event);
            return;
          }
          const nativeEvent = event.event;
          if (nativeEvent.type === "turn_completed" && nativeEvent.turn.status !== "in_progress" &&
              nativeEvent.completionProvenance === "recovered") {
            this.#rememberCompletionProvenance(
              `${nativeEvent.turn.backendTurnId}:${nativeEvent.turn.status}`,
              "recovered",
            );
          }
          const throughputSupported = nativeEvent.type === "capabilities_changed"
            ? supportsTurnThroughput(nativeEvent.capabilities, this.#projector.backendTurns())
            : nativeEvent.type === "turn_started" || nativeEvent.type === "turn_updated" || nativeEvent.type === "turn_completed"
              ? supportsTurnThroughput(this.#snapshotState?.backendCapabilities, [nativeEvent.turn])
              : true;
          if (!throughputSupported) {
            await this.#recoverProjection();
            return;
          }
          const projectionGeneration = this.#projector.generation;
          const priorCompletionStatus = nativeEvent.type === "turn_completed"
            ? this.#projector.backendTurns().find((turn) => turn.backendTurnId === nativeEvent.turn.backendTurnId)?.status
            : undefined;
          const newSpeechStart = nativeEvent.type === "item_started" && !!nativeEvent.liveSpeechStart &&
            !this.#projector.itemForBackendId(nativeEvent.item.backendItemId);
          const priorReplyStatus = capturedReply && this.#projector.backendTurnById(capturedReply.proof.backendTurnId)?.status;
          const application = this.#projector.apply(event);
          await this.#applyProjection(application);
          if (capturedReply && (priorReplyStatus === undefined || priorReplyStatus === "in_progress") &&
              this.#completionBaselineGapRevision === completionGapRevision) {
            // Only the explicitly witnessed ownership correction can complete its
            // join against a replacement. A retry or an unrelated rebuild loses it.
            const corrected = nativeEvent.type === "resnapshot_required" && application.kind === "resnapshot_required" &&
              application.reason === "history_changed" && this.#establishmentEpoch === epoch + 1;
            if (corrected) correctedEpoch = this.#establishmentEpoch;
            const applied = application.kind === "events" && this.#projector.generation === projectionGeneration;
            if (corrected || applied) this.#publishProviderReply(capturedReply, corrected);
          }
          if (application.kind === "resnapshot_required" || this.#projector.generation !== projectionGeneration) {
            // The replacement snapshot is the sole authority after a rejected
            // event, including coalescer recovery. Snapshot replay publishes any submission/completion that
            // actually survived recovery.
            return;
          }
          if ((nativeEvent.type === "turn_updated" || nativeEvent.type === "turn_completed") && nativeEvent.turn.status !== "in_progress") {
            // A sequenced native terminal record establishes the end even if
            // endedBy is absent. An item or publication can also upsert a
            // projected turn, so those updates cannot stand in for this record.
            try { this.#onTerminalTurn?.(this.#projector.durableTurnId(nativeEvent.turn.backendTurnId), nativeEvent.turn.status); }
            catch { /* A passive inventory observer cannot affect provider work. */ }
            for (const [id, opening] of this.#progressOpenings) {
              if (opening.turnId === nativeEvent.turn.backendTurnId) this.#progressOpenings.delete(id);
            }
          }
          let progress: Extract<ConversationActorEvent, { type: "live_progress" }> | undefined;
          if ((nativeEvent.type === "item_completed" || nativeEvent.type === "item_updated") && nativeEvent.liveProgress &&
              nativeEvent.item.semanticKind === "assistant_message" && nativeEvent.item.status === "completed" &&
              (nativeEvent.item.responsePhase === "provisional" || nativeEvent.item.responsePhase === "partial") && nativeEvent.item.markdown.text.trim()) {
            const item = this.#projector.itemForBackendId(nativeEvent.item.backendItemId);
            const backendTurn = this.#projector.backendTurns().find(turn => turn.backendTurnId === nativeEvent.item.backendTurnId);
            if (item && backendTurn?.status === "in_progress" && backendTurn.completionCorrelations?.length &&
                this.#projector.activeTurnId === item.turnId && this.#projector.runState === "running") {
              progress = { type: "live_progress", applicationTurnId: item.turnId, applicationItemId: this.#projector.durableItemId(nativeEvent.item),
                ...(nativeEvent.item.responsePhase === "provisional" && progressParkRevision !== undefined ? {progressParkRevision} : {}),
                backendCorrelations: backendTurn.completionCorrelations, phase: nativeEvent.item.responsePhase, text: boundText(nativeEvent.item.markdown.text, MAX_LIVE_PROGRESS_BYTES) };
            }
          }
          const activeTurnId = this.#snapshotState ? this.#liveActiveTurnId(this.#snapshotState) : undefined;
          this.#earlyReply?.accept(nativeEvent, this.#projector, activeTurnId,
            this.#snapshotState?.backendCapabilities.liveSpeechStarts,
            !this.#closing && !this.#handleReplacementRequired && this.#earlyReplyBaselineRevision === this.#earlyReplyGapRevision,
            !this.#closing && earlyReplyGapRevision === this.#earlyReplyBaselineRevision, newSpeechStart, progress?.phase === "provisional", progressParkRevision);
          if (progress) this.#publish(progress);
          if (
            event.event.type === "turn_started" ||
            event.event.type === "turn_updated" ||
            event.event.type === "turn_completed"
          ) {
            for (const backendCorrelation of event.event.turn
              .completionCorrelations ?? []) {
              this.#publish({
                type: "authoritative_submission",
                backendCorrelation,
                backendTurnId: event.event.turn.backendTurnId,
              });
            }
          }
          if (event.event.type === "turn_completed") {
            if (event.event.turn.status === "in_progress") return;
            const completionIdentity = `${event.event.turn.backendTurnId}:${event.event.turn.status}`;
            if (priorCompletionStatus === undefined || priorCompletionStatus === "in_progress") {
              this.#rememberCompletionProvenance(
                completionIdentity,
                this.#completionBaselineGapRevision === completionGapRevision ? "live" : "recovered",
              );
            }
            const completion = projectedCompletion(this.#projector, event.event.turn.backendTurnId);
            const submittedCorrelations = event.event.turn.completionCorrelations;
            const provenance = this.#completionProvenance(completionIdentity);
            if (!submittedCorrelations?.length && provenance === "live" &&
                !this.#claimUnsubmittedCompletion(completionIdentity)) return;
            const correlations = Object.freeze(submittedCorrelations?.length ? [...submittedCorrelations] : [event.event.turn.backendTurnId]);
            for (const backendCorrelation of correlations) {
              this.#publish({
                type: "authoritative_completion",
                backendCorrelation,
                backendCorrelations: correlations,
                backendTurnId: event.event.turn.backendTurnId,
                applicationTurnId: completion.applicationTurnId,
                completionIdentity,
                provenance,
                outcome: event.event.turn.status,
                result: completion.result,
                classifiedResult: completion.classifiedResult,
                ...turnTimes(event.event.turn),
              });
            }
          }
        })
        .catch(() => {
          // A failed actor operation is surfaced by the next authoritative
          // request. Driver callbacks must never create unhandled rejections.
        });
    });
  }

  /**
   * A replacement captures only after its predecessor rail is retired, so its
   * replay omits an interaction that rail already resolved. Resolution can only
   * remove a request, so forward it instead of leaving the broker's copy
   * pending forever.
   */
  #forwardRetiredRailResolution(event: BackendConversationEvent): void {
    if (event.type !== "interaction_resolved") return;
    this.#pendingInteractions.delete(event.backendInteractionId);
    this.#publish({
      type: "backend_event",
      generation: this.#projector.generation,
      event,
    });
  }

  #rememberCompletionProvenance(completionIdentity: string, provenance: "live" | "recovered"): void {
    if (this.#completionProvenances.has(completionIdentity)) return;
    this.#completionProvenances.set(completionIdentity, provenance);
    if (this.#completionProvenances.size > MAXIMUM_REMEMBERED_COMPLETION_PROVENANCES) {
      const oldest = this.#completionProvenances.keys().next().value;
      if (oldest !== undefined) this.#completionProvenances.delete(oldest);
    }
  }

  #completionProvenance(completionIdentity: string): "live" | "recovered" {
    return this.#completionProvenances.get(completionIdentity) ?? "recovered";
  }

  #claimUnsubmittedCompletion(completionIdentity: string): boolean {
    if (this.#publishedUnsubmittedCompletions.has(completionIdentity)) return false;
    this.#publishedUnsubmittedCompletions.add(completionIdentity);
    if (this.#publishedUnsubmittedCompletions.size > MAXIMUM_REMEMBERED_COMPLETION_PROVENANCES) {
      this.#publishedUnsubmittedCompletions.delete(this.#publishedUnsubmittedCompletions.values().next().value!);
    }
    return true;
  }

  #publishSnapshotCompletions(listener?: ConversationActorListener, acceptedCorrelations?: ReadonlySet<string>): void {
    let timeline: ProjectedConversationTimeline | undefined;
    for (const backendTurn of this.#projector.backendTurns()) {
      if (
        (backendTurn.status !== "completed" &&
          backendTurn.status !== "interrupted" &&
          backendTurn.status !== "failed")
      ) {
        continue;
      }
      if (acceptedCorrelations && !backendTurn.completionCorrelations?.some(id => acceptedCorrelations.has(id))) continue;
      const completionIdentity = `${backendTurn.backendTurnId}:${backendTurn.status}`;
      const provenance = this.#completionProvenance(completionIdentity);
      // A same-owner replacement can be the first terminal evidence after a
      // live error invalidates the projection. Preserve that transition even
      // for autonomous work, without turning imported history into new work.
      if (!backendTurn.completionCorrelations?.length &&
          (provenance !== "live" || !this.#claimUnsubmittedCompletion(completionIdentity))) continue;
      const correlations = Object.freeze(backendTurn.completionCorrelations?.length
        ? [...backendTurn.completionCorrelations] : [backendTurn.backendTurnId]);
      timeline ??= this.#projector.timeline();
      const completion = projectedCompletion(this.#projector, backendTurn.backendTurnId, timeline);
      for (const backendCorrelation of correlations) {
        if (acceptedCorrelations && !acceptedCorrelations.has(backendCorrelation)) continue;
        const event: ConversationActorEvent = {
          type: "authoritative_completion",
          backendCorrelation,
          backendCorrelations: correlations,
          backendTurnId: backendTurn.backendTurnId,
          applicationTurnId: completion.applicationTurnId,
          completionIdentity,
          provenance,
          outcome: backendTurn.status,
          result: completion.result,
          classifiedResult: completion.classifiedResult,
          ...turnTimes(backendTurn),
        };
        if (listener) {
          listener(event);
        } else {
          this.#publish(event);
        }
      }
    }
  }

  #publishSnapshotSubmissions(listener?: ConversationActorListener): void {
    for (const backendTurn of this.#projector.backendTurns()) {
      for (const backendCorrelation of backendTurn.completionCorrelations ??
        []) {
        const event: ConversationActorEvent = {
          type: "authoritative_submission",
          backendCorrelation,
          backendTurnId: backendTurn.backendTurnId,
        };
        if (listener) listener(event);
        else this.#publish(event);
      }
    }
  }

  async #applyProjection(application: ProjectionApplication): Promise<void> {
    if (application.kind === "resnapshot_required") {
      // Preserve the last accepted cut before recovery awaits the provider.
      this.#materializeSnapshotState();
      if (interruptsCompletionObservation(application.reason)) {
        this.#completionObservationGapRevision += 1;
      }
      await this.#recoverProjection();
      return;
    }
    const generation = this.#projector.generation;
    if (application.kind === "events") {
      const runStateChanged = application.events.some(
        (event) => event.type === "run_state",
      );
      if (this.#snapshotState) {
        this.#snapshotTimelineDirty = true;
      }
      const inventoryTurnId = this.currentInventoryTurn();
      const inventoryTurnChanged = this.#inventoryTurnId !== inventoryTurnId;
      this.#inventoryTurnId = inventoryTurnId;
      const outputs: ProjectionCoalescerOutput[] = [];
      this.#synchronousCoalescerOutputs = outputs;
      try {
        for (const event of application.events) {
          if (
            event.type === "item_upsert" &&
            event.item.kind === "assistant_message" &&
            event.item.nonblockingQuestions &&
            this.#snapshotState?.backendCapabilities.nonblockingQuestions
          ) {
            this.#publish({
              type: "nonblocking_questions",
              turnId: event.item.turnId,
              sourceItemId: event.item.nonblockingQuestions.sourceItemId,
              payload: { questions: event.item.nonblockingQuestions.questions },
            });
          }
          this.#coalescer.accept(this.#withTurnForkCapability(event));
          if (
            event.type === "run_state" &&
            (event.state === "idle" || event.state === "failed")
          ) {
            this.#awaitingAuthoritativeIdle = undefined;
          }
        }
        if (runStateChanged && this.#snapshotState) {
          this.#coalescer.accept({
            type: "fork_source_state_changed",
            generation,
            forkSource: projectedThreadForkSourceCapability({
              branching: this.#snapshotState.backendCapabilities.branching,
              sourceRunState: this.#projector.runState,
            }),
          });
        }
      } finally {
        this.#synchronousCoalescerOutputs = undefined;
      }
      if (outputs.every(output => output.kind === "event")) {
        const events = outputs.map(output => output.event).filter(event => event.generation === this.#projector.generation);
        if (events.length > 0) this.#publish({ type: "projection_events", generation, events });
      } else {
        for (const output of outputs) await this.#applyCoalescerOutput(output);
      }
      // A held prompt can keep the run state running when its foreground settles.
      if (runStateChanged || inventoryTurnChanged) this.publishOperationAvailabilityChanged();
      return;
    }
    if (application.event.type === "interaction_opened") {
      this.#pendingInteractions.set(application.event.interaction.backendInteractionId, application.event);
    } else if (application.event.type === "interaction_resolved") {
      this.#pendingInteractions.delete(application.event.backendInteractionId);
    }
    if (this.#snapshotState) {
      if (application.event.type === "capabilities_changed") {
        this.#snapshotState = {
          ...this.#snapshotState,
          backendCapabilities: application.event.capabilities,
        };
        this.#publish({
          type: "projection_events",
          generation,
          events: [
            {
              type: "fork_source_state_changed",
              generation,
              forkSource: projectedThreadForkSourceCapability({
                branching: application.event.capabilities.branching,
                sourceRunState: this.#projector.runState,
              }),
            },
          ],
        });
        // Browser capabilities are a composition of backend and
        // application-owned state. Forward the backend capability change so
        // the bridge can publish one targeted application document from this
        // exact actor generation.
        this.#publish({
          type: "backend_event",
          generation,
          event: application.event,
        });
        return;
      } else if (application.event.type === "usage_changed") {
        this.#snapshotState = {
          ...this.#snapshotState,
          usage: application.event.usage,
        };
      }
    }
    this.#publish({
      type: "backend_event",
      generation,
      event: application.event,
    });
  }

  #withTurnForkCapability(event: ProjectedThreadEvent): ActorThreadEvent {
    if (event.type !== "turn_upsert") return event;
    const branching = this.#snapshotState?.backendCapabilities.branching;
    if (!branching) {
      throw new Error("conversation_actor_branching_capability_unavailable");
    }
    return {
      ...event,
      fork: projectedTurnForkCapability({
        turn: { ...event.turn, revision: this.#projector.sourceTurnRevision(event.turn.id) },
        itemsById: {},
        branching,
        sourceRunState: this.#projector.runState,
      }),
    };
  }

  #enqueueCoalescerOutput(output: ProjectionCoalescerOutput): void {
    if (this.#closing || this.#closed) return;
    if (this.#synchronousCoalescerOutputs) {
      this.#synchronousCoalescerOutputs.push(output);
      return;
    }
    void this.#mailbox
      .enqueue(() => this.#applyCoalescerOutput(output))
      .catch(() => {
        // The actor will be re-established or closed by its owner.
      });
  }

  async #applyCoalescerOutput(
    output: ProjectionCoalescerOutput,
  ): Promise<void> {
    const outputGeneration =
      output.kind === "event" ? output.event.generation : output.generation;
    if (outputGeneration !== this.#projector.generation) return;
    if (output.kind === "resnapshot_required") {
      await this.#recoverProjection();
      return;
    }
    this.#publish({
      type: "projection_events",
      generation: output.event.generation,
      events: [output.event],
    });
  }

  #observeProjectionReconnect(): void {
    const lifetime = this.#handle.projectionReconnectLifetime;
    if (!lifetime || lifetime.aborted || lifetime === this.#lastProjectionReconnect) return;
    this.#lastProjectionReconnect = lifetime;
    this.#cancelReconnectRecovery?.();
    if (this.#closing || this.#closed || this.#handleReplacementRequired || this.readOnly || !this.#snapshotState) return;
    if (!this.#awaitingAuthoritativeIdle && !this.#projector.backendTurns().some(
      turn => turn.status === "in_progress" && turn.completionCorrelations?.length,
    )) return;

    // The raw listener stays installed when the sequenced observer is detached.
    // Only this connection owns these attempts, including any wait in the mailbox.
    this.#projectionRecoveryRequired = true;
    this.#establishmentAbort?.abort();
    this.#earlyReply?.withdrawAuthority();
    const controller = new AbortController();
    const deadlineAt = Date.now() + RECONNECT_RECOVERY_DEADLINE_MS;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let nextDelay = 0;
    const deadlineError = () => new Error("Conversation reconnect recovery exceeded its two-minute deadline.");
    const cancel = () => {
      clearTimeout(retry);
      clearTimeout(deadline);
      lifetime.removeEventListener("abort", cancel);
      if (this.#cancelReconnectRecovery === cancel) this.#cancelReconnectRecovery = undefined;
      controller.abort();
    };
    const fail = (error: unknown) => {
      if (controller.signal.aborted) return;
      cancel();
      this.#publishProjectionRecoveryFailure();
      reportBackgroundError(`Reconnect recovery for thread ${this.#handle.binding.applicationThreadId}`)(error);
    };
    const attempt = () => {
      void this.#mailbox.enqueue(async () => {
        if (controller.signal.aborted) return;
        if (Date.now() >= deadlineAt) return fail(deadlineError());
        try {
          await this.#establishProjection(controller.signal);
        } catch (error) {
          if (controller.signal.aborted) return;
          this.#projectionRecoveryRequired = true;
          this.#providerReplyAuthorityRevision += 1;
          const delay = RECONNECT_RETRY_DELAYS_MS[nextDelay++];
          if (delay === undefined || !(error instanceof BackendError) || !error.retryable || error.projectionRecovery === "futile") {
            return fail(error);
          }
          retry = setTimeout(attempt, delay);
          retry.unref();
        }
      }).catch(fail);
    };
    const deadline = setTimeout(() => fail(deadlineError()), RECONNECT_RECOVERY_DEADLINE_MS);
    deadline.unref();
    this.#cancelReconnectRecovery = cancel;
    lifetime.addEventListener("abort", cancel, { once: true });
    attempt();
  }

  async #recoverProjection(explicit = false): Promise<void> {
    // The matching raw reconnect gap already queued a single bounded replacement.
    if (this.#cancelReconnectRecovery && !explicit) return;
    // End early offers. A qualifying progress event can still arrive on the replacement projection.
    this.#earlyReply?.withdrawAuthority();
    if (this.#handleReplacementRequired) {
      this.#failProjectionRecovery(
        new Error("conversation_actor_handle_replacement_required"),
      );
    }
    let failure: unknown;
    // Only a current snapshot is retained as pending authority; recovery after
    // a failed replacement is new authority, not the continuation of the old one.
    this.#replacingProjection = this.#snapshotState !== undefined && !this.#projectionRecoveryRequired;
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await this.#establishProjection();
          return;
        } catch (error) {
          // A raw reconnect can supersede an older capture while its read is in flight.
          if (this.#cancelReconnectRecovery && !explicit) return;
          failure = error;
          this.#providerReplyAuthorityRevision += 1;
          if (this.#closing || this.#closed) throw error;
          // Retrying a fixed provider limit cannot repair the projection and may
          // repeat an expensive history acquisition. Preserve the backend's proof.
          if (error instanceof BackendError && error.projectionRecovery === "futile") break;
          await Promise.resolve();
        }
      }
      this.#failProjectionRecovery(failure);
    } finally {
      this.#replacingProjection = false;
    }
  }

  #failProjectionRecovery(failure: unknown): never {
    if (!this.#projectionRecoveryRequired) this.#publishProjectionRecoveryFailure();
    throw failure;
  }

  #publishProjectionRecoveryFailure(): void {
    // Observers of the failure notice must already see the stale boundary.
    this.#projectionRecoveryRequired = true;
    this.#projectionRecoveryFailureSequence += 1;
    this.#publish({
      type: "backend_event",
      generation: this.#projector.generation,
      event: {
        type: "notice",
        notice: {
          id: `projection-recovery-failed-${this.#projectionRecoveryFailureSequence}`,
          tone: "error",
          message: { text: "Conversation synchronization failed. Reopen the thread to retry." },
          createdAt: new Date().toISOString(),
        },
      },
    });
  }

  #runStartingMutation<T>(
    operation: () => Promise<T>,
    { recipientSubmitId, submitId, assertReady }: {
      readonly recipientSubmitId?: string;
      readonly submitId?: string;
      readonly assertReady?: () => void;
    } = {},
  ): Promise<T> {
    if (this.readOnly) {
      return Promise.reject(new BackendError({ category: "invalid_state", retryable: false,
        crossedSubmissionBoundary: false, backendCode: "conversation_history_read_only",
        safeMessage: "Archived conversation history is read-only. Restore the thread before starting work." }));
    }
    this.#abortHistoryReads("conversation_actor_history_preempted_by_mutation");
    return this.#enqueue(async () => {
      assertReady?.();
      this.#awaitingAuthoritativeIdle = { recipientSubmitId, submitId };
      this.#notifyInputStateChanged();
      try {
        return await operation();
      } catch (error) {
        // An unknown outcome keeps settlement fenced and withdraws this Submit's identity.
        if (error instanceof BackendError && !error.crossedSubmissionBoundary) {
          this.#awaitingAuthoritativeIdle = undefined;
          this.#notifyInputStateChanged();
        } else if (this.#awaitingAuthoritativeIdle?.submitId) {
          this.#awaitingAuthoritativeIdle = { uncertainSubmitId: this.#awaitingAuthoritativeIdle.submitId };
          this.#notifyInputStateChanged();
        }
        throw error;
      }
    });
  }

  #abortHistoryReads(reason: string): void {
    for (const cancellation of this.#historyAborts) {
      cancellation.abort(new Error(reason));
    }
  }

  #prepareDeliveryInput(input: ApplicationSubmitTurnInput): SubmitTurnInput;
  #prepareDeliveryInput(input: ApplicationSteerTurnInput): SteerTurnInput;
  #prepareDeliveryInput(
    input: ApplicationSubmitTurnInput | ApplicationSteerTurnInput,
  ): SubmitTurnInput | SteerTurnInput {
    if (!this.#persistDeliveryInputSnapshot) {
      return "source" in input
        ? backendDeliveryInput(input)
        : backendDeliveryInput(input);
    }
    try {
      const deliveryInput =
        "source" in input
          ? backendDeliveryInput(input)
          : backendDeliveryInput(input);
      const attachmentEvidence = input.attachmentEvidence?.resolve() ?? [];
      if (attachmentEvidence.length !== input.attachments.length) {
        throw new Error("canonical_attachment_evidence_unavailable");
      }
      this.#persistDeliveryInputSnapshot({
        ...("source" in input ? {rootSubmit: true as const} : {}),
        applicationOperationId: input.applicationOperationId,
        text: input.text,
        ...(input.hasThreadReferenceBody ? { hasThreadReferenceBody: true } : {}),
        selectedSkillId: input.selectedSkillId ?? null,
        contextExcerpts: input.contextExcerpts,
        taskContexts: input.taskContexts,
        attachments: attachmentEvidence.map(({ sha256, ...descriptor }) => ({
          descriptor,
          sha256,
        })),
        ...(!("inputOrigin" in input) || input.inputOrigin === undefined
          ? {}
          : { origin: input.inputOrigin }),
        createdAt: Date.now(),
      });
      return deliveryInput;
    } catch (error) {
      if (error instanceof BackendError) throw error;
      throw new BackendError(
        {
          category: "invalid_state",
          retryable: false,
          crossedSubmissionBoundary: false,
          safeMessage: "The application delivery input could not be prepared.",
        },
        { cause: error },
      );
    }
  }

  #deliverPreparedInput<R>(
    input: ApplicationSubmitTurnInput,
    deliver: (prepared: SubmitTurnInput) => Promise<R>,
  ): Promise<R>;
  #deliverPreparedInput<R>(
    input: ApplicationSteerTurnInput,
    deliver: (prepared: SteerTurnInput) => Promise<R>,
  ): Promise<R>;
  async #deliverPreparedInput<R>(
    input: ApplicationSubmitTurnInput | ApplicationSteerTurnInput,
    deliver:
      | ((prepared: SubmitTurnInput) => Promise<R>)
      | ((prepared: SteerTurnInput) => Promise<R>),
  ): Promise<R> {
    const prepared =
      "source" in input
        ? this.#prepareDeliveryInput(input)
        : this.#prepareDeliveryInput(input);
    try {
      return await (
        deliver as (prepared: SubmitTurnInput | SteerTurnInput) => Promise<R>
      )(prepared);
    } catch (error) {
      if (error instanceof BackendError && !error.crossedSubmissionBoundary) {
        try {
          this.#removeDeliveryInputSnapshot?.(input.applicationOperationId);
        } catch {
          // Preserve the authoritative provider classification. A tolerable
          // orphan snapshot is safer than breaking Steer-to-queue demotion.
        }
      }
      throw error;
    }
  }

  async #closeResources(failures: unknown[], evicted = false): Promise<void> {
    this.#cancelReconnectRecovery?.();
    this.#earlyReply?.finish("authority_lost");
    if (!this.#executionCloseBegun) {
      this.#executionCloseBegun = true;
    }
    try {
      await this.#drainAuthoritativeObservers?.();
    } catch (error) {
      failures.push(error);
    }
    try {
      this.#unsubscribeProjection?.();
    } catch (error) {
      failures.push(error);
    } finally {
      this.#unsubscribeProjection = undefined;
    }
    try {
      this.#unsubscribeHandleEvents?.();
    } catch (error) {
      failures.push(error);
    } finally {
      this.#unsubscribeHandleEvents = undefined;
    }
    try {
      this.#coalescer.dispose();
    } catch (error) {
      failures.push(error);
    }
    await this.#closeExecutionResources(failures, evicted);
    if (!this.#executionCloseFinished) {
      this.#executionCloseFinished = true;
    }
  }

  async #closeExecutionResources(failures: unknown[], evicted = false, retry = false): Promise<void> {
    if (!this.#handleCloseProven) try {
      if (retry) {
        if (!this.#handle.retryCloseAfterStop) throw new Error("conversation_actor_cleanup_retry_unsupported");
        await this.#handle.retryCloseAfterStop();
      } else {
        await this.#handle.close(evicted ? { reason: "evicted" } : undefined);
      }
      this.#handleCloseProven = true;
    } catch (error) {
      failures.push(error);
    }
    if (!this.#leaseReleaseProven) try {
      await this.#environmentLease?.release();
      this.#leaseReleaseProven = true;
    } catch (error) {
      failures.push(error);
    }
  }

  #publish(event: ConversationActorEvent): void {
    const isNonInputItemDeltaOnly =
      event.type === "projection_events" &&
      event.events.length > 0 &&
      event.events.every(
        (entry) => entry.type === "item_upsert" && entry.item.kind !== "user_message",
      );
    if (!isNonInputItemDeltaOnly) {
      this.#notifyInputStateChanged();
    }
    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch {
        // One browser subscriber cannot poison the conversation actor.
      }
    }
  }

  #notifyInputStateChanged(): void {
    const idle = this.authoritativelySettled && !this.readOnly;
    const becameIdle = idle && !this.#providerWasIdle;
    this.#providerWasIdle = idle;
    if (becameIdle) for (const listener of this.#providerIdleObservers) {
      try { listener(); }
      catch { /* A provider observer cannot invalidate the actor's projection. */ }
    }
    try { this.#onInputStateChanged?.(); }
    catch { /* A passive input observer cannot affect provider work. */ }
  }
}
