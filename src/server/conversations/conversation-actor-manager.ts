import { afterSubmissionAdmission, type EarlyReplySource, type EarlyReplyObservation } from "./early-reply-observation.js";
import { ConversationNativeEffectFence } from "./conversation-native-effect-fence.js";
import { randomUUID } from "node:crypto";
import type { ClassifiedAssistantResult } from "../../shared/protocol/completion-result.js";
import type { NonblockingQuestionsPayload } from "../../shared/protocol/questions.js";
import {
  BackendError,
  type ConversationBackendDriver,
  type ConversationBinding,
  type ConversationControl,
} from "../backends/contracts.js";
import type {
  ExecutionEnvironmentProvider,
  ExecutionScope,
  ValidatedWorkspace,
} from "../execution/contracts.js";
import { callRuntime } from "../runtime/runtime-errors.js";
import { reportBackgroundError } from "../report-background-error.js";
import { withAbort } from "../runtime/with-abort.js";
import type { ComposerAttachmentDeliveryService } from "../composer-attachments/composer-attachment-delivery-service.js";
import { ConversationActor } from "./conversation-actor.js";
import type { ProviderReplyContext, ProviderStartedReplyObservation } from "./provider-started-reply.js";
import { ConversationProjector, confirmedTurnOutcome } from "./conversation-projector.js";
import { historyConversationHandle } from "./history-conversation-handle.js";
import { assertConversationRetentionMilliseconds } from "./conversation-retention-policy.js";
import { assertConversationRuntimeBudget } from "./conversation-runtime-budget-policy.js";
import type { TurnActionOutcome } from "../db/repositories/inventory-repository.js";
import type { DeliveryInputSnapshotRepository } from "../db/repositories/delivery-input-snapshot-repository.js";
import type { BoundedText } from "../../shared/protocol/payload.js";
import type { BackendCapabilityDocument, DriverInteraction } from "../../shared/protocol/backend.js";
import type { ConversationItem, ThreadRunState } from "../../shared/protocol/conversation.js";
import { recordVoiceDiagnostic } from "../diagnostics/voice-diagnostics.js";
import type { ApplicationPublicationAnchor } from "../../shared/protocol/application-publications.js";
import type { ApplicationPublication } from "./application-publication-projection.js";
import { DomainError } from "../domain/errors.js";
import type { CapturedResponseVoiceContext, ResponseVoiceFreshness } from "./response-voice-freshness.js";

export interface AcquireConversationActorInput {
  readonly scope: ExecutionScope;
  readonly binding: ConversationBinding;
  readonly workspace: ValidatedWorkspace;
  readonly opaqueBindingDetail: string;
  readonly driver: ConversationBackendDriver;
  /** Server-derived inventory state selects passive history for archived threads. */
  readonly access?: "execution" | "history";
}

export interface AcquiredConversationActor {
  readonly actor: ConversationActor;
  release(): void;
}

export interface AcquiredConversationControl {
  readonly control: Omit<ConversationControl, "interrupt"> & {
    /** Runs after the native-effect fence admits dispatch, before calling the driver. */
    interrupt(input: Parameters<ConversationControl["interrupt"]>[0], onDispatch?: () => void): Promise<void>;
  };
  release(): void;
}

export interface AcquireConversationActorOptions {
  readonly idleRelease: "retain" | "evict";
}

export type ConversationActorRetirementDisposition =
  | { readonly kind: "idle" }
  | { readonly kind: "archive"; readonly signal?: AbortSignal; readonly observeOwner?: () => void; readonly shouldRetire?: () => boolean }
  /** Allows a disconnected actor to retire once it proves its provider service was replaced. */
  | { readonly kind: "provider_replaced" }
  | { readonly kind: "unprojected_detach"; readonly expectedGeneration: string }
  | {
      readonly kind: "explicit_detach";
      readonly expected: Parameters<ConversationActor["closeIfCurrent"]>[0];
    };

type ConditionalRetirement = "idle" | "archive" | "provider_replaced";

function conditionalRetirement(
  disposition: ConversationActorRetirementDisposition,
): disposition is Extract<ConversationActorRetirementDisposition, { readonly kind: ConditionalRetirement }> {
  return disposition.kind === "idle" || disposition.kind === "archive" || disposition.kind === "provider_replaced";
}

function retirable(actor: ConversationActor, kind: ConditionalRetirement): boolean {
  return kind === "archive" ? actor.canRetireForArchive
    : kind === "provider_replaced" ? actor.canRetireAfterProviderReplacement : actor.canEvict;
}

export class ConversationActorRetirementStaleError extends Error {
  constructor() {
    super("The conversation runtime changed after maintenance preview.");
    this.name = "ConversationActorRetirementStaleError";
  }
}

export interface ConversationRuntimePressureReclamation {
  readonly actorKey: string;
  readonly completion: Promise<void>;
}

export interface ConversationRuntimePressureBoundary {
  readonly actorKey: string;
  readonly idleSince: number;
}

export interface ConversationRuntimeBudgetScope {
  readonly tenantId: string;
  readonly principalId: string;
  readonly executionEnvironmentId: string;
}

export interface ConversationRuntimePressureRequest {
  readonly budgetScope: ConversationRuntimeBudgetScope;
  readonly olderThan?: ConversationRuntimePressureBoundary;
}

export type ConversationRuntimePressureReclaimer = (
  request: ConversationRuntimePressureRequest,
) => ConversationRuntimePressureReclamation | undefined;

type CaptureProviderReplyContext = (scope: ExecutionScope, threadId: string) => ProviderReplyContext;
type ProviderStartedReplyObserver = (scope: ExecutionScope, threadId: string, observation: ProviderStartedReplyObservation) => void;

export type AuthoritativeCompletionObserver = (
  scope: ExecutionScope,
  applicationThreadId: string,
  input: {
    readonly backendCorrelation: string;
    /** One freshly frozen array per actor fan-out, shared by all its callbacks. */
    readonly backendCorrelations: readonly string[];
    readonly backendTurnId: string;
    readonly applicationTurnId: string;
    readonly completionIdentity: string;
    readonly provenance: "live" | "recovered";
    readonly nativeRecovery?: true;
    readonly voiceSubscriberWatermark?: number;
    readonly responseVoice?: ResponseVoiceFreshness;
    readonly outcome: "completed" | "interrupted" | "failed";
    readonly result: BoundedText;
    readonly classifiedResult: ClassifiedAssistantResult | null;
    /** The backend turn's own start and end, when it reports them. */
    readonly startedAt?: string;
    readonly completedAt?: string;
  },
) => void | Promise<void>;

export type SubmissionCorrelationObserver = (
  scope: ExecutionScope,
  applicationThreadId: string,
  input: {
    readonly backendCorrelation: string;
  },
) => void | Promise<void>;

export type LiveProgressObserver = (
  scope: ExecutionScope,
  applicationThreadId: string,
  input: {
    readonly applicationTurnId: string;
    readonly applicationItemId: string;
    readonly phase: "provisional" | "partial";
    readonly backendCorrelations: readonly string[];
    readonly responseVoice?: ResponseVoiceFreshness;
    readonly text: BoundedText;
  },
) => void;

export type ModelFeedbackObserver = (
  scope: ExecutionScope,
  applicationThreadId: string,
  input: { readonly identity: string; readonly automaticRetry: boolean },
) => void;

export interface ConversationInputRuntimeObservation {
  /** Owner plus projection generation; every replacement snapshot changes it. */
  readonly generation: string;
  /** Exclusive owner identity; never reused, and kept across in-place replacement snapshots. */
  readonly ownerGeneration: string;
  readonly authoritative: boolean;
  /** Retained facts while a replacement snapshot is established; authority is pending, not lost. */
  readonly reestablishing: boolean;
  readonly runState: ThreadRunState;
  /** Settlement of the observed facts; never true unless authoritative or reestablishing. */
  readonly settled: boolean;
  readonly activeTurnId?: string;
  readonly sourceTurnId?: string;
  readonly sourceTurnStatus?: string;
  readonly firstInput?: { readonly operationId?: string };
  readonly inputOperationIds?: readonly string[];
  readonly unverifiedInput?: true;
  readonly blockingInteractionIds: readonly string[];
  readonly backendCapabilities: BackendCapabilityDocument;
}

type InputActivityListener = (
  scope: Pick<ExecutionScope, "tenantId" | "principalId">,
  applicationThreadId: string,
) => void;

interface ActorEntry {
  /** A sequenced terminal success may precede the independent idle event. */
  awaitingInventoryIdle?: string;
  readonly applicationThreadId: string;
  readonly access: "execution" | "history";
  readonly nativeEffects: ConversationNativeEffectFence;
  readonly unprojectedGeneration: string;
  promise: Promise<ConversationActor>;
  readonly fingerprint: string;
  readonly budgetScope: ConversationRuntimeBudgetScope;
  readonly creationAbort: AbortController;
  references: number;
  controlReferences: number;
  control?: ConversationControl;
  controlEnded: boolean;
  readonly controlsReleased: Set<() => void>;
  onReferencesReleased?: () => void;
  evictionTimer?: ReturnType<typeof setTimeout>;
  eviction?: Promise<boolean>;
  poisoned?: unknown;
  actor?: ConversationActor;
  established: boolean;
  pendingIdleRelease?: AcquireConversationActorOptions["idleRelease"];
  idleSince?: number;
  pressureSlotClaimed?: boolean;
}

interface ActorMaintenance {
  readonly completion: Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
}

class ConversationActorCreationAbortedError extends Error {
  constructor(options?: ErrorOptions) {
    super("Conversation actor creation was cancelled.", options);
    this.name = "ConversationActorCreationAbortedError";
  }
}

class ConversationActorCreationCleanupError extends AggregateError {
  constructor(errors: readonly unknown[]) {
    super(errors, "Conversation actor creation and cleanup failed.", {
      cause: errors[0],
    });
    this.name = "ConversationActorCreationCleanupError";
  }
}

export class ConversationRuntimeReclamationRaceError extends Error {
  constructor() {
    super("The selected conversation runtime became active.");
    this.name = "ConversationRuntimeReclamationRaceError";
  }
}

export class ConversationActorRetirementBusyError extends Error {
  constructor() {
    super("The conversation actor is not idle.");
    this.name = "ConversationActorRetirementBusyError";
  }
}

export class ConversationActorRetirementUnprovenError extends Error {
  constructor(cause: unknown) {
    super("Conversation actor retirement could not be proven.", { cause });
    this.name = "ConversationActorRetirementUnprovenError";
  }
}

function actorKey(input: AcquireConversationActorInput): string {
  return [
    input.scope.tenantId,
    input.scope.principalId,
    input.binding.applicationThreadId,
  ].join("\0");
}

function scopedActorKey(
  scope: Pick<ExecutionScope, "tenantId" | "principalId">,
  applicationThreadId: string,
): string {
  return [scope.tenantId, scope.principalId, applicationThreadId].join("\0");
}

function actorFingerprint(input: AcquireConversationActorInput): string {
  return JSON.stringify([
    input.binding.backendInstanceId,
    input.binding.connectionProfileId,
    input.binding.executionEnvironmentId,
    input.binding.backendConversationId,
    input.workspace.summary.id,
    input.workspace.canonicalPath,
    input.workspace.authorityRevision,
    input.opaqueBindingDetail,
  ]);
}

function validateScope(input: AcquireConversationActorInput): void {
  if (
    input.binding.tenantId !== input.scope.tenantId ||
    input.binding.ownerPrincipalId !== input.scope.principalId ||
    input.binding.executionEnvironmentId !==
      input.workspace.summary.environmentId
  ) {
    throw new Error("conversation_actor_scope_mismatch");
  }
}

function sameRuntimeBudgetScope(
  left: ConversationRuntimeBudgetScope,
  right: ConversationRuntimeBudgetScope,
): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.principalId === right.principalId &&
    left.executionEnvironmentId === right.executionEnvironmentId
  );
}

function isCompletedModelToolActivity(item: ConversationItem): boolean {
  if (item.status !== "completed") return false;
  switch (item.kind) {
    case "command":
    case "file_read":
    case "file_change":
    case "tool":
    case "mcp":
    case "web_search":
    case "collaboration":
      return true;
    default:
      return false;
  }
}

type BlockingRequestObserver = (scope: ExecutionScope, threadId: string, interaction: DriverInteraction) => void;

type HistoricalQuestionObserver = (
  scope: ExecutionScope,
  threadId: string,
  sourceItemId: string,
) => void;
type NonblockingQuestionObserver = (
  scope: ExecutionScope,
  threadId: string,
  sourceItemId: string,
  payload: NonblockingQuestionsPayload,
  turnId: string,
) => void;

type TurnSettlementObserver = (
  scope: ExecutionScope,
  threadId: string,
  outcomeForTurn: (turnId: string) => TurnActionOutcome | undefined,
) => void;

type LiveProgressSkippedObserver = (scope: ExecutionScope, threadId: string, turnId: string, itemId: string) => void;

type CaptureEarlyReplyObserver = (scope: ExecutionScope, threadId: string, source: EarlyReplySource) => EarlyReplyObservation | null | undefined;

export class ConversationActorManager {
  readonly #captureEarlyReply?: CaptureEarlyReplyObserver;
  readonly #readProgressParkRevision?: (scope: ExecutionScope, threadId: string) => number | undefined;
  readonly #onBlockingRequest?: BlockingRequestObserver;
  readonly #onNonblockingQuestions?: NonblockingQuestionObserver;
  readonly #onHistoricalQuestion?: HistoricalQuestionObserver;
  readonly #environments: ExecutionEnvironmentProvider;
  readonly #attachmentDelivery: ComposerAttachmentDeliveryService;
  readonly #deliveryInputSnapshots?: DeliveryInputSnapshotRepository;
  readonly #applicationPublications?: (scope: ExecutionScope, threadId: string, turnIds: readonly string[]) => readonly ApplicationPublication[];
  readonly #retentionMilliseconds: number;
  readonly #runtimeBudget: number;
  readonly #captureProviderReplyContext?: CaptureProviderReplyContext;
  readonly #onProviderStartedReply?: ProviderStartedReplyObserver;
  readonly #onAuthoritativeCompletion?: AuthoritativeCompletionObserver;
  readonly #captureResponseVoiceContext?: (scope: ExecutionScope, threadId: string, backendCorrelations: readonly string[]) => CapturedResponseVoiceContext;
  readonly #observeTurnSettlement?: TurnSettlementObserver;
  readonly #onControlChanged?: (backendInstanceId: string, threadId: string) => void;
  readonly #onAuthoritativeSubmission?: SubmissionCorrelationObserver;
  readonly #onSteerStatusChanged?: SubmissionCorrelationObserver;
  readonly #onLiveProgress?: LiveProgressObserver;
  readonly #onLiveProgressSkipped?: LiveProgressSkippedObserver;
  readonly #onModelFeedback?: ModelFeedbackObserver;
  readonly #entries = new Map<string, ActorEntry>();
  readonly #inputActivityListeners = new Set<InputActivityListener>();
  readonly #onInventoryTurnChanged?: InputActivityListener;
  readonly #inventoryTurns = new Map<string, string>();
  readonly #maintenance = new Map<string, ActorMaintenance>();
  #pressureReclaimer?: ConversationRuntimePressureReclaimer;
  #closing = false;
  #closePromise?: Promise<void>;

  constructor(input: {
    readonly environments: ExecutionEnvironmentProvider;
    readonly attachmentDelivery: ComposerAttachmentDeliveryService;
    readonly deliveryInputSnapshots?: DeliveryInputSnapshotRepository;
    readonly applicationPublications?: (scope: ExecutionScope, threadId: string, turnIds: readonly string[]) => readonly ApplicationPublication[];
    readonly retentionMilliseconds: number;
    readonly runtimeBudget: number;
    readonly captureProviderReplyContext?: CaptureProviderReplyContext;
    readonly onProviderStartedReply?: ProviderStartedReplyObserver;
    readonly onAuthoritativeCompletion?: AuthoritativeCompletionObserver;
    readonly captureResponseVoiceContext?: (scope: ExecutionScope, threadId: string, backendCorrelations: readonly string[]) => CapturedResponseVoiceContext;
    readonly observeTurnSettlement?: TurnSettlementObserver;
    readonly onInventoryTurnChanged?: InputActivityListener;
    readonly onControlChanged?: (backendInstanceId: string, threadId: string) => void;
    readonly onAuthoritativeSubmission?: SubmissionCorrelationObserver;
    readonly onSteerStatusChanged?: SubmissionCorrelationObserver;
    readonly captureEarlyReply?: CaptureEarlyReplyObserver;
    readonly readProgressParkRevision?: (scope: ExecutionScope, threadId: string) => number | undefined;
    readonly onLiveProgress?: LiveProgressObserver;
    readonly onLiveProgressSkipped?: LiveProgressSkippedObserver;
    readonly onModelFeedback?: ModelFeedbackObserver;
    readonly onBlockingRequest?: BlockingRequestObserver;
    readonly onNonblockingQuestions?: NonblockingQuestionObserver;
    readonly onHistoricalQuestion?: HistoricalQuestionObserver;
  }) {
    this.#environments = input.environments;
    this.#attachmentDelivery = input.attachmentDelivery;
    this.#deliveryInputSnapshots = input.deliveryInputSnapshots;
    this.#applicationPublications = input.applicationPublications;
    this.#onAuthoritativeCompletion = input.onAuthoritativeCompletion;
    this.#captureProviderReplyContext = input.captureProviderReplyContext;
    this.#onProviderStartedReply = input.onProviderStartedReply;
    this.#captureResponseVoiceContext = input.captureResponseVoiceContext;
    this.#observeTurnSettlement = input.observeTurnSettlement;
    this.#onControlChanged = input.onControlChanged;
    this.#onAuthoritativeSubmission = input.onAuthoritativeSubmission;
    this.#onSteerStatusChanged = input.onSteerStatusChanged;
    this.#captureEarlyReply = input.captureEarlyReply;
    this.#readProgressParkRevision = input.readProgressParkRevision;
    this.#onLiveProgress = input.onLiveProgress;
    this.#onLiveProgressSkipped = input.onLiveProgressSkipped;
    this.#onModelFeedback = input.onModelFeedback;
    this.#onBlockingRequest = input.onBlockingRequest;
    this.#onNonblockingQuestions = input.onNonblockingQuestions;
    this.#onHistoricalQuestion = input.onHistoricalQuestion;
    assertConversationRetentionMilliseconds(input.retentionMilliseconds);
    this.#onInventoryTurnChanged = input.onInventoryTurnChanged;
    this.#retentionMilliseconds = input.retentionMilliseconds;
    assertConversationRuntimeBudget(input.runtimeBudget);
    this.#runtimeBudget = input.runtimeBudget;
  }

  bindPressureReclaimer(reclaimer: ConversationRuntimePressureReclaimer): void {
    if (this.#pressureReclaimer) {
      throw new Error("conversation_runtime_pressure_reclaimer_already_bound");
    }
    this.#pressureReclaimer = reclaimer;
  }

  subscribeInputActivity(listener: InputActivityListener): () => void {
    if (this.#closing) return () => {};
    this.#inputActivityListeners.add(listener);
    return () => { this.#inputActivityListeners.delete(listener); };
  }

  /** Exact current-turn lease, captured before file IO and rechecked at publication commit. */
  captureApplicationPublication(
    scope: Pick<ExecutionScope, "tenantId" | "principalId">,
    threadId: string,
  ): { readonly anchor: ApplicationPublicationAnchor; readonly assertCurrent: () => void } {
    const key = scopedActorKey(scope, threadId);
    const entry = this.#entries.get(key);
    const actor = entry?.actor;
    const control = entry?.control;
    const unavailable = () => new DomainError("runtime_unavailable", "Showing an image or publishing a page requires the originating active conversation turn.");
    const capture = () => {
      if (!entry || this.#entries.get(key) !== entry || this.#closing || this.#maintenance.has(key) ||
          entry.actor !== actor || entry.control !== control ||
          entry.access !== "execution" || entry.eviction || entry.poisoned || entry.controlEnded || entry.creationAbort.signal.aborted) {
        throw unavailable();
      }
      const anchor = entry.actor?.captureApplicationPublicationAnchor();
      if (!anchor) throw unavailable();
      return anchor;
    };
    const anchor = capture();
    return Object.freeze({ anchor: Object.freeze(anchor), assertCurrent: () => {
      const current = capture();
      if (current.turnId !== anchor.turnId) throw unavailable();
    } });
  }

  async refreshApplicationPublications(
    scope: Pick<ExecutionScope, "tenantId" | "principalId">,
    threadId: string,
  ): Promise<void> {
    const key = scopedActorKey(scope, threadId);
    const entry = this.#entries.get(key);
    // A committed document is durable even if the viewer/runtime departed.
    if (!entry?.actor || entry.eviction || entry.poisoned || this.#closing || this.#maintenance.has(key)) return;
    await entry.actor.refreshApplicationPublications();
  }

  /** Check the scoped owner without attaching a dormant conversation. */
  hasWorkPreventingSettle(scope: Pick<ExecutionScope, "tenantId" | "principalId">, threadId: string): boolean {
    if (this.isInputRuntimeDormant(scope, threadId)) return false;
    const entry = this.#observableEntry(scope, threadId);
    if (entry?.access === "history") {
      // A passive reader owns no provider work, even if its transcript ends mid-turn.
      const actor = entry.actor;
      return !entry.established || !actor?.canEvict || actor.replacementRequired || actor.projectionRecoveryRequired;
    }
    return entry?.actor?.hasWorkPreventingSettle ?? true;
  }

  /** The normalized turn ID survives projection replacement and process restart. */
  currentInventoryTurn(scope: Pick<ExecutionScope, "tenantId" | "principalId">, threadId: string): string | undefined {
    return this.#observableExecutionEntry(scope, threadId)?.actor?.currentInventoryTurn();
  }

  ownsInventoryTurn(scope: Pick<ExecutionScope, "tenantId" | "principalId">, threadId: string, turnId: string): boolean {
    const entry = this.#observableExecutionEntry(scope, threadId);
    return entry?.awaitingInventoryIdle === turnId || entry?.actor?.currentInventoryTurn() === turnId;
  }

  #observableExecutionEntry(scope: Pick<ExecutionScope, "tenantId" | "principalId">, applicationThreadId: string): ActorEntry | undefined {
    const entry = this.#observableEntry(scope, applicationThreadId);
    return entry?.access === "execution" ? entry : undefined;
  }

  #observableEntry(scope: Pick<ExecutionScope, "tenantId" | "principalId">, applicationThreadId: string): ActorEntry | undefined {
    const key = scopedActorKey(scope, applicationThreadId);
    const entry = this.#entries.get(key);
    if (this.#closing || this.#maintenance.has(key) || !entry ||
        entry.eviction || entry.poisoned || entry.controlEnded || entry.control?.lifetime.aborted ||
        entry.creationAbort.signal.aborted) return undefined;
    return entry;
  }

  providerReplySourceCurrent(
    scope: Pick<ExecutionScope, "tenantId" | "principalId">,
    threadId: string,
    observation: ProviderStartedReplyObservation,
    phase: "observation" | "admission" = "observation",
  ): boolean {
    return this.#observableExecutionEntry(scope, threadId)?.actor?.providerReplySourceCurrent(observation, phase) === true;
  }

  /** Release the provisional owner's wait for acceptance without attaching a new owner. */
  async reconcileRetainedUnsentInput(
    scope: Pick<ExecutionScope, "tenantId" | "principalId">,
    applicationThreadId: string,
    operationId: string,
  ): Promise<void> {
    const actor = this.#observableExecutionEntry(scope, applicationThreadId)?.actor;
    if (!actor || actor.closed || actor.replacementRequired) return;
    try {
      await actor.reconcileSubmissionNotAccepted(operationId);
    } catch (error) {
      if (actor === this.#observableExecutionEntry(scope, applicationThreadId)?.actor && !actor.closed) {
        reportBackgroundError("First-send rejection reconciliation")(error);
      }
    }
  }

  /** A late first-send bind may retain the provisional actor that already reported its terminal turn. */
  async replayRetainedCompletion(
    scope: Pick<ExecutionScope, "tenantId" | "principalId">,
    applicationThreadId: string,
    correlation: string,
  ): Promise<void> {
    const actor = this.#observableExecutionEntry(scope, applicationThreadId)?.actor;
    if (!actor || actor.closed || actor.replacementRequired) return;
    try {
      await actor.replayAuthoritativeCompletions(new Set([correlation]));
    } catch (error) {
      // A replacement owner replays its own snapshot when it attaches.
      if (actor === this.#observableExecutionEntry(scope, applicationThreadId)?.actor && !actor.closed) {
        reportBackgroundError("First-send completion replay")(error);
      }
    }
  }

  /** Observe the exclusive owner even when no browser/coordinator lease exists. Never attaches. */
  observeInputRuntime(
    scope: Pick<ExecutionScope, "tenantId" | "principalId">,
    applicationThreadId: string,
    sourceTurnId?: string,
  ): ConversationInputRuntimeObservation | undefined {
    const entry = this.#observableExecutionEntry(scope, applicationThreadId);
    const observed = entry?.actor?.peekInputRuntime(sourceTurnId);
    if (!entry || !observed) return undefined;
    return {
      generation: `${entry.unprojectedGeneration}:${observed.generation}`,
      ownerGeneration: entry.unprojectedGeneration,
      authoritative: observed.authoritative,
      reestablishing: observed.reestablishing,
      runState: observed.runState,
      settled: observed.settled,
      ...(observed.activeTurnId ? { activeTurnId: observed.activeTurnId } : {}),
      ...(observed.sourceTurnId && observed.sourceTurnStatus
        ? { sourceTurnId: observed.sourceTurnId, sourceTurnStatus: observed.sourceTurnStatus }
        : {}),
      ...(observed.firstInput ? { firstInput: observed.firstInput } : {}),
      inputOperationIds: observed.inputOperationIds,
      ...(observed.unverifiedInput ? { unverifiedInput: true as const } : {}),
      blockingInteractionIds: observed.blockingInteractionIds,
      backendCapabilities: observed.backendCapabilities,
    };
  }

  /** Only an existing execution owner still attaching can become ready by waiting for startup. */
  isInputRuntimeInitializing(
    scope: Pick<ExecutionScope, "tenantId" | "principalId">,
    applicationThreadId: string,
  ): boolean {
    const entry = this.#observableExecutionEntry(scope, applicationThreadId);
    return !!entry && !entry.established && !entry.actor?.closed && !entry.actor?.replacementRequired &&
      !entry.actor?.projectionRecoveryRequired;
  }

  /** Absence permits a fresh attach only when no live owner or retirement fence reserves this scoped thread. */
  isInputRuntimeDormant(
    scope: Pick<ExecutionScope, "tenantId" | "principalId">,
    applicationThreadId: string,
  ): boolean {
    const key = scopedActorKey(scope, applicationThreadId);
    return !this.#closing && !this.#maintenance.has(key) && !this.#entries.has(key);
  }

  #publishInputActivity(entry: ActorEntry): void {
    const scope = { tenantId: entry.budgetScope.tenantId, principalId: entry.budgetScope.principalId };
    this.#publishThreadInputActivity(scope, entry.applicationThreadId);
  }

  #publishThreadInputActivity(scope: Pick<ExecutionScope, "tenantId" | "principalId">, applicationThreadId: string): void {
    if (this.#onInventoryTurnChanged) {
      // Even a direct handoff to another foreground changes the menu's target.
      const key = scopedActorKey(scope, applicationThreadId);
      const turnId = this.currentInventoryTurn(scope, applicationThreadId);
      if (this.#inventoryTurns.get(key) !== turnId) {
        if (turnId) this.#inventoryTurns.set(key, turnId);
        else this.#inventoryTurns.delete(key);
        try { this.#onInventoryTurnChanged(scope, applicationThreadId); }
        catch { /* Sidebar publication cannot affect the conversation owner. */ }
      }
    }
    for (const listener of [...this.#inputActivityListeners]) {
      try { listener(scope, applicationThreadId); }
      catch { /* Input observation cannot affect actor ownership. */ }
    }
  }

  async acquire(
    input: AcquireConversationActorInput,
    options: AcquireConversationActorOptions,
  ): Promise<AcquiredConversationActor> {
    if (this.#closing) {
      throw new Error("conversation_actor_manager_closing");
    }
    validateScope(input);
    const key = actorKey(input);
    const fingerprint = actorFingerprint(input);
    let replacementAttempted = false;
    while (true) {
      if (this.#closing) {
        throw new Error("conversation_actor_manager_closing");
      }
      const maintenance = this.#maintenance.get(key);
      if (maintenance) {
        await maintenance.completion;
        throw new BackendError({
          category: "unavailable",
          retryable: true,
          crossedSubmissionBoundary: false,
          safeMessage:
            "The thread changed while its conversation runtime was being retired. Resolve the thread again and retry.",
          backendCode: "conversation_actor_admission_invalidated",
        });
      }
      let entry = this.#entries.get(key);
      if (!entry) {
        const budgetScope = Object.freeze({
          tenantId: input.scope.tenantId,
          principalId: input.scope.principalId,
          executionEnvironmentId: input.binding.executionEnvironmentId,
        });
        const admission = this.#reserveRuntimeSlot(budgetScope);
        const creationAbort = new AbortController();
        const createdEntry = {
          applicationThreadId: input.binding.applicationThreadId,
          access: input.access ?? "execution",
          nativeEffects: new ConversationNativeEffectFence(),
          unprojectedGeneration: randomUUID(),
          fingerprint,
          budgetScope,
          creationAbort,
          established: false,
          references: 0,
          controlReferences: 0,
          controlEnded: false,
          controlsReleased: new Set<() => void>(),
        } as ActorEntry;
        createdEntry.promise = (async () => {
          if (admission) await this.#awaitPressureReclamation(admission);
          if (creationAbort.signal.aborted) {
            throw new ConversationActorCreationAbortedError({
              cause: creationAbort.signal.reason,
            });
          }
          return this.#createActor(input, createdEntry, creationAbort.signal, () =>
            this.#reconcileEviction(key, createdEntry),
          );
        })().then((actor) => {
          createdEntry.actor = actor;
          createdEntry.established = true;
          return actor;
        });
        entry = createdEntry;
        this.#entries.set(key, createdEntry);
        creationAbort.signal.addEventListener("abort", () => {
          // This owner can be fenced before borrowed controls and actor cleanup drain.
          createdEntry.actor?.retireEarlyReplyAuthority();
          this.#publishInputActivity(createdEntry);
        }, { once: true });
        void createdEntry.promise.catch((error) => {
          if (this.#entries.get(key) === createdEntry) {
            if (error instanceof ConversationActorCreationCleanupError) {
              createdEntry.poisoned = error;
            } else {
              this.#entries.delete(key);
            }
          }
        });
      } else {
        if (entry.actor?.closed) {
          if (!entry.actor.replacementSafe) {
            entry.poisoned ??= new Error("conversation_actor_close_unproven");
          } else {
            this.#entries.delete(key);
            continue;
          }
        }
        if (entry.fingerprint !== fingerprint) {
          throw new Error("conversation_actor_binding_conflict");
        }
        if (entry.access !== (input.access ?? "execution")) {
          if (entry.access !== "history") {
            throw new BackendError({ category: "unavailable", retryable: true,
              crossedSubmissionBoundary: false,
              safeMessage: "The thread changed while its history was opening. Retry the read.",
              backendCode: "conversation_actor_admission_invalidated" });
          }
          // Restore can replace a history reader even while an old browser
          // retains it. Closing this acquisition never interrupts agent work.
          let historyActor: ConversationActor;
          if (!entry.actor || !entry.established) {
            entry.creationAbort.abort(new ConversationActorCreationAbortedError());
            try { historyActor = await entry.promise; }
            catch (error) {
              // Failed establishment owns reader cleanup. An unproven close
              // must still fence replacement, even for a passive reader.
              if (error instanceof ConversationActorCreationCleanupError) throw error;
              if (this.#entries.get(key) === entry) this.#entries.delete(key);
              continue;
            }
          } else historyActor = entry.actor;
          await historyActor.close();
          if (!historyActor.replacementSafe) throw new Error("conversation_actor_close_unproven");
          if (this.#entries.get(key) === entry) this.#entries.delete(key);
          continue;
        }
      }
      if (entry.poisoned) {
        throw new Error("conversation_actor_close_unproven", {
          cause: entry.poisoned,
        });
      }
      if (entry.eviction) {
        await entry.eviction;
        continue;
      }
      if (entry.evictionTimer) {
        clearTimeout(entry.evictionTimer);
        entry.evictionTimer = undefined;
      }
      entry.references += 1;
      let actor: ConversationActor | undefined;
      try {
        actor = await entry.promise;
        await actor.ensureProjectionCurrent();
      } catch (error) {
        this.#release(key, entry, options.idleRelease);
        if (error instanceof ConversationRuntimeReclamationRaceError) {
          if (this.#entries.get(key) === entry) this.#entries.delete(key);
          continue;
        }
        if (
          actor !== undefined &&
          actor.replacementRequired &&
          !replacementAttempted &&
          (await this.#retireForReplacement(key, entry, actor))
        ) {
          replacementAttempted = true;
          continue;
        }
        throw error;
      }
      if (this.#closing) {
        this.#release(key, entry, options.idleRelease);
        throw new Error("conversation_actor_manager_closing");
      }
      let released = false;
      return {
        actor,
        release: () => {
          if (released) return;
          released = true;
          this.#release(key, entry!, options.idleRelease);
        },
      };
    }
  }

  /** Opaque CAS evidence for an owner retained after failed initial hydration. */
  captureUnprojectedGeneration(scope: Pick<ExecutionScope, "tenantId" | "principalId">, applicationThreadId: string): string | undefined {
    const entry = this.#entries.get(scopedActorKey(scope, applicationThreadId));
    return entry && !entry.eviction && !entry.poisoned && entry.actor?.initialProjectionUnavailable
      ? entry.unprojectedGeneration : undefined;
  }

  /** Borrow already-published native control without opening or hydrating a conversation. */
  acquireExistingControl(
    scope: Pick<ExecutionScope, "tenantId" | "principalId">,
    applicationThreadId: string,
  ): AcquiredConversationControl | undefined {
    const key = scopedActorKey(scope, applicationThreadId);
    const entry = this.#entries.get(key);
    const control = entry?.control;
    if (this.#closing || this.#maintenance.has(key) || !entry || !control ||
        entry.poisoned || entry.eviction || entry.creationAbort.signal.aborted ||
        control.lifetime.aborted || entry.actor?.closed || entry.actor?.replacementRequired) return undefined;
    if (entry.evictionTimer) clearTimeout(entry.evictionTimer);
    entry.evictionTimer = undefined;
    entry.references += 1;
    entry.controlReferences += 1;
    let released = false;
    const lifetime = AbortSignal.any([control.lifetime, entry.creationAbort.signal]);
    const assertCurrent = () => {
      if (released || lifetime.aborted || this.#entries.get(key) !== entry || entry.control !== control) {
        throw new BackendError({ category: "unavailable", retryable: true,
          crossedSubmissionBoundary: false, safeMessage: "The existing conversation control was revoked." });
      }
    };
    return {
      control: {
        generation: control.generation, lifetime,
        interrupt: (input, onDispatch) => entry.nativeEffects.run(async () => {
          assertCurrent();
          if (input.signal?.aborted || Date.now() >= input.deadlineAt) {
            throw new BackendError({ category: "unavailable", retryable: false, crossedSubmissionBoundary: false,
              safeMessage: "The conversation Stop budget expired before dispatch." });
          }
          onDispatch?.();
          await control.interrupt({ ...input, signal: input.signal ? AbortSignal.any([input.signal, lifetime]) : lifetime });
        }),
        reconcileInterrupt: async input => {
          assertCurrent();
          return control.reconcileInterrupt({ ...input, signal: input.signal ? AbortSignal.any([input.signal, lifetime]) : lifetime });
        },
        ...(control.mutateProviderFeature ? { mutateProviderFeature: async (...args: Parameters<NonNullable<ConversationControl["mutateProviderFeature"]>>) => {
          assertCurrent();
          return control.mutateProviderFeature!(...args);
        } } : {}),
      },
      release: () => {
        if (released) return;
        released = true;
        entry.controlReferences -= 1;
        if (entry.controlReferences === 0) {
          for (const resolve of entry.controlsReleased) resolve();
          entry.controlsReleased.clear();
        }
        this.#release(key, entry, "retain");
      },
    };
  }

  async #waitForControls(entry: ActorEntry): Promise<void> {
    if (entry.controlReferences === 0) return;
    await new Promise<void>(resolve => { entry.controlsReleased.add(resolve); });
  }

  /**
   * Blocks every acquisition path for one application thread, detaches its
   * coordinator-owned lease, proves that no direct borrowers remain, and
   * keeps the actor retired through the supplied operation.
   */
  async runWithRuntimeRetired<Result>(input: {
    readonly scope: Pick<ExecutionScope, "tenantId" | "principalId">;
    readonly applicationThreadId: string;
    readonly detachCoordinatorRuntime: () => Promise<void>;
    readonly disposition: ConversationActorRetirementDisposition;
    readonly operation: () => Promise<Result>;
  }): Promise<Result> {
    const key = scopedActorKey(input.scope, input.applicationThreadId);
    const archiveSignal = input.disposition.kind === "archive" ? input.disposition.signal : undefined;
    while (true) {
      archiveSignal?.throwIfAborted();
      if (this.#closing) throw new Error("conversation_actor_manager_closing");
      const existing = this.#maintenance.get(key);
      if (existing) {
        if (archiveSignal) await withAbort(existing.completion, archiveSignal);
        else await existing.completion;
        continue;
      }

      let resolve!: () => void;
      let reject!: (error: unknown) => void;
      const completion = new Promise<void>((accept, fail) => {
        resolve = accept;
        reject = fail;
      });
      // A retained rejected fence is intentionally observed here and by every
      // later acquisition without becoming an unhandled process rejection.
      void completion.catch(() => undefined);
      const maintenance = { completion, resolve, reject };
      this.#maintenance.set(key, maintenance);
      this.#publishThreadInputActivity(input.scope, input.applicationThreadId);
      let retirementUnproven:
        ConversationActorRetirementUnprovenError | undefined;
      try {
        // A changed receipt can skip this owner before any irreversible teardown.
        if (input.disposition.kind === "archive" && input.disposition.shouldRetire?.() === false) return await input.operation();
        try {
          await input.detachCoordinatorRuntime();
          await this.#retireEntryForMaintenance(key, input.disposition);
        } catch (error) {
          if (
            error instanceof ConversationActorRetirementBusyError ||
            error instanceof ConversationActorRetirementStaleError
          ) {
            throw error;
          }
          retirementUnproven =
            error instanceof ConversationActorRetirementUnprovenError
              ? error
              : new ConversationActorRetirementUnprovenError(error);
          throw retirementUnproven;
        }
        return await input.operation();
      } finally {
        if (this.#maintenance.get(key) === maintenance) {
          if (retirementUnproven) {
            maintenance.reject(retirementUnproven);
          } else {
            this.#maintenance.delete(key);
            maintenance.resolve();
          }
          this.#publishThreadInputActivity(input.scope, input.applicationThreadId);
        }
      }
    }
  }

  /** Explicit backend/environment Stop owns interruption even while callers hold leases. */
  async runWithRuntimesStopped<Result>(input: {
    readonly scope: Pick<ExecutionScope, "tenantId" | "principalId">;
    readonly applicationThreadIds: readonly string[];
    readonly stopOwnedResources: () => Promise<void>;
    readonly detachCoordinatorRuntimes: () => Promise<void>;
    /** Retire the closed local owner even when the provider refused its command. */
    readonly retireLocalRuntime: () => Promise<Result>;
  }): Promise<Result> {
    const keys = [...new Set(input.applicationThreadIds.map(id => scopedActorKey(input.scope, id)))].sort();
    while (true) {
      if (this.#closing) throw new Error("conversation_actor_manager_closing");
      const previous = new Map(keys.map(key => [key, this.#maintenance.get(key)]));
      const existing = [...previous.values()].filter(value => value !== undefined);
      if (existing.length) {
        // A completed failed retirement still fences ordinary acquisition,
        // but explicit Stop must be able to retry cleanup for that owner.
        // Never overtake pending maintenance or a newer scoped fence.
        await Promise.allSettled(existing.map(value => value.completion));
        if (this.#closing) throw new Error("conversation_actor_manager_closing");
        if (keys.some(key => this.#maintenance.get(key) !== previous.get(key))) continue;
      }
      let resolve!: () => void;
      let reject!: (error: unknown) => void;
      const completion = new Promise<void>((accept, fail) => { resolve = accept; reject = fail; });
      void completion.catch(() => undefined);
      const maintenance = { completion, resolve, reject };
      for (const key of keys) this.#maintenance.set(key, maintenance);
      for (const threadId of new Set(input.applicationThreadIds)) this.#publishThreadInputActivity(input.scope, threadId);
      let retirementUnproven: ConversationActorRetirementUnprovenError | undefined;
      try {
        let releaseCleanup!: () => void;
        const cleanupGate = new Promise<void>(resolve => { releaseCleanup = resolve; });
        // close() fences each established actor synchronously. Do not wait for
        // its mailbox, or detach before the host uses its confirmed observation.
        const closures = Promise.allSettled(keys.map(async key => {
          const entry = this.#entries.get(key);
          if (!entry) return;
          if (entry.evictionTimer) clearTimeout(entry.evictionTimer);
          entry.evictionTimer = undefined;
          entry.creationAbort.abort(new Error("conversation_actor_explicit_stop"));
          try {
            let actor = entry.actor;
            if (!actor || !entry.established) {
              try { actor = await entry.promise; }
              catch (error) {
                if (error instanceof ConversationActorCreationCleanupError || entry.poisoned) throw entry.poisoned ?? error;
                if (this.#entries.get(key) === entry) this.#entries.delete(key);
                return;
              }
            }
            await this.#waitForControls(entry);
            await actor.close(cleanupGate);
            if (!actor.replacementSafe) throw new Error("conversation_actor_close_unproven");
            if (this.#entries.get(key) === entry) this.#entries.delete(key);
          } catch (error) { entry.poisoned = error; throw error; }
        }));
        let effectFailure: unknown;
        let effectFailed = false;
        try { await input.stopOwnedResources(); }
        catch (error) { effectFailed = true; effectFailure = error; }
        finally { releaseCleanup(); }
        const failures = (await closures).flatMap(result => result.status === "rejected" ? [result.reason] : []);
        try { await input.detachCoordinatorRuntimes(); }
        catch (error) { failures.push(error); }
        if (failures.length) {
          retirementUnproven = new ConversationActorRetirementUnprovenError(new AggregateError(failures, "Explicit runtime stop cleanup failed."));
          throw retirementUnproven;
        }
        let value: Result;
        try { value = await input.retireLocalRuntime(); }
        catch (error) {
          retirementUnproven = new ConversationActorRetirementUnprovenError(effectFailed
            ? new AggregateError([effectFailure, error], "Provider command and local runtime retirement failed.") : error);
          throw retirementUnproven;
        }
        if (effectFailed) throw effectFailure;
        return value;
      } finally {
        if (retirementUnproven) maintenance.reject(retirementUnproven);
        else {
          for (const key of keys) if (this.#maintenance.get(key) === maintenance) this.#maintenance.delete(key);
          maintenance.resolve();
        }
        for (const threadId of new Set(input.applicationThreadIds)) this.#publishThreadInputActivity(input.scope, threadId);
      }
    }
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closing = true;
    for (const entry of this.#entries.values()) this.#publishInputActivity(entry);
    this.#inputActivityListeners.clear();
    this.#closePromise = (async () => {
      const entries = [...this.#entries.values()];
      for (const entry of entries) {
        if (entry.evictionTimer) clearTimeout(entry.evictionTimer);
        entry.creationAbort.abort();
      }
      await Promise.all(entries.map(entry => this.#waitForControls(entry)));
      const failures: unknown[] = [];
      failures.push(
        ...entries.flatMap(({ poisoned }) =>
          poisoned === undefined ? [] : [poisoned],
        ),
      );
      const evictions = await Promise.allSettled(
        entries.flatMap(({ eviction }) => (eviction ? [eviction] : [])),
      );
      for (const result of evictions) {
        if (result.status === "rejected") failures.push(result.reason);
      }
      const actors = await Promise.allSettled(
        entries.map(({ promise }) => promise),
      );
      await Promise.all(
        actors.map(async (result) => {
          if (result.status === "rejected") {
            if (
              !(result.reason instanceof ConversationActorCreationAbortedError)
            ) {
              failures.push(result.reason);
            }
            return;
          }
          try {
            await result.value.close();
          } catch (error) {
            failures.push(error);
          }
        }),
      );
      this.#entries.clear();
      if (failures.length > 0) {
        throw new AggregateError(
          failures,
          "Conversation actor manager did not close cleanly.",
        );
      }
    })();
    return this.#closePromise;
  }

  #release(
    key: string,
    entry: ActorEntry,
    idleRelease: AcquireConversationActorOptions["idleRelease"],
  ): void {
    if (entry.references === 0) return;
    entry.references -= 1;
    if (entry.references === 0) entry.onReferencesReleased?.();
    if (this.#entries.get(key) !== entry || entry.references > 0 || this.#closing) return;
    if (entry.actor?.closed) {
      if (entry.actor.replacementSafe) this.#entries.delete(key);
      else entry.poisoned ??= new Error("conversation_actor_close_unproven");
      return;
    }
    entry.pendingIdleRelease = idleRelease;
    this.#reconcileEviction(key, entry);
  }

  #reserveRuntimeSlot(
    budgetScope: ConversationRuntimeBudgetScope,
  ): Promise<void> | undefined {
    this.#pruneReplacementSafeEntries();
    if (this.#residentEntryCount(budgetScope) < this.#runtimeBudget) {
      return undefined;
    }

    const alreadyClosing = this.#oldestEntry((entry, key) =>
      Boolean(
        sameRuntimeBudgetScope(entry.budgetScope, budgetScope) &&
        !this.#maintenance.has(key) &&
        entry.eviction &&
        !entry.pressureSlotClaimed,
      ),
    );
    if (alreadyClosing) {
      const [, entry] = alreadyClosing;
      entry.pressureSlotClaimed = true;
      return entry.eviction!.then((closed) => {
        if (!closed) throw new ConversationRuntimeReclamationRaceError();
      });
    }

    const ownVictim = this.#oldestEntry(
      (entry, key) =>
        sameRuntimeBudgetScope(entry.budgetScope, budgetScope) &&
        !this.#maintenance.has(key) &&
        !entry.eviction &&
        !entry.poisoned &&
        entry.references === 0 &&
        entry.pendingIdleRelease !== undefined &&
        Boolean(entry.actor?.canAutomaticallyEvict),
    );
    if (ownVictim) ownVictim[1].idleSince ??= Date.now();
    const reclaimed = this.#pressureReclaimer?.({
      budgetScope,
      ...(ownVictim
        ? {
            olderThan: {
              actorKey: ownVictim[0],
              idleSince: ownVictim[1].idleSince!,
            },
          }
        : {}),
    });
    if (reclaimed) {
      const entry = this.#entries.get(reclaimed.actorKey);
      if (
        !entry ||
        !sameRuntimeBudgetScope(entry.budgetScope, budgetScope) ||
        entry.eviction ||
        entry.poisoned
      ) {
        throw new Error(
          "conversation_runtime_pressure_reclaimer_contract_invalid",
        );
      }
      entry.pressureSlotClaimed = true;
      let tracked!: Promise<boolean>;
      tracked = reclaimed.completion
        .then(() => this.#closePressureEntryIfIdle(reclaimed.actorKey, entry))
        .then((closed) => {
          if (!closed) throw new ConversationRuntimeReclamationRaceError();
          return true;
        })
        .catch((error) => {
          if (!(error instanceof ConversationRuntimeReclamationRaceError)) {
            entry.poisoned = error;
          }
          throw error;
        })
        .finally(() => {
          if (
            this.#entries.get(reclaimed.actorKey) === entry &&
            entry.eviction === tracked
          ) {
            entry.pressureSlotClaimed = false;
            if (entry.actor?.closed && entry.actor.replacementSafe) {
              this.#entries.delete(reclaimed.actorKey);
            } else if (!entry.poisoned) {
              entry.eviction = undefined;
              this.#reconcileEviction(reclaimed.actorKey, entry);
            }
            this.#publishInputActivity(entry);
          }
        });
      entry.eviction = tracked;
      this.#publishInputActivity(entry);
      return tracked.then(() => undefined);
    }
    if (ownVictim) {
      const [key, entry] = ownVictim;
      entry.pressureSlotClaimed = true;
      const eviction = this.#beginEntryEviction(key, entry);
      if (eviction) {
        return eviction.then((closed) => {
          if (!closed) throw new ConversationRuntimeReclamationRaceError();
        });
      }
      entry.pressureSlotClaimed = false;
    }

    throw new BackendError({
      category: "overloaded",
      retryable: true,
      crossedSubmissionBoundary: false,
      safeMessage:
        "All conversation runtime slots on this execution environment are in use. Close or finish an active thread and try again.",
      backendCode: "conversation_runtime_budget_reached",
    });
  }

  async #awaitPressureReclamation(reclamation: Promise<void>): Promise<void> {
    try {
      await reclamation;
    } catch (error) {
      if (error instanceof ConversationRuntimeReclamationRaceError) throw error;
      throw new BackendError(
        {
          category: "unavailable",
          retryable: false,
          crossedSubmissionBoundary: false,
          safeMessage:
            "A retained conversation runtime could not be proven closed. Restart Sedes before trying again.",
          backendCode: "conversation_runtime_reclamation_unproven",
        },
        { cause: error },
      );
    }
  }

  #residentEntryCount(budgetScope: ConversationRuntimeBudgetScope): number {
    let count = 0;
    for (const entry of this.#entries.values()) {
      if (
        sameRuntimeBudgetScope(entry.budgetScope, budgetScope) &&
        !entry.pressureSlotClaimed
      ) {
        count += 1;
      }
    }
    return count;
  }

  #pruneReplacementSafeEntries(): void {
    for (const [key, entry] of this.#entries) {
      if (entry.actor?.closed && entry.actor.replacementSafe) {
        this.#entries.delete(key);
      }
    }
  }

  #oldestEntry(
    eligible: (entry: ActorEntry, key: string) => boolean,
  ): readonly [string, ActorEntry] | undefined {
    let oldest: readonly [string, ActorEntry] | undefined;
    for (const candidate of this.#entries) {
      if (!eligible(candidate[1], candidate[0])) continue;
      if (
        !oldest ||
        (candidate[1].idleSince ?? Number.MAX_SAFE_INTEGER) <
          (oldest[1].idleSince ?? Number.MAX_SAFE_INTEGER) ||
        ((candidate[1].idleSince ?? Number.MAX_SAFE_INTEGER) ===
          (oldest[1].idleSince ?? Number.MAX_SAFE_INTEGER) &&
          candidate[0] < oldest[0])
      ) {
        oldest = candidate;
      }
    }
    return oldest;
  }

  async #retireEntryForMaintenance(
    key: string,
    disposition: ConversationActorRetirementDisposition,
  ): Promise<void> {
    while (true) {
      const entry = this.#entries.get(key);
      if (!entry) {
        if (!conditionalRetirement(disposition)) {
          throw new ConversationActorRetirementStaleError();
        }
        return;
      }
      if (disposition.kind === "archive") {
        if (disposition.signal?.aborted) throw new ConversationActorRetirementStaleError();
        if (entry.actor?.hasObservedArchiveWork) disposition.observeOwner?.();
        if (entry.actor?.archiveStateUncertain && disposition.signal) {
          try { await entry.actor.waitForArchiveReadiness(disposition.signal); }
          catch (error) {
            if (disposition.signal.aborted) throw new ConversationActorRetirementStaleError();
            throw error;
          }
        }
      }
      if (entry.poisoned) {
        throw new ConversationActorRetirementUnprovenError(entry.poisoned);
      }
      if (entry.eviction) {
        try {
          const closed = await entry.eviction;
          if (!closed && this.#entries.get(key) === entry) continue;
        } catch (error) {
          throw new ConversationActorRetirementUnprovenError(error);
        }
        continue;
      }
      if (entry.references > 0) {
        if (!conditionalRetirement(disposition) ||
            (entry.established && entry.actor && !retirable(entry.actor, disposition.kind))) {
          throw new ConversationActorRetirementBusyError();
        }
        // Snapshot readers borrow the same actor as mutations. Once admission
        // is fenced, let existing borrowers finish before deciding it is busy.
        // Bound the wait so a stalled borrower cannot hold archive indefinitely;
        // the idle checks below still reject work admitted before the fence.
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            entry.onReferencesReleased = undefined;
            resolve();
          };
          // Keep this awaited deadline referenced so retirement settles even
          // when no other event-loop handles remain.
          const timer = setTimeout(finish, 5_000);
          entry.onReferencesReleased = finish;
        });
        if (this.#entries.get(key) === entry && entry.references > 0) {
          throw new ConversationActorRetirementBusyError();
        }
        continue;
      }
      if (entry.evictionTimer) {
        clearTimeout(entry.evictionTimer);
        entry.evictionTimer = undefined;
      }
      if (!entry.actor || !entry.established) {
        entry.creationAbort.abort(new Error("conversation_actor_maintenance"));
        try {
          await entry.promise;
        } catch (error) {
          if (
            error instanceof ConversationActorCreationCleanupError ||
            entry.poisoned
          ) {
            throw new ConversationActorRetirementUnprovenError(
              entry.poisoned ?? error,
            );
          }
          if (this.#entries.get(key) === entry) this.#entries.delete(key);
          return;
        }
        continue;
      }
      if (disposition.kind === "unprojected_detach") {
        if (entry.unprojectedGeneration !== disposition.expectedGeneration || !entry.actor.initialProjectionUnavailable) {
          throw new ConversationActorRetirementStaleError();
        }
        try {
          if (!await entry.actor.closeIfInitialProjectionUnavailable()) throw new ConversationActorRetirementStaleError();
          if (!entry.actor.replacementSafe) throw new Error("conversation_actor_close_unproven");
          if (this.#entries.get(key) === entry) this.#entries.delete(key);
          return;
        } catch (error) {
          if (error instanceof ConversationActorRetirementStaleError) throw error;
          entry.poisoned = error;
          throw new ConversationActorRetirementUnprovenError(error);
        }
      }
      if (disposition.kind === "explicit_detach") {
        try {
          const closed = await entry.actor.closeIfCurrent(disposition.expected);
          if (!closed) throw new ConversationActorRetirementStaleError();
          if (!entry.actor.replacementSafe) {
            throw new Error("conversation_actor_close_unproven");
          }
          if (this.#entries.get(key) === entry) this.#entries.delete(key);
          return;
        } catch (error) {
          if (error instanceof ConversationActorRetirementStaleError) throw error;
          entry.poisoned = error;
          throw new ConversationActorRetirementUnprovenError(error);
        }
      }
      if (!retirable(entry.actor, disposition.kind)) {
        throw new ConversationActorRetirementBusyError();
      }
      const eviction = this.#beginEntryEviction(key, entry, disposition.kind);
      if (!eviction) {
        if (this.#closing)
          throw new Error("conversation_actor_manager_closing");
        continue;
      }
      let closed: boolean;
      try {
        closed = await eviction;
      } catch (error) {
        throw new ConversationActorRetirementUnprovenError(error);
      }
      if (!closed) throw new ConversationActorRetirementBusyError();
      if (!entry.actor.replacementSafe) {
        throw new ConversationActorRetirementUnprovenError(
          new Error("conversation_actor_close_unproven"),
        );
      }
      return;
    }
  }

  async #closePressureEntryIfIdle(
    key: string,
    entry: ActorEntry,
  ): Promise<boolean> {
    if (this.#entries.get(key) !== entry) return true;
    if (entry.references > 0 || !entry.actor?.canAutomaticallyEvict) return false;
    let closed = false;
    try {
      closed = await entry.actor.closeIfAutomaticallyIdle();
    } catch (error) {
      entry.poisoned = error;
      throw error;
    }
    if (!closed) return false;
    if (!entry.actor.replacementSafe) {
      const error = new Error("conversation_actor_close_unproven");
      entry.poisoned = error;
      throw error;
    }
    if (this.#entries.get(key) === entry) this.#entries.delete(key);
    return true;
  }

  async #retireForReplacement(
    key: string,
    entry: ActorEntry,
    actor: ConversationActor,
  ): Promise<boolean> {
    if (this.#entries.get(key) !== entry) return true;
    entry.creationAbort.abort();
    await this.#waitForControls(entry);
    let failure: unknown;
    try {
      await actor.close();
    } catch (error) {
      failure = error;
    }
    if (this.#entries.get(key) !== entry) return true;
    if (actor.closed && actor.replacementSafe) {
      this.#entries.delete(key);
      return true;
    }
    entry.poisoned = failure ?? new Error("conversation_actor_close_unproven");
    return false;
  }

  #reconcileEviction(key: string, entry: ActorEntry): void {
    if (
      this.#closing ||
      this.#entries.get(key) !== entry ||
      this.#maintenance.has(key)
    ) {
      if (entry.evictionTimer) {
        clearTimeout(entry.evictionTimer);
        entry.evictionTimer = undefined;
      }
      return;
    }
    if (!entry.actor?.canAutomaticallyEvict || entry.pendingIdleRelease === undefined) {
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
    if (entry.evictionTimer || entry.eviction || this.#closing) return;
    entry.idleSince ??= Date.now();
    const delay =
      entry.actor?.initialProjectionUnavailable || entry.pendingIdleRelease === "retain"
        ? Math.max(
            0,
            entry.idleSince + this.#retentionMilliseconds - Date.now(),
          )
        : 0;
    entry.evictionTimer = setTimeout(() => {
      entry.evictionTimer = undefined;
      void this.#evictIfIdle(key, entry).catch(() => undefined);
    }, delay);
    entry.evictionTimer.unref();
  }

  async #evictIfIdle(key: string, entry: ActorEntry): Promise<void> {
    const eviction = this.#beginEntryEviction(key, entry);
    if (!eviction) return;
    await eviction;
  }

  #beginEntryEviction(
    key: string,
    entry: ActorEntry,
    disposition: "automatic" | ConditionalRetirement = "automatic",
  ): Promise<boolean> | undefined {
    const actor = entry.actor;
    if (
      !actor ||
      this.#closing ||
      this.#entries.get(key) !== entry ||
      entry.references > 0 ||
      entry.eviction ||
      !(disposition === "automatic" ? actor.canAutomaticallyEvict : retirable(actor, disposition))
    ) {
      return undefined;
    }
    let closed = false;
    let failure: unknown;
    let eviction!: Promise<boolean>;
    eviction = (async () => {
      try {
        closed = await (disposition === "archive" ? actor.closeIfSafeForArchive()
          : disposition === "provider_replaced" ? actor.closeIfSafeAfterProviderReplacement()
          : disposition === "idle" ? actor.closeIfIdle() : actor.closeIfAutomaticallyIdle());
        return closed;
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        if (this.#entries.get(key) === entry) {
          entry.eviction = undefined;
          entry.pressureSlotClaimed = false;
          if ((closed || actor.closed) && actor.replacementSafe) {
            this.#entries.delete(key);
          } else if (failure || actor.closed) {
            entry.poisoned =
              failure ?? new Error("conversation_actor_close_unproven");
          } else if (!this.#closing && entry.references === 0) {
            this.#reconcileEviction(key, entry);
          }
          this.#publishInputActivity(entry);
        }
      }
    })();
    entry.eviction = eviction;
    this.#publishInputActivity(entry);
    return eviction;
  }

  async #createActor(
    input: AcquireConversationActorInput,
    entry: ActorEntry,
    signal: AbortSignal,
    onStateChanged: () => void,
  ): Promise<ConversationActor> {
    if (input.access === "history") {
      const reader = await input.driver.openHistory({
        scope: input.scope,
        binding: input.binding,
        workspace: input.workspace,
        opaqueBindingDetail: input.opaqueBindingDetail,
        signal,
      }).catch((error: unknown) => {
        if (signal.aborted) throw new ConversationActorCreationAbortedError({ cause: error });
        throw error;
      });
      const actor = new ConversationActor({
        handle: historyConversationHandle(input.binding, reader),
        nativeEffects: entry.nativeEffects,
        attachmentDelivery: this.#attachmentDelivery,
        initialObserver: onStateChanged,
        onEarlyProgressSkipped: source => this.#onLiveProgressSkipped?.(input.scope, input.binding.applicationThreadId,
          source.applicationTurnId, source.applicationItemId),
        onInputStateChanged: () => this.#publishInputActivity(entry),
        projector: new ConversationProjector({
          backendInstanceId: input.binding.backendInstanceId,
          bindingIdentity: input.binding.applicationThreadId,
          ...(this.#applicationPublications ? { resolveApplicationPublications: (turnIds: readonly string[]) =>
            this.#applicationPublications!(input.scope, input.binding.applicationThreadId, turnIds) } : {}),
          ...(this.#deliveryInputSnapshots ? {
            resolveDeliveryInputSnapshot: (operationId: string) => this.#deliveryInputSnapshots!.find(
              input.scope, input.binding.applicationThreadId, operationId,
            ),
          } : {}),
        }),
      });
      entry.actor = actor;
      try {
        await actor.start({ signal });
        return actor;
      } catch (error) {
        try { await actor.close(); }
        catch (cleanup) { throw new ConversationActorCreationCleanupError([error, cleanup]); }
        if (signal.aborted) throw new ConversationActorCreationAbortedError({ cause: error });
        throw error;
      }
    }
    const lease = await callRuntime(() =>
      this.#environments.acquireLease(input.scope, {
        environmentId: input.binding.executionEnvironmentId,
        workspace: input.workspace,
      }),
    );
    let actor: ConversationActor | undefined;
    // Wait for the same foreground to release input before checking for
    // remaining work. The repository asks only about its exact pending turn.
    const settleInventory = (lookup: Parameters<TurnSettlementObserver>[2]) => {
      if (signal.aborted) return;
      this.#observeTurnSettlement?.(input.scope, input.binding.applicationThreadId, id => {
        const terminal = lookup(id);
        const outcome = terminal === "completed" && actor?.hasPendingInteraction ? "needs_input" : terminal;
        if (outcome === "completed" && entry.access === "execution" && actor?.inventoryTurnFinishing) {
          entry.awaitingInventoryIdle = id;
          return undefined;
        }
        if (outcome && entry.awaitingInventoryIdle === id) delete entry.awaitingInventoryIdle;
        return outcome;
      });
    };
    let observationChain = Promise.resolve();
    const completionVoiceContexts = new Map<string, CapturedResponseVoiceContext | undefined>();
    const observedModelFeedback = new Set<string>();
    const observedNativeCompletions = new Set<string>();
    const rememberModelFeedback = (turnId: string, itemId: string) => {
      const identity = `${turnId}:${itemId}`;
      if (observedModelFeedback.has(identity)) return;
      observedModelFeedback.add(identity);
      if (observedModelFeedback.size > 512) {
        observedModelFeedback.delete(observedModelFeedback.values().next().value!);
      }
      return identity;
    };
    const observeModelFeedback = (turnId: string, itemId: string) => {
      if (!this.#onModelFeedback) return;
      const timeline = actor?.peekSnapshotState()?.timeline;
      const user = timeline?.turnsById[turnId]?.orderedItemIds.map(id => timeline.itemsById[id])
        .findLast(item => item?.kind === "user_message");
      // Native history without a materialized application input cannot prove
      // whether this response belongs to an automatic follow-up.
      if (user?.kind !== "user_message") return;
      // Autonomous native recovery has no queued retry message. Goal turns
      // always wait for terminal success before restoring the allowance.
      const automaticRetry = user.origin?.kind === "automatic_retry" ||
        actor?.isNativeRecoveryTurn(turnId) === true;
      const identity = rememberModelFeedback(turnId, itemId);
      if (!identity) return;
      // Liveness is captured at arrival. Later completion must not erase a
      // successful response waiting behind an earlier admission observer.
      observationChain = observationChain.then(() => {
        this.#onModelFeedback?.(input.scope, input.binding.applicationThreadId, { identity, automaticRetry });
      }).catch(() => undefined);
    };
    try {
      const handle = await input.driver.attach({
        scope: input.scope,
        binding: input.binding,
        workspace: lease.workspace,
        opaqueBindingDetail: input.opaqueBindingDetail,
        onControlReady: control => {
          if (signal.aborted || control.lifetime.aborted || !control.generation) return;
          const restoresInventoryTurn = (entry.controlEnded || entry.control?.lifetime.aborted) &&
            actor?.currentInventoryTurn() !== undefined;
          if (entry.control !== control && !entry.controlEnded) {
            // An earlier abort listener can install the new control synchronously.
            if (entry.control?.lifetime.aborted) actor?.noteEarlyReplyObservationGap();
            else actor?.withdrawEarlyReplyAuthority();
          }
          entry.control = control;
          entry.controlEnded = false;
          this.#onControlChanged?.(input.binding.backendInstanceId, input.binding.applicationThreadId);
          if (restoresInventoryTurn) actor?.publishOperationAvailabilityChanged();
          this.#publishInputActivity(entry);
          control.lifetime.addEventListener("abort", () => {
            if (entry.control === control) {
              entry.control = undefined;
              entry.controlEnded = true;
              this.#onControlChanged?.(input.binding.backendInstanceId, input.binding.applicationThreadId);
              actor?.noteEarlyReplyObservationGap();
              if (actor?.currentInventoryTurn() !== undefined) actor.publishOperationAvailabilityChanged();
              this.#publishInputActivity(entry);
            }
          }, { once: true });
        },
        onSteerStatusChanged: observation => {
          // The wakeup asks the dispatcher to check its durable receipt. It
          // remains relevant when the live control has just been lost.
          if (!signal.aborted) this.#onSteerStatusChanged?.(input.scope, input.binding.applicationThreadId, observation);
        },
        onSubmissionObserved: observation => {
          const control = entry.control;
          if (!this.#onAuthoritativeSubmission || signal.aborted || !control || control.lifetime.aborted) return;
          observationChain = observationChain.then(async () => {
            if (signal.aborted || entry.control !== control || control.lifetime.aborted) return;
            await this.#onAuthoritativeSubmission?.(input.scope, input.binding.applicationThreadId, observation);
          }).catch(() => undefined);
        },
      });
      actor = new ConversationActor({
        handle,
        hasArchiveOwnerProbe: !!input.driver.prepareArchive,
        nativeEffects: entry.nativeEffects,
        environmentLease: lease,
        captureProviderReplyContext: () => {
          if (!this.#onProviderStartedReply || !this.#captureProviderReplyContext) return;
          const binding = handle.binding;
          const expected = input.binding;
          if (binding.applicationThreadId !== expected.applicationThreadId || binding.tenantId !== input.scope.tenantId ||
              binding.ownerPrincipalId !== input.scope.principalId || binding.backendInstanceId !== expected.backendInstanceId ||
              binding.backendConversationId !== expected.backendConversationId || binding.executionEnvironmentId !== expected.executionEnvironmentId ||
              binding.connectionProfileId !== expected.connectionProfileId) return;
          const control = entry.control;
          const isCurrent = () => !signal.aborted && entry.actor === actor && !entry.controlEnded &&
            entry.control === control && !control?.lifetime.aborted;
          if (isCurrent()) return { ...this.#captureProviderReplyContext(input.scope, expected.applicationThreadId), isCurrent };
        },
        ...(this.#readProgressParkRevision ? {readProgressParkRevision: () =>
          this.#readProgressParkRevision!(input.scope, input.binding.applicationThreadId)} : {}),
        ...(this.#captureEarlyReply ? { captureEarlyReply: (source: EarlyReplySource) => {
          const generation = actor?.peekSnapshotState()?.timeline.generation;
          const control = entry.control;
          const isCurrent = () => {
            const state = actor?.peekSnapshotState();
            return !signal.aborted && !control?.lifetime.aborted && entry.control === control && !entry.controlEnded &&
              state?.timeline.generation === generation &&
              state?.timeline.runState === "running" && state.timeline.activeTurnId === source.applicationTurnId &&
              state.timeline.turnsById[source.applicationTurnId]?.status === "in_progress" &&
              state.backendCapabilities.liveSpeechStarts[source.event === "turn.progress" ? "provisional" : "final"];
          };
          if (!isCurrent()) return;
          // Capture scope, policy, freshness and exact reservations before durable admission can wait.
          const sink = this.#captureEarlyReply!(input.scope, input.binding.applicationThreadId, source);
          return sink && afterSubmissionAdmission(sink, observationChain, isCurrent);
        } } : {}),
        onTerminalTurn: (applicationTurnId, outcome) => {
          settleInventory(id => id === applicationTurnId ? outcome : undefined);
        },
        onEarlyProgressSkipped: source => this.#onLiveProgressSkipped?.(input.scope, input.binding.applicationThreadId,
          source.applicationTurnId, source.applicationItemId),
        onInputStateChanged: () => this.#publishInputActivity(entry),
        attachmentDelivery: this.#attachmentDelivery,
        ...(this.#deliveryInputSnapshots
          ? {
              persistDeliveryInputSnapshot: (snapshot) => {
                this.#deliveryInputSnapshots!.prepare(
                  input.scope,
                  input.binding.applicationThreadId,
                  snapshot,
                );
              },
              removeDeliveryInputSnapshot: (operationId: string) => {
                this.#deliveryInputSnapshots!.remove(
                  input.scope,
                  input.binding.applicationThreadId,
                  operationId,
                );
              },
            }
          : {}),
        initialObserver: (event) => {
          onStateChanged();
          if (event.type === "provider_started_reply" && !signal.aborted) {
            this.#onProviderStartedReply?.(input.scope, input.binding.applicationThreadId, event.observation);
            return;
          }
          if (event.type === "backend_event" && event.event.type === "interaction_opened" && !signal.aborted) {
            this.#onBlockingRequest?.(input.scope, input.binding.applicationThreadId,
              event.event.interaction);
          }
          const historyItems = event.type === "projection_replaced"
            ? Object.values(event.state.timeline.itemsById)
            : event.type === "projection_events"
              ? event.events.flatMap(projected => projected.type === "history_prepend"
                ? Object.values(projected.page.itemsById) : [])
              : [];
          if (this.#onModelFeedback) {
            for (const item of historyItems) {
              if (isCompletedModelToolActivity(item)) rememberModelFeedback(item.turnId, item.id);
            }
          }
          const timeline = actor?.peekSnapshotState()?.timeline;
          const receivedHistory = event.type === "projection_replaced" ||
            (event.type === "projection_events" && event.events.some(update => update.type === "history_prepend"));
          const waiting = entry.awaitingInventoryIdle;
          const release = waiting && actor && !actor.inventoryTurnFinishing;
          if (release) delete entry.awaitingInventoryIdle;
          if (timeline && (receivedHistory || release)) {
            settleInventory(id => {
              const outcome = confirmedTurnOutcome(timeline.turnsById[id]) ??
                (release && id === waiting ? "completed" : undefined);
              if (outcome !== "completed") return outcome;
              // A replacement baseline can reveal work missed while disconnected.
              if (timeline.orderedTurnIds.at(-1) !== id) return "superseded";
              if (historyItems.some(item => item.turnId === id && item.kind === "assistant_message" && item.nonblockingQuestions)) {
                return "needs_input";
              }
              return outcome;
            });
          }
          if (this.#onModelFeedback && !signal.aborted && timeline?.runState === "running") {
            if (event.type === "live_progress" && timeline.activeTurnId === event.applicationTurnId) {
              observeModelFeedback(event.applicationTurnId, event.applicationItemId);
            } else if (event.type === "projection_events") {
              for (const projected of event.events) {
                if (projected.type !== "item_upsert") continue;
                const item = projected.item;
                if (item.turnId === timeline.activeTurnId && isCompletedModelToolActivity(item)) {
                  observeModelFeedback(item.turnId, item.id);
                }
              }
            }
          }
          let responseVoice: CapturedResponseVoiceContext | undefined;
          if (event.type === "authoritative_completion") {
            if (event.provenance === "live" && this.#captureResponseVoiceContext) {
              responseVoice = completionVoiceContexts.get(event.completionIdentity);
              if (!completionVoiceContexts.has(event.completionIdentity)) {
                try { responseVoice = this.#captureResponseVoiceContext(input.scope, input.binding.applicationThreadId, event.backendCorrelations); }
                catch { /* Voice capture is passive; durable completion must continue. */ }
                completionVoiceContexts.set(event.completionIdentity, responseVoice);
                if (completionVoiceContexts.size > 512) {
                  completionVoiceContexts.delete(completionVoiceContexts.keys().next().value!);
                }
              }
            }
            recordVoiceDiagnostic("completion_published", {
              threadId: input.binding.applicationThreadId,
              turnId: event.applicationTurnId,
              outcome: event.outcome,
              provenance: event.provenance,
            });
          }
          if (event.type === "live_progress") {
            const skip = () => {
              if (event.phase !== "provisional") return;
              actor?.resolveEarlyProgress(event.applicationItemId, "settled");
              this.#onLiveProgressSkipped?.(input.scope, input.binding.applicationThreadId, event.applicationTurnId, event.applicationItemId);
            };
            try { responseVoice = this.#captureResponseVoiceContext?.(input.scope, input.binding.applicationThreadId, event.backendCorrelations); }
            catch { /* Do not affect provider progress. */ }
            const progressVoice = responseVoice;
            const progressGeneration = timeline?.generation;
            const progressControl = entry.control;
            // Preceding submission observers establish durable admission first.
            // Delayed observers must never revive progress after the live turn ends.
            observationChain = observationChain.then(() => {
              const timeline = actor?.timeline;
              const turn = timeline?.turnsById[event.applicationTurnId];
              if (signal.aborted || !this.#onLiveProgress || timeline?.runState === "idle" || timeline?.runState === "failed" ||
                  (turn && turn.status !== "in_progress")) return skip();
              if (!turn || timeline?.runState !== "running" || timeline.activeTurnId !== event.applicationTurnId ||
                  entry.controlEnded || entry.control !== progressControl || progressControl?.lifetime.aborted || timeline.generation !== progressGeneration) {
                // This observation became stale; a later live close of the same item can still qualify.
                if (event.phase === "provisional") actor?.resolveEarlyProgress(event.applicationItemId, "deferred");
                return;
              }
              if (event.phase === "provisional") actor?.resolveEarlyProgress(event.applicationItemId, "settled");
              this.#onLiveProgress(input.scope, input.binding.applicationThreadId, {
                ...event, ...(progressVoice ? { responseVoice: {
                  userInputRevision: progressVoice.userInputRevision, superseded: progressVoice.superseded,
                  ...(event.progressParkRevision !== undefined ? {progressParkRevision: event.progressParkRevision} : {}),
                } } : {}),
              });
            }).catch(() => { try { skip(); } catch { /* Notification settlement is passive. */ } });
          }
          if (
            (event.type === "authoritative_completion" && this.#onAuthoritativeCompletion) ||
            (event.type === "authoritative_submission" && this.#onAuthoritativeSubmission)
          ) {
            // Capture native turn evidence before a queued observer can see a
            // later turn or a replacement owner. Recovered history never opts in.
            const nativeCompletionKey = event.type === "authoritative_completion"
              ? JSON.stringify([event.completionIdentity, event.backendCorrelation]) : undefined;
            const nativeRecovery = event.type === "authoritative_completion" && event.provenance === "live" &&
              !observedNativeCompletions.has(nativeCompletionKey!) && actor?.isNativeRecoveryTurn(event.applicationTurnId) === true;
            if (nativeRecovery) {
              // Each newly closed submitted input must retain the native mode,
              // even if an earlier correlation was already reconciled. Policy
              // still admits only one attempt for the terminal turn identity.
              observedNativeCompletions.add(nativeCompletionKey!);
              if (observedNativeCompletions.size > 512) observedNativeCompletions.delete(observedNativeCompletions.values().next().value!);
            }
            observationChain = observationChain
              .then(async () => {
                const observation =
                  event.type === "authoritative_submission"
                    ? this.#onAuthoritativeSubmission?.(
                        input.scope,
                        input.binding.applicationThreadId,
                        {
                          backendCorrelation: event.backendCorrelation,
                        },
                      )
                    : this.#onAuthoritativeCompletion?.(
                        input.scope,
                        input.binding.applicationThreadId,
                        {
                          backendCorrelation: event.backendCorrelation,
                          backendTurnId: event.backendTurnId,
                          ...(nativeRecovery ? { nativeRecovery: true as const } : {}),
                          backendCorrelations: event.backendCorrelations,
                          applicationTurnId: event.applicationTurnId,
                          completionIdentity: event.completionIdentity,
                          provenance: event.provenance,
                          ...(responseVoice ? { voiceSubscriberWatermark: responseVoice.subscriberWatermark, responseVoice: {
                            userInputRevision: responseVoice.userInputRevision, superseded: responseVoice.superseded,
                          } } : {}),
                          outcome: event.outcome,
                          result: event.result,
                          classifiedResult: event.classifiedResult,
                          ...(event.startedAt
                            ? { startedAt: event.startedAt }
                            : {}),
                          ...(event.completedAt
                            ? { completedAt: event.completedAt }
                            : {}),
                        },
                      );
                await observation;
              })
              .catch(() => undefined);
          }

          for (const item of historyItems) {
            if (
              item.kind === "assistant_message" &&
              item.nonblockingQuestions
            ) {
              this.#onHistoricalQuestion?.(
                input.scope,
                input.binding.applicationThreadId,
                item.nonblockingQuestions.sourceItemId,
              );
            }
          }
          if (event.type === "nonblocking_questions") {
            this.#onNonblockingQuestions?.(
              input.scope,
              input.binding.applicationThreadId,
              event.sourceItemId,
              event.payload,
              event.turnId,
            );
          }
        },
        drainAuthoritativeObservers: () => observationChain,
        projector: new ConversationProjector({
          backendInstanceId: input.binding.backendInstanceId,
          bindingIdentity: input.binding.applicationThreadId,
          ...(this.#applicationPublications ? { resolveApplicationPublications: (turnIds: readonly string[]) =>
            this.#applicationPublications!(input.scope, input.binding.applicationThreadId, turnIds) } : {}),
          ...(this.#deliveryInputSnapshots
            ? {
                resolveDeliveryInputSnapshot: (operationId: string) =>
                  this.#deliveryInputSnapshots!.find(
                    input.scope,
                    input.binding.applicationThreadId,
                    operationId,
                  ),
              }
            : {}),
        }),
        resolveBranchCheckpoint: (selection) =>
          input.driver.resolveBranchCheckpoint({
            scope: input.scope,
            binding: input.binding,
            workspace: lease.workspace,
            opaqueBindingDetail: input.opaqueBindingDetail,
            selection,
          }),
      });
      // Initial projection/completion callbacks must observe this same owner.
      // peekInputState stays unavailable until start has established cached state.
      entry.actor = actor;
      await actor.start({ signal });
      return actor;
    } catch (error) {
      if (actor && !signal.aborted && entry.control && !entry.control.lifetime.aborted && !actor.replacementRequired) {
        // Keep the exact native owner and its environment lease. A later normal
        // acquisition retries projection; control remains available immediately.
        return actor;
      }
      const creationWasCancelled = signal.aborted;
      entry.creationAbort.abort(error);
      await this.#waitForControls(entry);
      let cleanupError: unknown;
      if (actor) {
        try {
          await actor.close();
        } catch (closeError) {
          cleanupError = closeError;
        }
      } else {
        try {
          await lease.release();
        } catch (releaseError) {
          cleanupError = releaseError;
        }
      }
      if (cleanupError) {
        throw new ConversationActorCreationCleanupError([error, cleanupError]);
      }
      if (creationWasCancelled) {
        throw new ConversationActorCreationAbortedError({ cause: error });
      }
      throw error;
    }
  }
}
