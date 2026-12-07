import { CodexSpeedSession, type CodexSpeedDefaultState } from "./codex-speed-session.js";
import { CODEX_STEP_MODEL_SWITCHING_CONFIG } from "./codex-active-speed-protocol.js";
import type { ProviderFeatureCoordinator } from "../contracts.js";
import type { ViewedImageCapture } from "../../output-artifacts/viewed-image-capture.js";
import { CodexViewedImageCaptureCoordinator } from "./codex-viewed-image-capture.js";
import { parseCodexBindingDetail } from "./codex-binding-codec.js";
import type { UsageSink } from "../../usage/contracts.js";
import { CodexUsageCapture } from "./codex-usage-capture.js";
import type { ThreadEnvironmentResolver } from "../../environment-variables/runtime-environment.js";
import { randomUUID } from "node:crypto";
import { rememberBoundedReceipt } from "../bounded-receipts.js";
import type {
  BackendCapabilityDocument,
  BackendConversationEvent,
  BackendConversationSnapshot,
  BackendItem,
  SequencedBackendEvent,
} from "../../../shared/protocol/backend.js";
import {
  backendConversationSnapshotSchema,
  backendHistoryPageSchema,
  backendItemSchema,
  backendTurnSchema,
} from "../../../shared/protocol/backend.js";
import {
  hasDeliverableComposerInput,
  type UsageSnapshot,
} from "../../../shared/protocol/conversation.js";
import {
  boundedDisplayTextSchema,
  MAXIMUM_BACKEND_SNAPSHOT_OR_PAGE_BYTES,
  serializedUtf8Bytes,
} from "../../../shared/protocol/payload.js";
import type {
  BackendActionResult,
  BackendMutationReconciliation,
  BackendEventListener,
  BackendHistoryPage,
  ConversationBinding,
  ConversationHandle,
  EstablishedBackendProjection,
  EstablishProjectionInput,
  HistoryPageInput,
  InteractionResponseInput,
  InterruptConversationInput,
  ConversationControl,
  LocateTurnInput,
  LocateTurnResult,
  RegisteredBackendActionInput,
  RecoverModelFailureInput,
  SteerTurnInput,
  SteerTurnResult,
  SubmitTurnInput,
  SubmitTurnResult,
  Unsubscribe,
} from "../contracts.js";
import { BackendError } from "../contracts.js";
import { ConversationInterruptLedger } from "../conversation-interrupt.js";
import type { ExecutionScope } from "../../execution/contracts.js";
import {
  VIEWED_IMAGE_CHILD_RESERVATION_BYTES,
  type OutputArtifactPublisher,
} from "../../output-artifacts/contracts.js";
import type {
  CodexClientLifecycleSnapshot,
  CodexLifecycleListener,
  CodexNotificationListener,
  CodexSharedClientFacade,
} from "./codex-client-facade.js";
import { assertCodexAttestedServerNotificationParams } from "../../provider-protocol/bindings/codex-app-server/codex-app-server-binding.js";
import {
  CODEX_C1_MAX_ITEMS_PER_TURN,
  codexThreadReadMethod,
  codexThreadTurnsListMethod,
  codexThreadResumeMethod,
  codexThreadUnsubscribeMethod,
  codexThreadUnarchiveMethod,
  refineCodexItemLifecycleTimestamps,
  resolveCodexItemLifecycleTimestamps,
  refineCodexThreadReadState,
  type CodexThread,
  type CodexThreadItem,
  type CodexThreadResumeResponse,
  type CodexTurn,
} from "./codex-c1-protocol.js";
import { isCodexThreadArchived } from "./codex-native-archive.js";
import {
  CodexPaginatedHistoryAdapter,
  type CodexPaginatedNativePage,
} from "./codex-paginated-history-adapter.js";
import { CODEX_HISTORY_TIMEOUT_MILLISECONDS } from "./codex-history-timeouts.js";
import { isCodexDiscoverableThread, isEmptyPaginatedRoot } from "./codex-thread-binding.js";
import {
  codexC2NotificationSchemas,
  codexThreadCompactStartMethod,
  codexThreadSetNameMethod,
  codexThreadSettingsUpdateMethod,
  codexTurnInterruptMethod,
  codexTurnStartMethod,
  codexTurnSteerMethod,
  isCodexC2NotificationMethod,
  type CodexC2NotificationMethod,
} from "./codex-c2-protocol.js";
import {
  defaultCodexComposerSkillPreferenceReader,
  resolveCodexSkill,
  type CodexComposerSkillPreferenceReader,
} from "./codex-skills.js";
import { codexContextExcerptCarrier } from "./codex-context-excerpts.js";
import {
  stagedAttachmentFingerprint,
  stagedAttachmentManifest,
} from "../staged-attachment-manifest.js";
import {
  CodexHistoryProjectionError,
  codexNativeItemCoordinate,
  codexNativeHistoryVisibleTurnCount,
  codexBackendTurnId,
  materializeCodexGeneratedImagePublications,
  projectCodexItemSlice,
  projectCodexHistory,
  projectCodexUsage,
  selectCodexNativeHistorySlice,
  type CodexHistoryProjection,
  type CodexHistoryItemTimestamps,
  type CodexProjectedItemCoordinate,
  type CodexStreamingNativeItems,
} from "./codex-history-projector.js";
import {
  CodexLiveProjectionOverlay,
  type CodexLiveProjectionFlushItem,
  type CodexLiveProjectionSeed,
} from "./codex-live-projection-overlay.js";
import { CodexProjectionWorkQueue } from "./codex-projection-work-queue.js";
import { CodexHistoryReader } from "./codex-history-reader.js";
import type {
  CodexSubagentCreationSettings,
  CodexSubagentParentSettings,
} from "./codex-subagent-presentation.js";
import {
  codexClientUserMessageId,
  copyCodexSubmissionCorrelationKey,
  type CodexSubmissionCorrelationScope,
} from "./codex-submission-correlation.js";
import { CodexRpcDeliveryError, CodexRpcRemoteError } from "./rpc/errors.js";
import { type CodexRpcNotification, isCodexRpcUndecodableNotification } from "./rpc/codex-rpc-client.js";
import { CodexInteractionBridge } from "./codex-interaction-bridge.js";
import type {
  CodexServerRequestRoute,
  CodexServerRequestRouter,
} from "./codex-server-request-router.js";
import {
  codexExecutionPolicy,
  type CodexExecutionPolicySelection,
} from "./codex-execution-policy.js";
import {
  withCodexAgentToolCliEnvironment,
  withCodexExecutionEnvironment,
  type CodexAgentToolCliEnvironmentProvider,
  type CodexAgentToolCliEnvironmentResolution,
} from "./codex-agent-tool-cli-environment.js";
import type { CodexExecutionSettingsTuple } from "./codex-thread-execution-settings-repository.js";
import {
  encodeCodexServiceTier,
  type CodexServiceTierSelection,
} from "./codex-service-tier.js";
import type { CodexForkSettingsEligibility } from "./codex-fork-settings-eligibility.js";
import {
  availableCodexGoalActionIds,
  CODEX_GOAL_FEATURE_REF,
  desiredPostconditionForCodexGoalAction,
  type CodexGoalActionId,
} from "./codex-goal-feature.js";
import type { CodexGoalSessionRegistry } from "./codex-goal-session.js";
import { CodexGoalRecoveryTracker, type CodexGoalRecoveryEvidence } from "./codex-goal-recovery.js";
import {
  refineCodexThreadGoalClearedNotification,
  refineCodexThreadGoalUpdatedNotification,
  codexThreadGoalGetMethod,
  projectCodexNativeGoal,
} from "./codex-goal-protocol.js";
import {
  CodexFastModeSessionRegistry,
  codexSpeedPolicyAllows,
  codexSpeedPolicyDisables,
  type CodexFastModeProjection,
} from "./codex-fast-mode-session.js";
import {
  CODEX_TUI_FEATURE_REF,
  type CodexTuiActionId,
} from "./codex-tui-feature.js";
import { isRecord } from "../../../shared/json-guards.js";
import {
  codexObservedExecutionSettings,
  codexObservedThreadExecutionSettings,
  importedDesiredSettings,
  sameDesiredSettings,
  sameExecutionSettingsTuple,
  sameProjection,
  sameSettingsObservation,
  sameSpeedPolicyProjection,
  type CodexObservedExecutionSettings,
  type CodexServiceTierResolution,
  type CodexSettingsObservationReceipt,
} from "./codex-observed-execution-settings.js";
import { serializeCodexSubmissionRetryAnchor } from "./codex-submission-retry-anchor.js";
import { bindingMismatch, codexError, mapCodexReadError } from "./codex-read-errors.js";
import {
  assertCodexHistoryMode,
  codexContextExcerptMutationFingerprint,
  codexSteerTargetUnavailable,
  codexTaskContextMutationFingerprint,
  conversationClosed,
  mapCodexInteractionError,
  mapCodexMutationError,
  mutationOutcomeUnknown,
  projectionCancelled,
} from "./codex-conversation-errors.js";

/**
 * Backend-owned execution-settings authority. The driver never imports the
 * SQLite repository; composition may provide it directly or through a thin
 * adapter while tests can prove the exact provider boundary independently.
 */
export interface CodexExecutionSettingsProvider {
  assertExecutionPolicyAllowed(settings: CodexExecutionPolicySelection): void;
  subscribeDesiredSettingsChanged(
    scope: ExecutionScope,
    applicationThreadId: string,
    listener: () => void,
  ): Unsubscribe;
  desiredRevision(scope: ExecutionScope, applicationThreadId: string): number;
  isSedesCreated(scope: ExecutionScope, applicationThreadId: string, nativeThreadId: string): boolean;
  desiredSettings(
    scope: ExecutionScope,
    applicationThreadId: string,
  ): CodexExecutionSettingsTuple | null;
  resolveUnavailableServiceTier(
    scope: ExecutionScope,
    input: { readonly applicationThreadId: string; readonly unavailableServiceTiers: readonly CodexServiceTierSelection[]; readonly now: number },
  ): CodexExecutionSettingsTuple | null;
  forkSettingsEligibility(
    scope: ExecutionScope,
    applicationThreadId: string,
  ): CodexForkSettingsEligibility;
  freezeOperationSnapshot(
    scope: ExecutionScope,
    input: {
      readonly applicationThreadId: string;
      readonly applicationOperationId: string;
      readonly source: SubmitTurnInput["source"];
      readonly now: number;
    },
  ):
    | { readonly settings: CodexExecutionSettingsTuple }
    | Promise<{ readonly settings: CodexExecutionSettingsTuple }>;
  observeEffective(
    scope: ExecutionScope,
    input: {
      readonly applicationThreadId: string;
      readonly settings: CodexObservedExecutionSettings;
      readonly initializeDesired?: CodexExecutionSettingsTuple;
      readonly confirmationGeneration: number;
      readonly now: number;
    },
  ): void;
  markEffectiveUnknown(
    scope: ExecutionScope,
    input: { readonly applicationThreadId: string; readonly now: number },
  ): void;
}

const REQUEST_TIMEOUT_MILLISECONDS = 10_000;
const MAXIMUM_UNSUBSCRIBE_ATTEMPTS = 2;
const MAXIMUM_ESTABLISHMENT_ATTEMPTS = 5;
const MAXIMUM_EVENT_JOURNAL = 256;
const MAXIMUM_PENDING_MCP_STARTUP_NOTICES = 32;
const MAXIMUM_PAGINATED_ESTABLISHMENT_NOTIFICATIONS = 1_000;
const MAXIMUM_PAGINATED_ESTABLISHMENT_NOTIFICATION_BYTES =
  MAXIMUM_BACKEND_SNAPSHOT_OR_PAGE_BYTES;
const SNAPSHOT_TURN_LIMIT = 10;
const HISTORY_PAGE_LIMIT = 500;
const CODEX_LIVE_PROJECTION_INTERVAL_MILLISECONDS = 50;
const CODEX_AUTH_RECOVERY_STARTED_NOTICE =
  "Codex is recovering model provider authentication.";
const CODEX_AUTH_RECOVERY_COMPLETED_NOTICE =
  "Codex recovered model provider authentication.";

type EventSubscriber = {
  readonly after: number;
  readonly listener: BackendEventListener;
};

type CodexStableResumeProjection = {
  readonly snapshot: BackendConversationSnapshot;
  readonly history: EstablishedBackendProjection["history"];
  readonly generation: number;
  readonly inboundSequence: number;
};

type CodexWindowProjection = CodexHistoryProjection & {
  readonly startNativeTurnIndex: number;
};

interface CodexHistoryPageCapture {
  readonly signal?: AbortSignal;
  /** Runs once, after the page is projected and before any capture wait. */
  readonly beforeCapture?: () => void;
}

export interface CodexConversationHandleInput {
  readonly onControlReady?: (control: ConversationControl) => void;
  readonly usageSink: UsageSink;
  readonly nativeNamespace: string;
  readonly usageProvenZero: boolean;
  readonly resolveThreadEnvironment?: ThreadEnvironmentResolver;
  readonly binding: ConversationBinding;
  readonly canonicalWorkspacePath: string;
  readonly workspaceId: string;
  readonly opaqueBindingDetail: string;
  readonly client: CodexSharedClientFacade;
  readonly serverRequests: CodexServerRequestRouter;
  readonly toolProvenanceKey: Uint8Array;
  readonly correlationAncestorThreadIds: readonly string[];
  readonly executionSettings: CodexExecutionSettingsProvider;
  readonly outputArtifacts: OutputArtifactPublisher;
  readonly viewedImageCapture: ViewedImageCapture;
  readonly fastModeSessions?: CodexFastModeSessionRegistry;
  readonly agentToolCliEnvironment?: CodexAgentToolCliEnvironmentProvider;
  readonly composerSkillPreferences?: CodexComposerSkillPreferenceReader;
  readonly validateExecutionSettings: (
    settings: CodexExecutionSettingsTuple,
    modelProvider: string,
  ) => Promise<readonly ("text" | "image")[] | undefined>;
  readonly assertModelPolicyAllowed?: (
    model: string,
    reasoningEffort: string,
  ) => void;
  readonly resolveImportedReasoningEffort: (
    model: string,
    observedReasoningEffort: string | null,
    modelProvider: string,
  ) => Promise<string | undefined>;
  /** Whether the live catalog offers this tier for the model; Standard always is. */
  readonly serviceTierOffered: (
    model: string,
    serviceTier: CodexServiceTierSelection,
    modelProvider: string,
  ) => Promise<boolean>;
  readonly resolveModelInputModalities?: (
    model: string,
    fresh: boolean,
    modelProvider: string,
  ) => Promise<readonly ("text" | "image")[]>;
  /** Shared Goal projection registry for this backend instance. */
  readonly goalSessions?: CodexGoalSessionRegistry;
  readonly managedTui?: import("./codex-managed-tui-controller.js").CodexManagedTuiController;
  readonly now?: () => number;
  readonly releaseOwnership: () => void;
  readonly onError?: (error: unknown) => void;
}

/**
 * A logical thread attachment over the principal/profile-shared Codex client.
 *
 * The handle owns no process. Generation loss is projected immediately, and
 * replacement generations are reconciled through a complete, bounded native
 * history before any replacement snapshot is published.
 */
export class CodexConversationHandle implements ConversationHandle {
  readonly automaticEviction = "requires_quiescence" as const;

  /**
   * A replaced execution-host service retired the runtime this handle used,
   * and close performs no provider effect while it is unattached. Any receipt
   * or control the retired runtime can no longer settle vetoes retirement.
   */
  get providerServiceReplacementSafe(): boolean | undefined {
    if (
      this.#closing || this.#closed || this.#establishing || this.#mutationInFlight ||
      this.#pendingNotificationWork > 0 || this.#pendingControlStart !== undefined ||
      // An accepted Stop is retained authority; only an unresolved one, or its
      // unresolved automatic Goal pause, vetoes.
      this.#interruptOperations.unresolved || this.#goalPausesInFlight > 0 || this.#goalPauseUncertain ||
      [...this.#submitOperations.values(), ...this.#steerOperations.values()].some(operation => operation.state === "outcome_unknown") ||
      [...this.#compactOperations.values()].includes("outcome_unknown") ||
      this.#interactions.pendingCount() > 0 || this.#interactions.hasUnresolvedResponses() ||
      this.#goalSessions?.recoveryReceipts?.hasUnresolved(this.binding) === true ||
      this.#client.replacedServiceReceiptsPending(this.binding.applicationThreadId)
    ) return false;
    const lifecycle = this.#client.lifecycleSnapshot();
    return lifecycle.state === "unavailable" && lifecycle.unavailableReason === "provider_service_replaced" ? true : undefined;
  }
  readonly #resolveThreadEnvironment: ThreadEnvironmentResolver;
  readonly binding: ConversationBinding;
  readonly #canonicalWorkspacePath: string;
  readonly #workspaceId: string;
  readonly #opaqueBindingDetail: string;
  readonly #client: CodexSharedClientFacade;
  readonly #executionSettings: CodexExecutionSettingsProvider;
  readonly #unsubscribeDesiredSettings: Unsubscribe;
  readonly #outputArtifacts: OutputArtifactPublisher;
  readonly #viewedImageCapture: CodexViewedImageCaptureCoordinator;
  #reservedViewedImageBytes = 0;
  #reservedViewedImagesByTurn = new Map<string, number>();
  #inflightNotificationProjection = 0;
  #viewedImageCompletionPending = false;
  readonly #verifiedGeneratedImagePublicationKeys = new Set<string>();
  readonly #fastModeSessions: CodexFastModeSessionRegistry;
  readonly #agentToolCliEnvironment: CodexAgentToolCliEnvironmentProvider;
  #agentToolCliEnvironmentLease:
    | Extract<
        CodexAgentToolCliEnvironmentResolution,
        { readonly availability: "available" }
      >
    | undefined;
  readonly #composerSkillPreferences: CodexComposerSkillPreferenceReader;
  readonly #validateExecutionSettingsForTurn: (
    settings: CodexExecutionSettingsTuple,
    modelProvider: string,
  ) => Promise<readonly ("text" | "image")[] | undefined>;
  readonly #assertModelPolicyAllowed: (
    model: string,
    reasoningEffort: string,
  ) => void;
  readonly #resolveImportedReasoningEffort: (
    model: string,
    observedReasoningEffort: string | null,
    modelProvider: string,
  ) => Promise<string | undefined>;
  readonly #serviceTierOffered: (
    model: string,
    serviceTier: CodexServiceTierSelection,
    modelProvider: string,
  ) => Promise<boolean>;
  readonly #resolveModelInputModalities: (
    model: string,
    fresh: boolean,
    modelProvider: string,
  ) => Promise<readonly ("text" | "image")[]>;
  readonly #goalSessions: CodexGoalSessionRegistry | undefined;
  readonly #goalRecovery = new CodexGoalRecoveryTracker();
  readonly #goalRecoveryPolicies = new Map<string, CodexObservedExecutionSettings>();
  #goalRecoveryObservedPolicy: CodexObservedExecutionSettings | undefined;
  #goalRecoveryGeneration = 0;
  readonly #managedTui:
    | import("./codex-managed-tui-controller.js").CodexManagedTuiController
    | undefined;
  readonly #managedTuiRuntimeLeaseId = randomUUID();
  readonly #now: () => number;
  readonly #correlationScope: CodexSubmissionCorrelationScope;
  readonly #interactions: CodexInteractionBridge;
  readonly #releaseOwnership: () => void;
  readonly #speedSession: CodexSpeedSession;
  readonly #releaseSpeedSession: () => void;
  readonly #runtimeLease: { release(evicted?: boolean): Promise<void> } | undefined;
  readonly #onError: (error: unknown) => void;
  readonly #projectionWorkQueue: CodexProjectionWorkQueue;
  readonly #liveProjectionOverlay: CodexLiveProjectionOverlay;
  readonly #listeners = new Set<(event: BackendConversationEvent) => void>();
  #notificationWork = Promise.resolve();
  #pendingNotificationWork = 0;
  readonly #eventSubscribers = new Set<EventSubscriber>();
  readonly #journal: SequencedBackendEvent[] = [];
  readonly #unsubscribeNotifications: Unsubscribe;
  readonly #unsubscribeLifecycle: Unsubscribe;
  readonly #unsubscribeManagedTui: Unsubscribe;
  #nextHandleSequence = 0;
  #lastMutationInboundSequence = 0;
  #lastMutationGeneration = 0;
  #lastUnreplayableEstablishmentMutationSequence = 0;
  #lastUnreplayableEstablishmentMutationGeneration = 0;
  #paginatedEstablishmentNotifications: {
    readonly notification: Parameters<CodexNotificationListener>[0];
    readonly bytes: number;
  }[] = [];
  #paginatedEstablishmentNotificationBytes = 0;
  #paginatedEstablishmentNotificationOverflow:
    | { readonly generation: number | null; readonly throughSequence: number }
    | undefined;
  #paginatedEstablishmentCatchUp:
    { readonly generation: number; readonly afterSequence: number } | undefined;
  #paginatedEstablishmentCatchUpDraining = false;
  #replayingPaginatedEstablishmentNotification = false;
  #lastGoalNotificationInboundSequence = 0;
  #lastGoalNotificationGeneration = 0;
  #lastSettingsObservationInboundSequence = 0;
  #lastSettingsObservationGeneration = 0;
  #lastSettingsObservation: CodexSettingsObservationReceipt | undefined;
  #appliedSettingsObservationInboundSequence = 0;
  #appliedSettingsObservationGeneration = 0;
  #desiredInitializationSettled: Promise<void> | undefined;
  #projectionEpoch = 0;
  #projectionSubscriptionClaimed = false;
  #establishing = false;
  readonly #pendingMcpStartupNotices = new Map<string, {
    readonly generation: number;
    readonly event: Extract<BackendConversationEvent, { readonly type: "notice" }>;
  }>();
  #establishmentSettled: Promise<void> | undefined;
  #establishedGeneration = 0;
  #projectionReconnect?: { generation: number; lifetime: AbortController };
  #subscribedGeneration = 0;
  #policyHistory: {
    readonly reader: CodexHistoryReader;
    readonly capabilities: BackendCapabilityDocument;
    readonly rejectedCatalogSelection?: Pick<CodexExecutionSettingsTuple, "model" | "reasoningEffort">;
    recoveryRequested: boolean;
  } | undefined;
  #snapshotWindow: BackendConversationSnapshot | undefined;
  #projectedItemByNativeCoordinate = new Map<
    string,
    CodexProjectedItemCoordinate
  >();
  #projectedItemCount = 0;
  #projectionSerializedBytes = 0;
  #projectionInstallEpoch = 0;
  #projectionInvalidated = false;
  #terminalErrorRecoveryGeneration: number | undefined;
  #terminalErrorFallbackThread: CodexThread | undefined;
  #failureFencedGeneration: number | undefined;
  #nativeThread: CodexThread | undefined;
  #catalogModelProvider: { readonly generation: number; readonly inboundSequence: number; readonly value: string } | undefined;
  #itemTimestamps: CodexHistoryItemTimestamps = new Map();
  #paginatedHistoryAdapter: CodexPaginatedHistoryAdapter | undefined;
  #paginatedHistoryPreviousCursor: string | undefined;
  #paginatedIdleGuardToken: number | undefined;
  #nextPaginatedIdleGuardToken = 0;
  #pendingCompaction:
    | {
        generation: number;
        readonly dispatchContinuity: string;
        readonly existingCompactionMarkers: ReadonlySet<string>;
        readonly existingTurnIds: ReadonlySet<string>;
        readonly disqualifiedTurnIds: Set<string>;
        observedCompactionTurnId: string | undefined;
        ambiguousSettlement: boolean;
        settled: boolean;
      }
    | undefined;
  #intakeInvalidated:
    | { readonly generation: number; readonly sequence: number }
    | undefined;
  readonly #pendingUnobservedCompletions = new Set<string>();
  #lastObservedStartedTurn:
    | {
        readonly generation: number;
        readonly sequence: number;
        readonly turnId: string;
      }
    | undefined;
  #inflightHeadRecoveryCount = 0;
  readonly #pendingAdmissionAborts = new Set<AbortController>();
  #lastObservedThreadStatus:
    | {
        readonly generation: number;
        readonly sequence: number;
        readonly type: CodexThread["status"]["type"];
      }
    | undefined;
  #lastObservedTurnCompletedSequence:
    | {
        readonly generation: number;
        readonly sequence: number;
      }
    | undefined;
  #nativeTurnById = new Map<string, CodexThread["turns"][number]>();
  #streamingNativeItems = new Map<string, Set<string>>();
  #historyNonce = randomUUID();
  readonly #usageCapture: CodexUsageCapture | undefined;
  #usage: UsageSnapshot = {};
  #usageGeneration = 0;
  #model:
    | {
        readonly provider: string;
        readonly id: string;
        readonly reasoningEffort?: string;
      }
    | undefined;
  // A turn/start with an unknown outcome may have replaced this confirmed
  // tuple. It attributes no usage until a provider observation replaces it.
  #unconfirmedUsageModel: object | undefined;
  // A turn/start in flight may run a different tuple before its receipt
  // updates #model; usage in that window attributes nothing unless unchanged.
  #pendingUsageTuple: { readonly model: string; readonly reasoningEffort: string | null } | undefined;
  readonly #subagentCreationSettings = new Map<string, CodexSubagentParentSettings | null>();
  #subagentSpawningTurn: {
    readonly generation: number;
    readonly turnId: string;
    readonly settings: CodexSubagentParentSettings;
  } | undefined;
  #modelInputModalities: readonly ("text" | "image")[] = ["text"];
  #closing = false;
  #closed = false;
  #closePromise: Promise<void> | undefined;
  #mutationInFlight = false;
  readonly #compactOperations = new Map<
    string,
    "accepted" | "outcome_unknown"
  >();
  readonly #interruptOperations = new ConversationInterruptLedger();
  readonly #onControlReady: CodexConversationHandleInput["onControlReady"];
  #controlLifetime = new AbortController();
  #controlGeneration = 0;
  #controlObservationRevision = 0;
  #lastPositiveActivity: { generation: number; sequence: number } | undefined;
  #controlTurn: { generation: number; turnId: string | null } | undefined;
  // Status can become active before turn/start names the accepted turn. Keep
  // that compatible hint separate from evidence that withdraws start authority.
  #pendingControlStart: {
    readonly generation: number;
    readonly lifetime: AbortSignal;
    blocked: boolean;
    observedTurnId: string | undefined;
  } | undefined;
  #acceptedStop: InterruptConversationInput | undefined;
  #goalPausesInFlight = 0;
  #goalPauseUncertain = false;
  readonly #submitOperations = new Map<
    string,
    | {
        readonly reconciliationToken: string;
        readonly source: SubmitTurnInput["source"];
        readonly selectedSkillId: string | undefined;
        readonly taskContextsFingerprint: string;
        readonly contextExcerptsFingerprint: string;
        readonly attachmentsFingerprint: string;
        readonly state: "outcome_unknown";
      }
    | {
        readonly reconciliationToken: string;
        readonly source: SubmitTurnInput["source"];
        readonly selectedSkillId: string | undefined;
        readonly taskContextsFingerprint: string;
        readonly contextExcerptsFingerprint: string;
        readonly attachmentsFingerprint: string;
        readonly state: "accepted";
        readonly result: SubmitTurnResult;
      }
  >();
  readonly #steerOperations = new Map<
    string,
    | {
        readonly reconciliationToken: string;
        readonly selectedSkillId: string | undefined;
        readonly taskContextsFingerprint: string;
        readonly contextExcerptsFingerprint: string;
        readonly attachmentsFingerprint: string;
        readonly state: "outcome_unknown";
      }
    | {
        readonly reconciliationToken: string;
        readonly selectedSkillId: string | undefined;
        readonly taskContextsFingerprint: string;
        readonly contextExcerptsFingerprint: string;
        readonly attachmentsFingerprint: string;
        readonly state: "accepted";
        readonly result: SteerTurnResult;
      }
  >();

  constructor(input: CodexConversationHandleInput) {
    this.#resolveThreadEnvironment = input.resolveThreadEnvironment ?? (async () => Object.freeze({}));
    this.#onControlReady = input.onControlReady;
    this.binding = input.binding;
    this.#canonicalWorkspacePath = input.canonicalWorkspacePath;
    this.#workspaceId = input.workspaceId;
    this.#opaqueBindingDetail = input.opaqueBindingDetail;
    this.#client = input.client;
    this.#executionSettings = input.executionSettings;
    this.#outputArtifacts = input.outputArtifacts;
    this.#viewedImageCapture = new CodexViewedImageCaptureCoordinator({
      binding: input.binding,
      capture: input.viewedImageCapture,
      onCaptured: () => {
        this.#viewedImageCompletionPending = true;
        this.#projectionWorkQueue.enqueue(() => this.#installCapturedViewedImages());
      },
    });
    this.#fastModeSessions =
      input.fastModeSessions ?? new CodexFastModeSessionRegistry();
    this.#agentToolCliEnvironment =
      input.agentToolCliEnvironment ??
      Object.freeze({
        acquire: async () =>
          Object.freeze({
            availability: "unavailable" as const,
            reason: "unverifiable_thread_context" as const,
          }),
      });
    this.#composerSkillPreferences =
      input.composerSkillPreferences ??
      defaultCodexComposerSkillPreferenceReader;
    this.#validateExecutionSettingsForTurn = input.validateExecutionSettings;
    this.#assertModelPolicyAllowed =
      input.assertModelPolicyAllowed ?? (() => undefined);
    this.#resolveImportedReasoningEffort = input.resolveImportedReasoningEffort;
    this.#serviceTierOffered = input.serviceTierOffered;
    this.#resolveModelInputModalities =
      input.resolveModelInputModalities ?? (async () => ["text"]);
    this.#goalSessions = input.goalSessions;
    this.#managedTui = input.managedTui;
    this.#now = input.now ?? (() => Date.now());
    this.#correlationScope = {
      toolProvenanceKey: copyCodexSubmissionCorrelationKey(
        input.toolProvenanceKey,
      ),
      tenantId: input.binding.tenantId,
      principalId: input.binding.ownerPrincipalId,
      backendInstanceId: input.binding.backendInstanceId,
      nativeThreadId: input.binding.backendConversationId,
      correlationAncestorThreadIds: input.correlationAncestorThreadIds,
    };
    this.#releaseOwnership = input.releaseOwnership;
    this.#runtimeLease = input.client.residency?.retain();
    this.#onError = input.onError ?? (() => undefined);
    this.#usageCapture = input.usageSink.enabled ? new CodexUsageCapture({ sink: input.usageSink, binding: input.binding,
      nativeNamespace: input.nativeNamespace, provenZero: input.usageProvenZero, ancestry: parseCodexBindingDetail(input.opaqueBindingDetail).nativeAncestry,
      onError: error => this.#reportError(error) }) : undefined;

    this.#projectionWorkQueue = new CodexProjectionWorkQueue(() => {
      this.#invalidateProjection("buffer_overflow");
    });
    this.#liveProjectionOverlay = new CodexLiveProjectionOverlay({
      intervalMilliseconds: CODEX_LIVE_PROJECTION_INTERVAL_MILLISECONDS,
      enqueue: (operation) => this.#projectionWorkQueue.enqueue(operation),
      onFlush: (items) => {
        const published = this.#flushLiveProjection(items);
        if (published === false) {
          this.#invalidateProjection("contradictory_state");
        }
        return published;
      },
      onInvalid: () => this.#invalidateProjection("buffer_overflow"),
    });
    this.#interactions = new CodexInteractionBridge({
      router: input.serverRequests,
      nativeNamespace: input.nativeNamespace,
      nativeThreadId: input.binding.backendConversationId,
      ownsRoute: (route) => this.#ownsServerRequestRoute(route),
      emit: (event) => this.#emit(event),
    });
    this.#speedSession = new CodexSpeedSession({
      binding: this.binding, client: this.#client, policy: this.#fastModeSessions,
      goals: this.#goalSessions,
      desired: () => ({ settings: this.#executionSettings.desiredSettings(this.#scope(), this.binding.applicationThreadId),
        revision: this.#executionSettings.desiredRevision(this.#scope(), this.binding.applicationThreadId) }),
      nativeControl: () => this.#closing || this.#closed ? undefined : this.#controlTurn,
      managedTui: () => {
        const state = this.#managedTui?.presentation(this.#scope(), this.binding.applicationThreadId).state.lifecycle;
        return state === "running" || state === "starting";
      },
      validateSelection: async settings => { await this.#validateExecutionSettingsForTurn(settings, this.#nativeCatalogProvider()); },
      assertPolicy: settings => { this.#assertModelPolicyAllowed(settings.model, settings.reasoningEffort); this.#executionSettings.assertExecutionPolicyAllowed(settings); },
      confirmDefaults: (result, generation) => this.#confirmEffective(codexObservedThreadExecutionSettings(result.model,
        result.reasoningEffort, result.serviceTier, result.approvalPolicy, result.approvalsReviewer, result.sandbox), generation),
      withManagedTuiLock: operation => this.#managedTui ? this.#managedTui.withSpeedSettingsLock(this.#scope(), this.binding.applicationThreadId, operation) : operation(),
      verifyManagedTui: async settings => { await this.#managedTui?.verifySpeedSettings(this.#scope(), this.binding.applicationThreadId, settings); },
      changed: () => {
        if (this.#establishedGeneration !== 0 && !this.#closing && !this.#closed) this.#emit({ type: "capabilities_changed", capabilities: this.#capabilities() });
      },
    });
    this.#releaseSpeedSession = this.#fastModeSessions.installController(this.#scope(), this.binding.applicationThreadId, this.#speedSession);
    this.#unsubscribeNotifications = this.#client.subscribeNotifications(
      this.#consumeNotification,
    );
    this.#unsubscribeLifecycle = this.#client.subscribeLifecycle(
      this.#consumeLifecycle,
    );
    this.#unsubscribeManagedTui = this.#managedTui
      ? this.#managedTui.registry.subscribeState((authority) => {
          if (
            authority.scope.tenantId !== this.binding.tenantId ||
            authority.scope.principalId !== this.binding.ownerPrincipalId ||
            authority.applicationThreadId !==
              this.binding.applicationThreadId ||
            authority.backendInstanceId !== this.binding.backendInstanceId ||
            authority.connectionProfileId !==
              this.binding.connectionProfileId ||
            authority.executionEnvironmentId !==
              this.binding.executionEnvironmentId ||
            authority.backendConversationId !==
              this.binding.backendConversationId ||
            this.#establishedGeneration === 0 ||
            this.#closed
          ) {
            return;
          }
          this.#emit({
            type: "capabilities_changed",
            capabilities: this.#capabilities(),
          });
        })
      : () => undefined;
    this.#unsubscribeDesiredSettings = this.#executionSettings.subscribeDesiredSettingsChanged(
      this.#scope(), this.binding.applicationThreadId, () => { this.#recoverAllowedExecutionPolicy(); this.#speedSession.scheduleDefaults(); },
    );
  }

  setProviderFeatureCoordinator(coordinator: ProviderFeatureCoordinator): void {
    this.#speedSession.setCoordinator(coordinator);
  }

  get projectionReconnectLifetime(): AbortSignal | undefined {
    const signal = this.#projectionReconnect?.lifetime.signal;
    return signal?.aborted ? undefined : signal;
  }

  async establishProjection(
    input: EstablishProjectionInput,
  ): Promise<EstablishedBackendProjection> {
    this.#assertOpen();
    if (this.#establishing) {
      throw codexError(
        "invalid_state",
        "The Codex projection is already being reconciled.",
        "codex_projection_already_reconciling",
      );
    }
    if (input.signal.aborted) throw projectionCancelled(input.signal.reason);
    this.#establishing = true;
    this.#pendingMcpStartupNotices.clear();
    this.#resetPaginatedEstablishmentNotifications();
    this.#verifiedGeneratedImagePublicationKeys.clear();
    // One cold-load budget spans metadata, resume, paginated hydration and
    // stabilization retries. A new provider request must not restart the clock.
    const deadlineController = new AbortController();
    const deadline = setTimeout(
      () => deadlineController.abort(new Error("codex_establishment_deadline")),
      CODEX_HISTORY_TIMEOUT_MILLISECONDS,
    );
    const signal = AbortSignal.any([input.signal, deadlineController.signal]);
    const operation = this.#establishProjectionUntilQuiet(signal);
    this.#establishmentSettled = operation.then(
      () => undefined,
      () => undefined,
    );
    let retainPaginatedCatchUp = false;
    try {
      let projection: Pick<CodexStableResumeProjection, "snapshot" | "history">;
      try {
        projection = await operation;
      } catch (error) {
        if (input.signal.aborted) throw projectionCancelled(input.signal.reason);
        if (deadlineController.signal.aborted) {
          throw codexError(
            "unavailable",
            "Codex thread loading did not complete within the request deadline.",
            "codex_establishment_deadline",
            true,
            error,
          );
        }
        const fallback = this.#installExhaustedErrorProjection(error);
        if (!fallback) throw mapCodexReadError(error);
        projection = fallback;
      }
      this.#assertOpen();
      if (this.#policyHistory?.recoveryRequested) {
        throw codexError("unavailable", "Codex activity or execution settings changed while its history was being read.",
          "codex_execution_policy_history_changed", true);
      }
      this.#projectionEpoch += 1;
      this.#projectionSubscriptionClaimed = false;
      const epoch = this.#projectionEpoch;
      const handleSequence = this.#nextHandleSequence - 1;
      retainPaginatedCatchUp =
        this.#paginatedEstablishmentCatchUp !== undefined;
      return {
        handleSequence,
        snapshot: projection.snapshot,
        history: projection.history,
        subscribeFromNext: (listener) => {
          const unsubscribe = this.#subscribeFrom(
            epoch,
            handleSequence,
            listener,
          );
          this.#publishPendingMcpStartupNotices();
          this.#releasePaginatedEstablishmentNotifications();
          return unsubscribe;
        },
      };
    } finally {
      clearTimeout(deadline);
      this.#establishing = false;
      queueMicrotask(() => this.#projectionWorkQueue.enqueue(() => this.#installCapturedViewedImages()));
      this.#establishmentSettled = undefined;
      if (retainPaginatedCatchUp) {
        this.#releasePaginatedEstablishmentNotifications();
      } else {
        this.#resetPaginatedEstablishmentNotifications();
      }
    }
  }

  async #establishProjectionUntilQuiet(
    signal: AbortSignal,
  ): Promise<Pick<CodexStableResumeProjection, "snapshot" | "history">> {
    for (
      let attempt = 0;
      attempt < MAXIMUM_ESTABLISHMENT_ATTEMPTS;
      attempt += 1
    ) {
      let resumed: CodexStableResumeProjection;
      try {
        resumed = await this.#readResumeUntilQuiet(signal);
      } catch (error) {
        if (error instanceof BackendError && error.backendCode === "codex_execution_policy_history_changed" &&
            attempt < MAXIMUM_ESTABLISHMENT_ATTEMPTS - 1) {
          continue;
        }
        const recoveryGeneration = this.#terminalErrorRecoveryGeneration;
        const lifecycle = this.#client.lifecycleSnapshot();
        if (
          recoveryGeneration === undefined ||
          lifecycle.state !== "ready" ||
          lifecycle.generation !== recoveryGeneration
        ) {
          throw error;
        }
        if (
          (error instanceof BackendError &&
            error.backendCode === "codex_projection_not_quiet") ||
          attempt === MAXIMUM_ESTABLISHMENT_ATTEMPTS - 1
        ) {
          throw codexError(
            "unavailable",
            "Codex history did not become stable during error reconciliation.",
            "codex_projection_not_quiet",
            true,
            error,
          );
        }
        continue;
      }
      this.#assertEstablishmentMayContinue(signal);
      this.#assertCurrentReceipt(resumed.generation);
      if (this.#policyHistory) {
        return { snapshot: resumed.snapshot, history: resumed.history };
      }
      const goalNotificationSequenceBeforeRefresh =
        this.#lastGoalNotificationGeneration === resumed.generation
          ? this.#lastGoalNotificationInboundSequence
          : 0;
      // Authoritative Goal reread before advertising current state. Failures
      // withdraw the feature rather than projecting malformed native state.
      await this.#refreshGoalProjection(signal);
      await this.#drainPendingSettingsObservation(signal);
      this.#assertEstablishmentMayContinue(signal);
      this.#assertCurrentReceipt(resumed.generation);
      if (this.#establishmentMutationRequiresRetry(resumed)) {
        continue;
      }
      if (
        this.#lastGoalNotificationGeneration === resumed.generation &&
        this.#lastGoalNotificationInboundSequence >
          goalNotificationSequenceBeforeRefresh
      ) {
        const trailingGoalNotificationSequence =
          this.#lastGoalNotificationInboundSequence;
        await this.#refreshGoalProjection(signal);
        await this.#drainPendingSettingsObservation(signal);
        this.#assertEstablishmentMayContinue(signal);
        this.#assertCurrentReceipt(resumed.generation);
        if (this.#establishmentMutationRequiresRetry(resumed)) {
          continue;
        }
        if (
          this.#lastGoalNotificationGeneration === resumed.generation &&
          this.#lastGoalNotificationInboundSequence >
            trailingGoalNotificationSequence
        ) {
          // Goal churn must not make otherwise-stable history unavailable.
          // The registry coalesces this invalidation with a trailing reread.
          this.#invalidateGoalProjection();
        }
      }
      return { snapshot: resumed.snapshot, history: resumed.history };
    }
    throw codexError(
      "unavailable",
      "Codex history did not become stable during reconciliation.",
      "codex_projection_not_quiet",
      true,
    );
  }

  async history(input: HistoryPageInput): Promise<BackendHistoryPage> {
    this.#assertOpen();
    if (this.#policyHistory) return await this.#policyHistory.reader.history(input);
    input.signal?.throwIfAborted();
    const snapshot = this.#snapshotWindow;
    const nativeThread = this.#nativeThread;
    if (!snapshot || !nativeThread) {
      throw codexError(
        "invalid_state",
        "Codex history is not established.",
        "codex_history_not_established",
      );
    }
    if (this.#projectionInvalidated) {
      throw codexError(
        "unavailable",
        "Codex history must be reconciled before paging.",
        "codex_history_reconciliation_required",
        true,
      );
    }
    const lifecycle = this.#client.lifecycleSnapshot();
    if (
      lifecycle.state !== "ready" ||
      lifecycle.generation !== this.#establishedGeneration
    ) {
      throw codexError(
        "unavailable",
        "Codex history must be reconciled with the current daemon generation.",
        "codex_history_reconciliation_required",
        true,
      );
    }
    if (
      !Number.isSafeInteger(input.limit) ||
      input.limit <= 0 ||
      input.limit > HISTORY_PAGE_LIMIT
    ) {
      throw codexError(
        "rejected",
        "The requested Codex history page size is invalid.",
        "codex_history_page_limit_invalid",
      );
    }
    if (nativeThread.historyMode === "paginated") {
      const adapter = this.#paginatedHistoryAdapter;
      if (!adapter) {
        throw codexError(
          "invalid_state",
          "Codex paginated history is not established.",
          "codex_history_not_established",
        );
      }
      const expectedGeneration = this.#establishedGeneration;
      const assertPageCurrent = () => {
        this.#assertOpen();
        const lifecycle = this.#client.lifecycleSnapshot();
        if (
          this.#projectionInvalidated ||
          this.#paginatedHistoryAdapter !== adapter ||
          this.#establishedGeneration !== expectedGeneration ||
          lifecycle.state !== "ready" ||
          lifecycle.generation !== expectedGeneration
        ) {
          throw codexError(
            "unavailable",
            "Codex history changed while the page was loading.",
            "codex_history_reconciliation_required",
            true,
          );
        }
      };
      if (input.cursor === undefined) {
        const resolvePreviousCursor = adapter.captureCurrentCursorResolver();
        const projection = await this.#projectNativeHistorySliceDurably(
          nativeThread,
          nativeThread.turns.length,
          input.limit, new Map(), {
            signal: input.signal,
            beforeCapture: assertPageCurrent,
          },
        );
        assertPageCurrent();
        const retainedNativeTurnIds = nativeThread.turns
          .slice(projection.startNativeTurnIndex)
          .map(({ id }) => id);
        return historyPage(
          projection.snapshot,
          projection.snapshot.orderedBackendTurnIds,
          resolvePreviousCursor(retainedNativeTurnIds),
        );
      }
      try {
        const page = await adapter.page(
          input.cursor,
          input.limit,
          input.signal,
        );
        // Older provider cursors retain their authority while the live tail
        // advances. Only replacement of that authority or its daemon generation
        // invalidates this request; ordinary live projection installs do not.
        assertPageCurrent();
        const projection = await this.#projectNativeHistorySliceDurably(
          page.thread,
          page.thread.turns.length,
          input.limit, new Map(), {
            signal: input.signal,
            beforeCapture: assertPageCurrent,
          },
          page.itemTimestamps,
        );
        assertPageCurrent();
        return historyPage(
          projection.snapshot,
          projection.snapshot.orderedBackendTurnIds,
          adapter.cursorAfterProjection(page, projection.startNativeTurnIndex),
        );
      } catch (error) {
        throw mapCodexReadError(error);
      }
    }
    if (nativeThread.historyMode !== "legacy") {
      throw codexError(
        "incompatible_protocol",
        "Codex returned an unknown history mode.",
        "codex_history_mode_invalid",
      );
    }
    const beforeNativeTurnIndex =
      input.cursor === undefined
        ? nativeThread.turns.length
        : this.#parseHistoryCursor(input.cursor);
    const projection = await this.#projectNativeHistorySliceDurably(
      nativeThread,
      beforeNativeTurnIndex,
      input.limit, new Map(), { signal: input.signal },
    );
    const turnIds = projection.snapshot.orderedBackendTurnIds;
    return historyPage(
      projection.snapshot,
      turnIds,
      projection.startNativeTurnIndex > 0
        ? this.#historyCursor(projection.startNativeTurnIndex)
        : undefined,
    );
  }

  async locateTurn(input: LocateTurnInput): Promise<LocateTurnResult> {
    this.#assertOpen();
    if (this.#policyHistory) return await this.#policyHistory.reader.locateTurn(input);
    input.signal?.throwIfAborted();
    if (this.#projectionInvalidated) {
      throw codexError(
        "unavailable",
        "Codex history must be reconciled before locating a turn.",
        "codex_history_reconciliation_required",
        true,
      );
    }
    if (
      !Number.isSafeInteger(input.maximumTurnCandidates) ||
      input.maximumTurnCandidates <= 0
    ) {
      throw codexError(
        "rejected",
        "The requested Codex turn lookup limit is invalid.",
        "codex_turn_lookup_limit_invalid",
      );
    }
    const nativeThread = this.#nativeThread;
    if (!this.#snapshotWindow || !nativeThread) {
      throw codexError(
        "invalid_state",
        "Codex history is not established.",
        "codex_history_not_established",
      );
    }
    const lifecycle = this.#client.lifecycleSnapshot();
    if (
      lifecycle.state !== "ready" ||
      lifecycle.generation !== this.#establishedGeneration
    ) {
      throw codexError(
        "unavailable",
        "Codex history must be reconciled with the current daemon generation.",
        "codex_history_reconciliation_required",
        true,
      );
    }
    const signal = input.signal ?? new AbortController().signal;
    try {
      if (nativeThread.historyMode === "paginated") {
        const adapter = this.#paginatedHistoryAdapter;
        if (!adapter) {
          throw codexError(
            "unavailable",
            "Codex paginated history must be reconciled before locating a turn.",
            "codex_history_reconciliation_required",
            true,
          );
        }
        const located = await adapter.locateTurn(
          {
            matchesBackendTurnId: input.matchesBackendTurnId,
            maximumTurnCandidates: input.maximumTurnCandidates,
          },
          signal,
        );
        if (located.status !== "found") return located;
        return await this.#projectLocatedTurn(nativeThread, located.turn, signal, located.itemTimestamps);
      }
      if (nativeThread.historyMode !== "legacy") {
        throw codexError(
          "incompatible_protocol",
          "Codex returned an unknown history mode.",
          "codex_history_mode_invalid",
        );
      }
      let examined = 0;
      for (let index = nativeThread.turns.length - 1; index >= 0; index -= 1) {
        if (examined >= input.maximumTurnCandidates) {
          return { status: "search_limit_reached" };
        }
        const turn = nativeThread.turns[index]!;
        examined += 1;
        if (
          !input.matchesBackendTurnId(
            codexBackendTurnId(nativeThread.id, turn.id),
          )
        ) {
          continue;
        }
        return await this.#projectLocatedTurn(nativeThread, turn, signal);
      }
      return { status: "not_found" };
    } catch (error) {
      throw mapCodexReadError(error);
    }
  }

  async #projectLocatedTurn(
    sourceThread: CodexThread,
    turn: CodexTurn,
    signal: AbortSignal,
    itemTimestamps: CodexHistoryItemTimestamps = this.#itemTimestamps,
  ): Promise<LocateTurnResult> {
    const thread: CodexThread = {
      ...sourceThread,
      status:
        activeNativeTurnId(sourceThread) === turn.id
          ? { type: "active", activeFlags: [] }
          : { type: "idle" },
      turns: [turn],
    };
    const projection = await this.#projectNativeHistorySliceDurably(
      thread,
      1,
      1, new Map(), { signal }, itemTimestamps,
    );
    const turnIds = projection.snapshot.orderedBackendTurnIds;
    if (turnIds.length === 0) return { status: "not_found" };
    if (turnIds.length !== 1) {
      throw codexError(
        "incompatible_protocol",
        "Codex projected an invalid targeted history result.",
        "codex_turn_lookup_projection_invalid",
      );
    }
    return {
      status: "found",
      page: historyPage(projection.snapshot, turnIds, undefined),
    };
  }

  async backendCapabilities(): Promise<BackendCapabilityDocument> {
    this.#assertOpen();
    if (this.#model) {
      await this.#refreshModelInputModalities(this.#model.id);
    }
    return this.#capabilities();
  }

  readonly #recoverAllowedExecutionPolicy = (): void => {
    const history = this.#policyHistory;
    if (!history || history.recoveryRequested || this.#closing || this.#closed) return;
    try {
      if (!this.#hasAllowedExecutionPolicy()) return;
      const desired = this.#executionSettings.desiredSettings(this.#scope(), this.binding.applicationThreadId);
      if (history.rejectedCatalogSelection?.model === desired?.model &&
          history.rejectedCatalogSelection?.reasoningEffort === desired?.reasoningEffort) return;
      history.recoveryRequested = true;
      // Durable settings edits must wake a history-only projection even when
      // the mutation gateway only publishes its cached actor snapshot.
      this.#emit({ type: "resnapshot_required", reason: "contradictory_state" });
    } catch (error) {
      if (!isExecutionPolicyRejected(error)) this.#reportError(error);
    }
  };

  #hasAllowedExecutionPolicy(): boolean {
    const desired = this.#executionSettings.desiredSettings(this.#scope(), this.binding.applicationThreadId);
    if (!desired) return false;
    try {
      this.#executionSettings.assertExecutionPolicyAllowed(desired);
      this.#assertModelPolicyAllowed(desired.model, desired.reasoningEffort);
      return true;
    } catch (error) {
      if (isExecutionPolicyRejected(error)) return false;
      throw error;
    }
  }

  #capabilities(): BackendCapabilityDocument {
    if (this.#policyHistory) return this.#policyHistory.capabilities;
    const forkSettings = this.#executionSettings.forkSettingsEligibility(
      this.#scope(),
      this.binding.applicationThreadId,
    );
    const effectiveSettings =
      forkSettings.availability === "available"
        ? {
            model: {
              // Available branching means this complete tuple is the durable,
              // policy-allowed inheritance authority. Keep the advertised
              // checkpoint settings on that same authority even when a new,
              // empty Codex thread cannot yet be resumed to populate #model.
              provider: this.binding.connectionProfileId,
              id: forkSettings.settings.model,
            },
            thinkingLevel: forkSettings.settings.reasoningEffort,
          }
        : this.#model
          ? {
              model: {
                // The stable model catalog has no native provider discriminator.
                // Use the immutable normalized connection namespace consistently
                // for both catalog and effective settings.
                provider: this.binding.connectionProfileId,
                id: this.#model.id,
              },
              ...(this.#model.reasoningEffort
                ? { thinkingLevel: this.#model.reasoningEffort }
                : {}),
            }
          : {};
    return {
      revision: `codex-c5:${this.#establishedGeneration}:${this.#model?.provider ?? ""}:${this.#model?.id ?? ""}:${this.#model?.reasoningEffort ?? ""}:${this.#modelInputModalities.join(",")}:${forkSettings.availability}:${forkSettings.settingsRevision}`,
      actions: ["rename", "compact"],
      deliveryModes: ["submit", "steer"],
      steerTarget: "turn",
      composerAttachments: {
        fileStaging: true,
        nativeImage:
          this.#model !== undefined &&
          this.#modelInputModalities.includes("image"),
      },
      nonblockingQuestions: true,
      providerOutputArtifacts: { nativeImage: true },
      supportsHistory: true,
      branching:
        forkSettings.availability === "available"
          ? {
              availability: "available",
              boundaries: [
                "latest_completed",
                "selected_completed_turn",
                "latest_provider_snapshot",
              ],
              method: "provider_native",
              sourceMustBeIdle: false,
              settingsInheritance: "application_applied",
              fidelity: {
                instructions: true,
                messages: true,
                toolCalls: true,
                toolResults: true,
                compaction: true,
                attachments: true,
                settings: true,
                limitations: [
                  {
                    text: "Codex native archive may archive spawned descendants, and native delete may permanently delete them. Sedes top-level placement does not sever this native ancestry.",
                  },
                ],
              },
              childIdentity: "provider_assigned",
              creationRecovery: "potentially_unknown",
            }
          : {
              availability: "unavailable",
              reason: {
                text:
                  forkSettings.reason === "external_custom"
                    ? "This Codex thread uses execution settings Sedes cannot safely inherit."
                    : forkSettings.reason === "policy_disallowed"
                      ? "This Codex thread uses execution settings that are no longer allowed."
                      : "Wait for Codex to confirm this thread's effective settings before forking.",
              },
            },
      interactionKinds: [
        "choice",
        "confirmation",
        "text_input",
        "editor",
        "decision",
        "questionnaire",
        "form",
      ],
      usageAccounting: "supported",
      turnThroughput: "unsupported",
      liveSpeechStarts: { final: true, provisional: true },
      usageSections: ["context"],
      effectiveSettings,
    };
  }

  #observeCatalogProvider(value: string, generation: number, inboundSequence: number): void {
    const current = this.#catalogModelProvider;
    if (!current || current.generation < generation ||
        (current.generation === generation && current.inboundSequence <= inboundSequence)) {
      this.#catalogModelProvider = { value, generation, inboundSequence };
    }
  }

  /** Provider identity is native thread metadata, never the daemon default or browser namespace. */
  #nativeCatalogProvider(): string {
    const lifecycle = this.#client.lifecycleSnapshot();
    const provider = this.#catalogModelProvider;
    if (!provider || lifecycle.state !== "ready" || provider.generation !== lifecycle.generation) {
      throw codexError("unavailable", "The Codex thread provider is not resolved.", "codex_thread_model_provider_unresolved", true);
    }
    return provider.value;
  }

  async #refreshModelInputModalities(
    model: string,
    fresh = false,
  ): Promise<void> {
    const inputModalities = await this.#resolveModelInputModalities(
      model,
      fresh,
      this.#nativeCatalogProvider(),
    );
    if (this.#model?.id === model) {
      this.#modelInputModalities = inputModalities;
    }
  }

  async usage(): Promise<UsageSnapshot> {
    this.#assertOpen();
    if (this.#policyHistory) return {};
    const lifecycle = this.#client.lifecycleSnapshot();
    if (
      lifecycle.state !== "ready" ||
      lifecycle.generation !== this.#establishedGeneration
    ) {
      return {};
    }
    return structuredClone(this.#usage);
  }

  async readCurrent(): Promise<{
    readonly snapshot: BackendConversationSnapshot;
    readonly usage: UsageSnapshot;
  }> {
    this.#assertOpen();
    if (this.#policyHistory) {
      const projection = await this.#policyHistory.reader.readSnapshot({
        signal: new AbortController().signal,
      });
      return { snapshot: projection.snapshot, usage: {} };
    }
    if (this.#snapshotWindow) {
      const lifecycle = this.#client.lifecycleSnapshot();
      const runState =
        lifecycle.state === "ready" &&
        lifecycle.generation === this.#establishedGeneration
          ? this.#snapshotWindow.runState
          : (lifecycleRunState(lifecycle) ?? "reconciling");
      const snapshot = structuredClone(this.#snapshotWindow);
      snapshot.runState = runState;
      if (runState !== "running") {
        delete snapshot.activeBackendTurnId;
      }
      return {
        snapshot,
        usage:
          lifecycle.state === "ready" &&
          lifecycle.generation === this.#establishedGeneration
            ? structuredClone(this.#usage)
            : {},
      };
    }
    if (this.#establishing && this.#establishmentSettled) {
      await this.#establishmentSettled;
      if (this.#snapshotWindow) return await this.readCurrent();
    }
    const established = await this.establishProjection({
      signal: new AbortController().signal,
    });
    return {
      snapshot: established.snapshot,
      usage: structuredClone(this.#usage),
    };
  }

  async captureSubmissionRetryAnchor(): Promise<string> {
    this.#assertOpen();
    await this.#notificationWork;
    const lifecycle = this.#client.lifecycleSnapshot();
    if (
      lifecycle.state !== "ready" ||
      lifecycle.generation !== this.#establishedGeneration ||
      !this.#nativeThread
    ) {
      throw codexError(
        "unavailable",
        "Codex must be reconciled before a submission can start.",
        "codex_submission_anchor_reconciliation_required",
        true,
      );
    }
    if (this.#nativeThread.status.type === "active") {
      throw codexError(
        "invalid_state",
        "A new Codex turn cannot start while the thread is active.",
        "codex_submission_anchor_thread_active",
      );
    }
    // Anchor from the cached authoritative thread rather than a full
    // thread/read: on large rollouts that read dominates queue dispatch
    // latency. The cached thread is applied through this handle's
    // notification stream at the established generation, and Codex history
    // is append-only with content-derived terminal identities, so if the
    // cache ever trails the daemon the anchor simply cannot match at
    // reconciliation — the outcome degrades to unresolved (fail closed),
    // never to a false not_accepted. The Pi backend anchors from local
    // authoritative session state the same way.
    return serializeCodexSubmissionRetryAnchor(this.#nativeThread);
  }

  async submit(input: SubmitTurnInput): Promise<SubmitTurnResult> {
    this.#assertOpen();
    // Fail fast on synchronous intake evidence before waiting on queued
    // notification work (e.g. a held generated-image publication) so an
    // already-busy, invalidated, or recovering thread rejects immediately.
    const hasReplayReceipt = this.#submitOperations.has(
      input.applicationOperationId,
    );
    if (this.#establishedGeneration !== 0 && !hasReplayReceipt) {
      this.#assertSynchronousIntakeNotBlocking(true);
    }
    if (!hasReplayReceipt && this.#pendingNotificationWork > 0) {
      await this.#awaitNotificationWorkAbortable(true);
    } else {
      await this.#notificationWork;
    }
    if (!hasDeliverableComposerInput(input)) {
      throw codexError(
        "rejected",
        "The Codex submission input is empty.",
        "codex_submission_empty",
      );
    }
    return await this.#withMutation(async () => {
      const taskContextsFingerprint = codexTaskContextMutationFingerprint(
        input.taskContexts,
        "submit",
      );
      const contextExcerptsFingerprint = codexContextExcerptMutationFingerprint(
        input.contextExcerpts,
        "submit",
      );
      const attachmentsFingerprint = stagedAttachmentFingerprint(
        input.attachments,
      );
      let submissionBoundaryCrossed = false;
      const previous = this.#submitOperations.get(input.applicationOperationId);
      if (previous) {
        if (
          previous.reconciliationToken !== input.reconciliationToken ||
          !sameSubmissionSource(previous.source, input.source) ||
          previous.selectedSkillId !== input.selectedSkillId ||
          previous.taskContextsFingerprint !== taskContextsFingerprint ||
          previous.contextExcerptsFingerprint !== contextExcerptsFingerprint ||
          previous.attachmentsFingerprint !== attachmentsFingerprint
        ) {
          throw codexError(
            "rejected",
            "The Codex submission operation was replayed with another identity.",
            "codex_submission_replay_mismatch",
          );
        }
        if (previous.state === "outcome_unknown") {
          throw mutationOutcomeUnknown("submit");
        }
        return previous.result;
      }
      const thread = this.#assertMutableProjection();
      if (thread.status.type === "active") {
        throw codexError(
          "invalid_state",
          "A Codex turn is already active.",
          "codex_turn_already_active",
        );
      }
      const clientUserMessageId = codexClientUserMessageId({
        ...this.#correlationScope,
        applicationOperationId: input.applicationOperationId,
        reconciliationToken: input.reconciliationToken,
      });
      let turnStartDispatched = false;
      try {
        const executionSnapshot =
          await this.#executionSettings.freezeOperationSnapshot(this.#scope(), {
            applicationThreadId: this.binding.applicationThreadId,
            applicationOperationId: input.applicationOperationId,
            source: input.source,
            now: this.#now(),
          });
        const executionSettings = executionSnapshot.settings;
        const validatedInputModalities =
          await this.#validateExecutionSettingsForTurn(executionSettings, this.#nativeCatalogProvider());
        const inputModalities =
          validatedInputModalities ??
          (await this.#resolveModelInputModalities(
            executionSettings.model,
            true,
            this.#nativeCatalogProvider(),
          ));
        if (this.#model?.id === executionSettings.model) {
          this.#modelInputModalities = inputModalities;
        }
        const pathCarrierAttachments = inputModalities.includes("image")
          ? input.attachments.filter(({ kind }) => kind === "file")
          : input.attachments;
        const providerPolicy = codexExecutionPolicy(executionSettings).turn;
        const selectedSkill = input.selectedSkillId
          ? await resolveCodexSkill(
              this.#client,
              this.#canonicalWorkspacePath,
              input.selectedSkillId,
              this.#composerSkillPreferences.read(this.#scope())
                .showOpenAIComposerSkills,
            ).catch((error: unknown) => {
              if (
                error instanceof Error &&
                error.message === "codex_skill_unavailable"
              ) {
                throw error;
              }
              throw mapCodexReadError(error);
            })
          : undefined;
        const idleProof =
          await this.#confirmPaginatedIdleBeforeMutation(true);
        const confirmedThread = this.#assertSynchronousMutationAdmission({
          requireIdle: true,
          expectedGeneration: idleProof.expectedGeneration,
          expectedHeadTurnId: idleProof.expectedHeadTurnId,
          expectedLastPositiveActivity: idleProof.expectedLastPositiveActivity,
          expectedTurnCompletedSequence:
            idleProof.expectedTurnCompletedSequence,
          expectedObservedThreadStatus: idleProof.expectedObservedThreadStatus,
          expectedGuardToken: idleProof.confirmedGuardToken,
          checkExpectedState: idleProof.checkExpectedState,
        });
        const settingsObservationSequenceBeforeRequest =
          this.#lastSettingsObservationGeneration ===
          this.#establishedGeneration
            ? this.#lastSettingsObservationInboundSequence
            : 0;
        this.#pendingUsageTuple = { model: executionSettings.model, reasoningEffort: executionSettings.reasoningEffort ?? null };
        const controlStart = {
          generation: this.#controlGeneration,
          lifetime: this.#controlLifetime.signal,
          blocked: false,
          observedTurnId: undefined as string | undefined,
        };
        this.#pendingControlStart = controlStart;
        turnStartDispatched = true;
        const response = await this.#client.requestWithReceipt(
          codexTurnStartMethod,
          {
            threadId: confirmedThread.id,
            clientUserMessageId,
            input: [
              ...(selectedSkill
                ? [
                    {
                      type: "skill" as const,
                      name: selectedSkill.name,
                      path: selectedSkill.path,
                    },
                  ]
                : []),
              ...(pathCarrierAttachments.length > 0
                ? [
                    {
                      type: "text" as const,
                      text: stagedAttachmentManifest({
                        key: this.#correlationScope.toolProvenanceKey,
                        correlation: clientUserMessageId,
                        attachments: pathCarrierAttachments,
                      }),
                      text_elements: [],
                    },
                  ]
                : []),
              ...(input.contextExcerpts.length > 0
                ? [
                    {
                      type: "text" as const,
                      text: codexContextExcerptCarrier({
                        toolProvenanceKey:
                          this.#correlationScope.toolProvenanceKey,
                        clientUserMessageId,
                        contextExcerpts: input.contextExcerpts,
                      }),
                      text_elements: [],
                    },
                  ]
                : []),
              ...(input.text.trim().length > 0
                ? [
                    {
                      type: "text" as const,
                      text: input.text,
                      text_elements: [],
                    },
                  ]
                : []),
              ...(inputModalities.includes("image")
                ? input.attachments
                    .filter(({ kind }) => kind === "image")
                    .map(({ agentPath }) => ({
                      type: "localImage" as const,
                      path: agentPath,
                    }))
                : []),
            ],
            model: executionSettings.model,
            serviceTier: encodeCodexServiceTier(executionSettings.serviceTier),
            effort: executionSettings.reasoningEffort,
            approvalPolicy: providerPolicy.approvalPolicy,
            approvalsReviewer: providerPolicy.approvalsReviewer,
            sandboxPolicy: providerPolicy.sandboxPolicy,
          },
          { timeoutMilliseconds: REQUEST_TIMEOUT_MILLISECONDS, runtimeCorrelation: { kind: "start", applicationOperationId: input.applicationOperationId, applicationThreadId: this.binding.applicationThreadId } },
        );
        submissionBoundaryCrossed = true;
        if (
          idleProof.confirmedGuardToken !== undefined &&
          this.#paginatedIdleGuardToken === idleProof.confirmedGuardToken
        ) {
          this.#paginatedIdleGuardToken = undefined;
        }
        this.#pendingUsageTuple = undefined;
        this.#assertMutationReceipt(response.generation);
        if (
          this.#lastSettingsObservationGeneration !== response.generation ||
          this.#lastSettingsObservationInboundSequence <=
            settingsObservationSequenceBeforeRequest
        ) {
          // A successful current-generation turn/start receipt confirms the
          // exact immutable tuple used to create that turn. Prefer any full
          // settings notification that raced the response; otherwise the
          // receipt is the authoritative confirmation boundary. Populate the
          // handle-local tuple as well as durable effective settings: an empty
          // provider-created thread cannot be resumed before its first turn,
          // so #model is otherwise still unresolved when that turn is steered.
          const capabilitiesRevisionBeforeConfirmation =
            this.#capabilities().revision;
          this.#model = {
            provider: confirmedThread.modelProvider,
            id: executionSettings.model,
            reasoningEffort: executionSettings.reasoningEffort,
          };
          this.#modelInputModalities = inputModalities;
          this.#confirmEffective(
            {
              model: executionSettings.model,
              reasoningEffort: executionSettings.reasoningEffort,
              serviceTier: executionSettings.serviceTier,
              serviceTierClassification: "recognized",
              sandboxMode: executionSettings.sandboxMode,
              sandboxClassification: "recognized",
              networkAccess: executionSettings.networkAccess,
              networkClassification: "recognized",
              approvalPolicy: executionSettings.approvalPolicy,
              approvalPolicyClassification: "recognized",
              approvalReviewer: executionSettings.approvalReviewer,
              approvalReviewerClassification: "recognized",
              policyObservation: "complete",
            },
            response.generation,
          );
          const confirmedCapabilities = this.#capabilities();
          if (
            confirmedCapabilities.revision !==
            capabilitiesRevisionBeforeConfirmation
          ) {
            this.#emit({
              type: "capabilities_changed",
              capabilities: confirmedCapabilities,
            });
          }
        }
        const acceptedTurn = materializeAcceptedTurn(response.result.turn);
        const latestSettings = this.#lastSettingsObservation;
        const spawningSettings = {
          model: executionSettings.model,
          reasoningEffort: executionSettings.reasoningEffort ?? null,
        };
        // Only our exact successful turn/start confirms the running turn's tuple.
        // Resume and external thread settings describe current defaults instead.
        const observedTurn = this.#nativeTurnById.get(acceptedTurn.id);
        this.#subagentSpawningTurn = acceptedTurn.status === "inProgress" &&
          (!observedTurn || observedTurn.status === "inProgress") &&
          (latestSettings?.generation !== response.generation ||
            latestSettings.inboundSequence <= settingsObservationSequenceBeforeRequest ||
            (latestSettings.settings.model === spawningSettings.model &&
              (latestSettings.settings.reasoningEffort ?? null) === spawningSettings.reasoningEffort))
          ? { generation: response.generation, turnId: acceptedTurn.id, settings: spawningSettings }
          : undefined;
        if (acceptedTurn.status === "inProgress" && (!observedTurn || observedTurn.status === "inProgress") &&
            !this.#nativeThread?.turns.some(turn => turn.id === acceptedTurn.id && turn.status !== "inProgress") &&
            this.#controlGeneration === response.generation && controlStart.generation === response.generation &&
            this.#controlLifetime.signal === controlStart.lifetime && !controlStart.lifetime.aborted &&
            !controlStart.blocked &&
            (controlStart.observedTurnId === undefined || controlStart.observedTurnId === acceptedTurn.id)) {
          this.#controlTurn = { generation: response.generation, turnId: acceptedTurn.id };
          this.#speedSession.started(response.generation, acceptedTurn.id, executionSettings);
        }
        // turn/start notifications are delivered on the same app-server
        // connection and may precede the request receipt. In particular, the
        // user item can already be present while the stable receipt still
        // contains only an identity-only turn. Treat the receipt as an
        // ensure-started delta over the current generation instead of
        // replacing newer notification-derived state.
        const currentThread = this.#assertMutableProjection();
        const alreadyObserved = currentThread.turns.some(
          ({ id }) => id === acceptedTurn.id,
        );
        const updatedThread: CodexThread = alreadyObserved
          ? currentThread
          : {
              ...currentThread,
              status: { type: "active", activeFlags: [] },
              turns: [...currentThread.turns, acceptedTurn],
            };
        // #installAndEmitTurnStart already projects the full thread and
        // proves the accepted turn projectable (it throws otherwise); the
        // backend turn identity is a pure hash of the native identity, so a
        // second full-history projection here would be pure latency on
        // large rollouts. The already-observed turn reached this handle
        // through the notification path, which only installs projected
        // state.
        const acceptedBackendTurnId = alreadyObserved
          ? codexBackendTurnId(currentThread.id, acceptedTurn.id)
          : this.#installAndEmitTurnStart(updatedThread, acceptedTurn.id);
        const result = {
          accepted: true,
          reconciliationToken: input.reconciliationToken,
          completionCorrelation: input.applicationOperationId,
          backendTurnId: acceptedBackendTurnId,
        } satisfies SubmitTurnResult;
        rememberBoundedReceipt(this.#submitOperations, input.applicationOperationId, {
          reconciliationToken: input.reconciliationToken,
          source: input.source,
          selectedSkillId: input.selectedSkillId,
          taskContextsFingerprint,
          contextExcerptsFingerprint,
          attachmentsFingerprint,
          state: "accepted",
          result,
        }, settledCodexSubmission);
        return result;
      } catch (error) {
        this.#pendingUsageTuple = undefined;
        if (
          turnStartDispatched &&
          !submissionBoundaryCrossed &&
          error instanceof CodexRpcDeliveryError &&
          error.delivery === "sent_outcome_unknown"
        ) {
          this.#unconfirmedUsageModel = this.#model;
        }
        if (
          submissionBoundaryCrossed ||
          (turnStartDispatched &&
            error instanceof CodexRpcDeliveryError &&
            error.delivery === "sent_outcome_unknown")
        ) {
          rememberBoundedReceipt(this.#submitOperations, input.applicationOperationId, {
            reconciliationToken: input.reconciliationToken,
            source: input.source,
            selectedSkillId: input.selectedSkillId,
            taskContextsFingerprint,
            contextExcerptsFingerprint,
            attachmentsFingerprint,
            state: "outcome_unknown",
          }, settledCodexSubmission);
        }
        const mapped = mapCodexMutationError(
          error,
          "submit",
          turnStartDispatched,
        );
        if (!submissionBoundaryCrossed || mapped.crossedSubmissionBoundary) {
          throw mapped;
        }
        throw new BackendError(
          {
            category: mapped.category,
            retryable: mapped.retryable,
            crossedSubmissionBoundary: true,
            safeMessage: mapped.safeMessage,
            ...(mapped.backendCode ? { backendCode: mapped.backendCode } : {}),
            ...(mapped.steerRejectionReason
              ? { steerRejectionReason: mapped.steerRejectionReason }
              : {}),
          },
          {
            cause: mapped,
            ...(mapped.lateMutationReconciliation
              ? {
                  lateMutationReconciliation: mapped.lateMutationReconciliation,
                }
              : {}),
          },
        );
      } finally {
        this.#pendingControlStart = undefined;
      }
    });
  }

  async steer(input: SteerTurnInput): Promise<SteerTurnResult> {
    if (input.target.kind !== "turn") {
      throw new BackendError({
        category: "invalid_state",
        retryable: false,
        crossedSubmissionBoundary: false,
        safeMessage: "This backend requires an exact turn steering target.",
      });
    }
    const expectedBackendTurnId = input.target.turnId;
    this.#assertOpen();
    await this.#notificationWork;
    if (!hasDeliverableComposerInput(input)) {
      throw codexError(
        "rejected",
        "The Codex steering input is empty.",
        "codex_steer_empty",
      );
    }
    return await this.#withMutation(async () => {
      const taskContextsFingerprint = codexTaskContextMutationFingerprint(
        input.taskContexts,
        "steer",
      );
      const contextExcerptsFingerprint = codexContextExcerptMutationFingerprint(
        input.contextExcerpts,
        "steer",
      );
      const attachmentsFingerprint = stagedAttachmentFingerprint(
        input.attachments,
      );
      const previous = this.#steerOperations.get(input.applicationOperationId);
      if (previous) {
        if (
          previous.reconciliationToken !== input.reconciliationToken ||
          previous.selectedSkillId !== input.selectedSkillId ||
          previous.taskContextsFingerprint !== taskContextsFingerprint ||
          previous.contextExcerptsFingerprint !== contextExcerptsFingerprint ||
          previous.attachmentsFingerprint !== attachmentsFingerprint
        ) {
          throw codexError(
            "rejected",
            "The Codex steering operation was replayed with another identity.",
            "codex_steer_replay_mismatch",
          );
        }
        if (previous.state === "outcome_unknown") {
          throw mutationOutcomeUnknown("steer");
        }
        if (
          previous.result.status === "pending_materialization" &&
          this.#steerMaterialized(
            input.applicationOperationId,
            previous.result.backendTurnId,
          )
        ) {
          const accepted = {
            ...previous.result,
            status: "accepted",
            backendTurnId: expectedBackendTurnId,
          } satisfies SteerTurnResult;
          rememberBoundedReceipt(this.#steerOperations, input.applicationOperationId, {
            ...previous,
            result: accepted,
          }, (receipt) => settledCodexSteer(receipt, this.#nativeThread));
          return accepted;
        }
        return previous.result;
      }
      const thread = this.#assertMutableProjection();
      const turnId = activeNativeTurnId(thread);
      if (
        !turnId ||
        codexBackendTurnId(thread.id, turnId) !== expectedBackendTurnId
      ) {
        throw codexSteerTargetUnavailable(
          "The active Codex turn changed before steering.",
          "codex_steer_target_changed",
        );
      }
      try {
        if (!this.#model?.reasoningEffort) {
          throw codexError(
            "rejected",
            "The active Codex model and reasoning effort are not resolved.",
            "model_policy_rejected",
          );
        }
        this.#assertModelPolicyAllowed(
          this.#model.id,
          this.#model.reasoningEffort,
        );
        const inputModalities = this.#model
          ? await this.#resolveModelInputModalities(this.#model.id, true, this.#nativeCatalogProvider())
          : (["text"] as const);
        if (this.#model) this.#modelInputModalities = inputModalities;
        const pathCarrierAttachments = inputModalities.includes("image")
          ? input.attachments.filter(({ kind }) => kind === "file")
          : input.attachments;
        const selectedSkill = input.selectedSkillId
          ? await resolveCodexSkill(
              this.#client,
              this.#canonicalWorkspacePath,
              input.selectedSkillId,
              this.#composerSkillPreferences.read(this.#scope())
                .showOpenAIComposerSkills,
            ).catch((error: unknown) => {
              if (
                error instanceof Error &&
                error.message === "codex_skill_unavailable"
              ) {
                throw error;
              }
              throw mapCodexReadError(error);
            })
          : undefined;
        const clientUserMessageId = codexClientUserMessageId({
          ...this.#correlationScope,
          applicationOperationId: input.applicationOperationId,
          reconciliationToken: input.reconciliationToken,
        });
        const response = await this.#client.requestWithReceipt(
          codexTurnSteerMethod,
          {
            threadId: thread.id,
            clientUserMessageId,
            input: [
              ...(selectedSkill
                ? [
                    {
                      type: "skill" as const,
                      name: selectedSkill.name,
                      path: selectedSkill.path,
                    },
                  ]
                : []),
              ...(pathCarrierAttachments.length > 0
                ? [
                    {
                      type: "text" as const,
                      text: stagedAttachmentManifest({
                        key: this.#correlationScope.toolProvenanceKey,
                        correlation: clientUserMessageId,
                        attachments: pathCarrierAttachments,
                      }),
                      text_elements: [],
                    },
                  ]
                : []),
              ...(input.contextExcerpts.length > 0
                ? [
                    {
                      type: "text" as const,
                      text: codexContextExcerptCarrier({
                        toolProvenanceKey:
                          this.#correlationScope.toolProvenanceKey,
                        clientUserMessageId,
                        contextExcerpts: input.contextExcerpts,
                      }),
                      text_elements: [],
                    },
                  ]
                : []),
              ...(input.text.trim().length > 0
                ? [
                    {
                      type: "text" as const,
                      text: input.text,
                      text_elements: [],
                    },
                  ]
                : []),
              ...(inputModalities.includes("image")
                ? input.attachments
                    .filter(({ kind }) => kind === "image")
                    .map(({ agentPath }) => ({
                      type: "localImage" as const,
                      path: agentPath,
                    }))
                : []),
            ],
            expectedTurnId: turnId,
          },
          { timeoutMilliseconds: REQUEST_TIMEOUT_MILLISECONDS, runtimeCorrelation: { kind: "steer", applicationOperationId: input.applicationOperationId, applicationThreadId: this.binding.applicationThreadId } },
        );
        this.#assertMutationReceipt(response.generation);
        if (response.result.turnId !== turnId) {
          throw codexError(
            "incompatible_protocol",
            "Codex acknowledged steering a different active turn.",
            "codex_steer_turn_mismatch",
            false,
            undefined,
            true,
          );
        }
        // The response only admits the input to the turn's pending input.
        // Codex records its userMessage when the turn next drains that input,
        // and an interrupt clears it without any event. The Steer stays
        // pending until its exact item appears, or reconciliation proves the
        // turn ended without it.
        const result = {
          status: this.#steerMaterialized(
            input.applicationOperationId,
            expectedBackendTurnId,
          )
            ? "accepted"
            : "pending_materialization",
          reconciliationToken: input.reconciliationToken,
          completionCorrelation: input.applicationOperationId,
          backendTurnId: expectedBackendTurnId,
        } satisfies SteerTurnResult;
        rememberBoundedReceipt(this.#steerOperations, input.applicationOperationId, {
          reconciliationToken: input.reconciliationToken,
          selectedSkillId: input.selectedSkillId,
          taskContextsFingerprint,
          contextExcerptsFingerprint,
          attachmentsFingerprint,
          state: "accepted",
          result,
        }, (receipt) => settledCodexSteer(receipt, this.#nativeThread));
        return result;
      } catch (error) {
        if (
          error instanceof CodexRpcDeliveryError &&
          error.delivery === "sent_outcome_unknown"
        ) {
          rememberBoundedReceipt(this.#steerOperations, input.applicationOperationId, {
            reconciliationToken: input.reconciliationToken,
            selectedSkillId: input.selectedSkillId,
            taskContextsFingerprint,
            contextExcerptsFingerprint,
            attachmentsFingerprint,
            state: "outcome_unknown",
          }, (receipt) => settledCodexSteer(receipt, this.#nativeThread));
        }
        throw mapCodexMutationError(error, "steer");
      }
    });
  }

  /** Exact authenticated userMessage evidence in the installed projection. */
  #steerMaterialized(
    applicationOperationId: string,
    backendTurnId: string | undefined,
  ): boolean {
    return (
      backendTurnId !== undefined &&
      (this.#snapshotWindow?.turnsById[
        backendTurnId
      ]?.completionCorrelations?.includes(applicationOperationId) ??
        false)
    );
  }

  async interrupt(input: InterruptConversationInput): Promise<void> {
    this.#goalRecovery.cancelRecovery();
    this.#assertOpen();
    const generation = this.#controlGeneration;
    const lifetime = this.#controlLifetime.signal;
    let selected: string | undefined;
    let dispatched = false;
    let interrupted = false;
    await this.#interruptOperations.execute(input, lifetime, async budget => {
      this.#assertControlGeneration(generation);
      const known = this.#controlTurn?.generation === generation ? this.#controlTurn : undefined;
      if (known?.turnId) {
        selected = known.turnId;
      } else {
        const metadata = await budget.wait(this.#client.requestWithReceipt(codexThreadReadMethod,
          { threadId: this.binding.backendConversationId, includeTurns: false },
          { timeoutMilliseconds: budget.remainingMilliseconds(), signal: budget.signal }));
        this.#assertControlGeneration(generation, metadata.generation);
        this.#validateThread(metadata.result.thread);
        if (metadata.result.thread.status.type === "idle") return;
        if (metadata.result.thread.status.type !== "active") throw codexError("unavailable",
          "Codex has no existing controllable turn.", "codex_control_unavailable", false);
        const turns = await budget.wait(this.#client.requestWithReceipt(codexThreadTurnsListMethod,
          { threadId: this.binding.backendConversationId, limit: 1, sortDirection: "desc", itemsView: "notLoaded" },
          { timeoutMilliseconds: budget.remainingMilliseconds(), signal: budget.signal }));
        this.#assertControlGeneration(generation, turns.generation);
        const current = turns.result.data[0];
        if (!current || current.status !== "inProgress") throw codexError("unavailable",
          "Codex has not exposed the current turn for Stop.", "codex_control_turn_unavailable", false);
        selected = current.id;
      }
      this.#assertControlGeneration(generation);
      budget.dispatch();
      dispatched = true;
      let response;
      try {
        response = await budget.wait(this.#client.requestWithReceipt(codexTurnInterruptMethod,
          { threadId: this.binding.backendConversationId, turnId: selected! },
          { timeoutMilliseconds: budget.remainingMilliseconds(), signal: budget.signal }));
      } catch (error) {
        if (error instanceof CodexRpcRemoteError && error.generation === generation &&
            error.method === codexTurnInterruptMethod.method && error.code === -32600) {
          // rust-v0.154.0 turn_interrupt_inner emits these before submitting
          // Op::Interrupt. Match exact native forms, never a general error code.
          if (error.message === "no active turn to interrupt") return;
          const prefix = `expected active turn id ${selected!} but found `;
          if (error.message.startsWith(prefix) && /^[^\s\u0000-\u001f\u007f]{1,160}$/u.test(error.message.slice(prefix.length))) {
            throw codexError("rejected", "The Codex turn changed before Stop was applied.", "codex_interrupt_target_changed", false, error);
          }
        }
        throw mapCodexMutationError(error, "interrupt", true);
      }
      if (response.generation !== generation) throw mutationOutcomeUnknown("generation_changed");
      interrupted = true;
      // The private target is chosen once. A native stale-target rejection does
      // not authorize chasing another turn, nor does inactivity prove an ACK.
    }).catch(error => { throw dispatched || error instanceof BackendError ? mapCodexMutationError(error, "interrupt", dispatched) : mapCodexReadError(error); });
    this.#acceptedStop = input;
    if (Date.now() < input.deadlineAt && !input.signal?.aborted && !lifetime.aborted && interrupted && selected &&
        this.#snapshotWindow?.activeBackendTurnId === codexBackendTurnId(this.binding.backendConversationId, selected) &&
        !this.#projectionInvalidated) {
      this.#emit({ type: "run_state_changed", state: "stopping",
        activeBackendTurnId: codexBackendTurnId(this.binding.backendConversationId, selected) });
    }
  }

  async reconcileInterrupt(input: InterruptConversationInput): Promise<BackendMutationReconciliation> {
    return this.#interruptOperations.reconcile(input);
  }

  #assertControlGeneration(generation: number, received = generation): void {
    const current = this.#client.lifecycleSnapshot();
    if (this.#closing || this.#closed || this.#controlLifetime.signal.aborted || generation === 0 ||
        current.state !== "ready" || current.generation !== generation || received !== generation) {
      throw codexError("unavailable", "Codex control authority is unavailable.", "codex_control_generation_changed", false);
    }
  }

  #publishControl(thread: CodexThread, generation: number, observationBeforeRead: number,
    turns: "omitted" | "included"): void {
    if (thread.status.type !== "active" && thread.status.type !== "idle") return;
    const sameLifetime = this.#controlGeneration === generation && !this.#controlLifetime.signal.aborted;
    if (!sameLifetime) {
      this.#controlLifetime.abort();
      this.#controlLifetime = new AbortController();
      this.#controlGeneration = generation;
    }
    if (observationBeforeRead === this.#controlObservationRevision) {
      if (thread.status.type === "idle") {
        this.#controlTurn = { generation, turnId: null };
        this.#speedSession.observedIdle();
      } else if (turns === "included") {
        const active = activeNativeTurnId(thread);
        if (this.#controlTurn?.generation === generation && this.#controlTurn.turnId !== null &&
            this.#controlTurn.turnId !== active) this.#speedSession.invalidate();
        this.#controlTurn = active ? { generation, turnId: active } : undefined;
      } else if (!sameLifetime || this.#controlTurn?.generation !== generation || this.#controlTurn.turnId === null) {
        // Metadata-only active replies omit turn identity. Preserve an exact
        // active target only within its uninterrupted control lifetime; the
        // hydrated history below will revalidate it without outranking events.
        this.#controlTurn = undefined;
      }
    }
    if (sameLifetime) return;
    this.#acceptedStop = undefined;
    const lifetime = this.#controlLifetime.signal;
    this.#onControlReady?.({
      generation: `codex:${this.binding.backendConversationId}:${generation}`, lifetime,
      interrupt: async input => { this.#assertControlGeneration(generation); return this.interrupt(input); },
      reconcileInterrupt: input => this.reconcileInterrupt(input),
      mutateProviderFeature: async input => {
        this.#assertControlGeneration(generation);
        if (!this.#acceptedStop || input.featureId !== CODEX_GOAL_FEATURE_REF.featureId ||
            input.schemaVersion !== CODEX_GOAL_FEATURE_REF.schemaVersion || input.actionId !== "pause") {
          return Promise.resolve({ outcome: "rejected" as const });
        }
        // The automatic Goal pause bypasses durable feature receipts. An
        // uncertain attempt stays unresolved until a later pause is accepted,
        // which proves the goal paused; a rejection or failure never clears it.
        this.#goalPausesInFlight++;
        let result: Awaited<ReturnType<CodexConversationHandle["mutateProviderFeature"]>>;
        try { result = await this.#mutateGoal(input, generation, this.#acceptedStop); }
        catch (error) { this.#goalPauseUncertain = true; throw error; }
        finally { this.#goalPausesInFlight--; }
        if (result.outcome === "uncertain") this.#goalPauseUncertain = true;
        else if (result.outcome === "accepted") this.#goalPauseUncertain = false;
        return result;
      },
    });
  }

  #observeControlNotification(notification: CodexRpcNotification): void {
    if (this.#closing || this.#closed || notification.generation !== this.#client.lifecycleSnapshot().generation) return;
    if (isCodexRpcUndecodableNotification(notification)) {
      if (notification.method === "mcpServer/startupStatus/updated") return;
      if (notification.nativeThreadId === this.binding.backendConversationId) {
        if (this.#pendingControlStart) this.#pendingControlStart.blocked = true;
        if (!this.#establishing) {
          this.#intakeInvalidated = {
            generation: notification.generation,
            sequence: notification.sequence,
          };
        }
        this.#abortPendingAdmissions();
        this.#controlObservationRevision++; this.#controlTurn = undefined; this.#speedSession.invalidate();
      }
      return;
    }
    if (notificationThreadId(notification.params) !== this.binding.backendConversationId) return;
    // Informational advisories (e.g. thread/readState/changed,
    // turn/moderationMetadata) and MCP startup progress are handled outside
    // the C2 transcript reducer without invalidating canonical history.
    if (
      isCodexConversationAdvisoryNotification(notification.method) ||
      notification.method === "mcpServer/startupStatus/updated"
    ) {
      return;
    }
    if (
      !this.#establishing &&
      (!isCodexC2NotificationMethod(notification.method) ||
        (this.#failureFencedGeneration === notification.generation &&
          isFailureFencedTranscriptNotification(notification.method)))
    ) {
      // Non-C2 thread notifications (such as thread/reverted or thread/closed)
      // and failure-fenced transcript events invalidate the projection even
      // while queued behind an asynchronous image publication.
      this.#intakeInvalidated = {
        generation: notification.generation,
        sequence: notification.sequence,
      };
      this.#abortPendingAdmissions();
      return;
    }
    if (notification.method === "thread/compacted") {
      if (!this.#establishing) {
        this.#intakeInvalidated = {
          generation: notification.generation,
          sequence: notification.sequence,
        };
      }
      if (
        this.#pendingCompaction &&
        !this.#pendingCompaction.settled &&
        this.#pendingCompaction.generation === notification.generation
      ) {
        try {
          const parsed = codexC2NotificationSchemas["thread/compacted"].parse(
            notification.params,
          );
          if (
            !this.#pendingCompaction.existingTurnIds.has(parsed.turnId) &&
            !this.#pendingCompaction.disqualifiedTurnIds.has(parsed.turnId)
          ) {
            this.#pendingCompaction.settled = true;
            this.#pendingCompaction = undefined;
          }
        } catch {
          // Malformed thread/compacted must not clear a pending compact fence.
        }
      }
      this.#abortPendingAdmissions();
      return;
    }
    if (notification.method === "model/rerouted") {
      if (this.#pendingControlStart) this.#pendingControlStart.blocked = true;
      if (!this.#establishing) {
        this.#intakeInvalidated = {
          generation: notification.generation,
          sequence: notification.sequence,
        };
      }
      this.#abortPendingAdmissions();
      try { this.#speedSession.rerouted(codexC2NotificationSchemas["model/rerouted"].parse(notification.params).turnId); }
      catch { this.#speedSession.invalidate(); }
      return;
    }
    if (
      (notification.method === "item/started" ||
        notification.method === "item/completed") &&
      this.#pendingCompaction &&
      !this.#pendingCompaction.settled &&
      this.#pendingCompaction.generation === notification.generation
    ) {
      const params = notification.params;
      if (
        isRecord(params) &&
        isRecord(params.item) &&
        typeof params.turnId === "string"
      ) {
        if (params.item.type !== "contextCompaction") {
          this.#pendingCompaction.disqualifiedTurnIds.add(params.turnId);
          if (this.#pendingCompaction.observedCompactionTurnId === params.turnId) {
            this.#pendingCompaction.observedCompactionTurnId = undefined;
          }
        } else if (typeof params.item.id === "string") {
          const markerKey = `${params.turnId}:${params.item.id}`;
          if (
            !this.#pendingCompaction.existingCompactionMarkers.has(markerKey) &&
            !this.#pendingCompaction.existingTurnIds.has(params.turnId) &&
            !this.#pendingCompaction.disqualifiedTurnIds.has(params.turnId)
          ) {
            this.#pendingCompaction.observedCompactionTurnId = params.turnId;
          }
        }
      }
    }
    if ((notification.method === "thread/goal/updated" || notification.method === "thread/goal/cleared") &&
        !this.#establishing && !this.#replayingPaginatedEstablishmentNotification) {
      try {
        if (notification.method === "thread/goal/updated") {
          const update = refineCodexThreadGoalUpdatedNotification(assertCodexAttestedServerNotificationParams("thread/goal/updated", notification.params));
          this.#goalRecovery.observeGoal({ generation: notification.generation, turnId: update.turnId, goal: update.goal });
        } else {
          refineCodexThreadGoalClearedNotification(assertCodexAttestedServerNotificationParams("thread/goal/cleared", notification.params));
          this.#goalRecovery.observeGoal({ generation: notification.generation, turnId: null, goal: null });
        }
      } catch { this.#goalRecovery.cancelRecovery(); }
    }
    if (notification.method === "error" && !this.#establishing && !this.#replayingPaginatedEstablishmentNotification) {
      try {
        const failure = codexC2NotificationSchemas.error.parse(notification.params);
        if (!failure.willRetry) {
          this.#intakeInvalidated = {
            generation: notification.generation,
            sequence: notification.sequence,
          };
          this.#abortPendingAdmissions();
          if (failure.turnId) this.#goalRecovery.completed({ generation: notification.generation, turnId: failure.turnId, outcome: "failed" });
        }
      } catch {
        this.#intakeInvalidated = {
          generation: notification.generation,
          sequence: notification.sequence,
        };
        this.#abortPendingAdmissions();
        this.#goalRecovery.cancelRecovery();
      }
    }
    if (!["turn/started", "turn/completed", "thread/status/changed"].includes(notification.method)) return;
    this.#controlObservationRevision++;
    try {
      if (notification.method === "turn/started") {
        const parsed = codexC2NotificationSchemas["turn/started"].parse(notification.params);
        if (!this.#establishing && !this.#replayingPaginatedEstablishmentNotification) {
          this.#goalRecovery.started({ generation: notification.generation, turnId: parsed.turn.id });
          if (this.#goalRecoveryObservedPolicy) rememberBoundedReceipt(this.#goalRecoveryPolicies, parsed.turn.id, this.#goalRecoveryObservedPolicy);
        }
        const pending = this.#pendingControlStart;
        if (pending) {
          if (parsed.turn.status !== "inProgress" ||
              (pending.observedTurnId !== undefined && pending.observedTurnId !== parsed.turn.id)) pending.blocked = true;
          pending.observedTurnId = parsed.turn.id;
        }
        if (this.#subagentSpawningTurn?.turnId !== parsed.turn.id) this.#subagentSpawningTurn = undefined;
        if (
          this.#pendingCompaction &&
          !this.#pendingCompaction.settled &&
          this.#pendingCompaction.generation === notification.generation &&
          !this.#pendingCompaction.existingTurnIds.has(parsed.turn.id)
        ) {
          const hasNonCompactionItem = parsed.turn.items.some(
            (item) => item.type !== "contextCompaction",
          );
          if (hasNonCompactionItem) {
            this.#pendingCompaction.disqualifiedTurnIds.add(parsed.turn.id);
            if (
              this.#pendingCompaction.observedCompactionTurnId ===
              parsed.turn.id
            ) {
              this.#pendingCompaction.observedCompactionTurnId = undefined;
            }
          } else if (
            !this.#pendingCompaction.disqualifiedTurnIds.has(parsed.turn.id)
          ) {
            if (
              parsed.turn.items.some(
                (item) =>
                  item.type === "contextCompaction" &&
                  !this.#pendingCompaction!.existingCompactionMarkers.has(
                    `${parsed.turn.id}:${item.id}`,
                  ),
              )
            ) {
              this.#pendingCompaction.observedCompactionTurnId = parsed.turn.id;
            }
          }
        }
        if (parsed.turn.status === "inProgress") {
          this.#lastObservedStartedTurn = {
            generation: notification.generation,
            sequence: notification.sequence,
            turnId: parsed.turn.id,
          };
        }
        this.#lastPositiveActivity = { generation: notification.generation, sequence: notification.sequence };
        this.#lastObservedThreadStatus = {
          generation: notification.generation,
          sequence: notification.sequence,
          type: "active",
        };
        this.#controlTurn = { generation: notification.generation, turnId: parsed.turn.id };
        this.#abortPendingAdmissions();
        this.#speedSession.observedStart(parsed.turn.id);
      } else if (notification.method === "turn/completed") {
        const parsed = codexC2NotificationSchemas["turn/completed"].parse(notification.params);
        const pending = this.#pendingControlStart;
        if (pending && (pending.observedTurnId === undefined || pending.observedTurnId === parsed.turn.id)) {
          pending.blocked = true;
        }
        if (!this.#establishing && !this.#replayingPaginatedEstablishmentNotification && parsed.turn.status !== "inProgress") {
          this.#goalRecovery.completed({ generation: notification.generation, turnId: parsed.turn.id,
            outcome: parsed.turn.status === "interrupted" ? "interrupted" : parsed.turn.status === "failed" ? "failed" : "completed" });
        }
        if (this.#subagentSpawningTurn?.turnId === parsed.turn.id) this.#subagentSpawningTurn = undefined;
        const matchedControlStart =
          this.#controlTurn?.generation === notification.generation &&
          this.#controlTurn.turnId === parsed.turn.id;
        const matchedObservedStart =
          this.#lastObservedStartedTurn?.generation === notification.generation &&
          this.#lastObservedStartedTurn.turnId === parsed.turn.id;
        const matchedIntakeStart = matchedControlStart || matchedObservedStart;
        if (this.#controlTurn?.turnId === parsed.turn.id) this.#controlTurn = undefined;
        if (matchedObservedStart) this.#lastObservedStartedTurn = undefined;
        if (parsed.turn.status !== "inProgress") {
          this.#lastObservedTurnCompletedSequence = {
            generation: notification.generation,
            sequence: notification.sequence,
          };
          const currentTurn = this.#nativeThread?.turns.find(
            ({ id }) => id === parsed.turn.id,
          );
          const head = this.#nativeThread?.turns.at(-1);
          const completesEarlierTurn =
            currentTurn !== undefined && currentTurn !== head;
          if (!completesEarlierTurn) {
            this.#lastObservedThreadStatus = {
              generation: notification.generation,
              sequence: notification.sequence,
              type: parsed.turn.status === "failed" ? "systemError" : "idle",
            };
          }
          if (
            this.#pendingCompaction &&
            !this.#pendingCompaction.settled &&
            this.#pendingCompaction.generation === notification.generation
          ) {
            const hasNonCompactionItem = parsed.turn.items.some(
              (item) => item.type !== "contextCompaction",
            );
            if (hasNonCompactionItem) {
              this.#pendingCompaction.disqualifiedTurnIds.add(parsed.turn.id);
              if (
                this.#pendingCompaction.observedCompactionTurnId ===
                parsed.turn.id
              ) {
                this.#pendingCompaction.observedCompactionTurnId = undefined;
              }
            }
            const terminalHasNewCompactionMarker =
              !this.#pendingCompaction.existingTurnIds.has(parsed.turn.id) &&
              !this.#pendingCompaction.disqualifiedTurnIds.has(
                parsed.turn.id,
              ) &&
              parsed.turn.items.some(
                (item) =>
                  item.type === "contextCompaction" &&
                  !this.#pendingCompaction!.existingCompactionMarkers.has(
                    `${parsed.turn.id}:${item.id}`,
                  ),
              );
            if (
              this.#pendingCompaction.observedCompactionTurnId ===
                parsed.turn.id ||
              terminalHasNewCompactionMarker
            ) {
              this.#pendingCompaction.settled = true;
              this.#pendingCompaction = undefined;
            } else if (
              !this.#pendingCompaction.existingTurnIds.has(parsed.turn.id) &&
              !this.#pendingCompaction.disqualifiedTurnIds.has(
                parsed.turn.id,
              ) &&
              parsed.turn.items.length === 0 &&
              (parsed.turn.status === "interrupted" ||
                parsed.turn.status === "failed")
            ) {
              // Empty interrupted/failed turns do not uniquely identify Op::Compact
              // (e.g. a standalone shell failure or agent-mail wake interrupted
              // before its first item). Keep the fence armed, but surface a
              // retryable reconciliation outcome rather than nonretryable active.
              this.#pendingCompaction.ambiguousSettlement = true;
            }
          }
          if (
            !this.#establishing &&
            !this.#replayingPaginatedEstablishmentNotification &&
            this.#nativeThread?.historyMode === "paginated" &&
            !matchedIntakeStart
          ) {
            const isContiguousActiveHead =
              currentTurn === head &&
              currentTurn?.status === "inProgress" &&
              this.#nativeThread.status.type === "active";
            if (!completesEarlierTurn && !isContiguousActiveHead) {
              // Unobserved or non-active-head paginated completion will run
              // refreshCurrentHead; fence mutations synchronously by
              // (generation, sequence) until the reducer retires it.
              this.#pendingUnobservedCompletions.add(
                `${notification.generation}:${notification.sequence}`,
              );
              this.#abortPendingAdmissions();
            }
          }
        }
        this.#speedSession.completed(parsed.turn.id);
      } else if (notification.method === "thread/status/changed") {
        const parsed = codexC2NotificationSchemas["thread/status/changed"].parse(notification.params);
        this.#lastObservedThreadStatus = {
          generation: notification.generation,
          sequence: notification.sequence,
          type: parsed.status.type,
        };
        if (parsed.status.type === "active") {
          this.#lastPositiveActivity = { generation: notification.generation, sequence: notification.sequence };
        }
        if (parsed.status.type !== "idle") {
          this.#abortPendingAdmissions();
        }
        if (parsed.status.type !== "active" && this.#pendingControlStart) this.#pendingControlStart.blocked = true;
        if (parsed.status.type === "idle") { this.#controlTurn = { generation: notification.generation, turnId: null }; this.#speedSession.observedIdle(); }
        else if (this.#controlTurn?.turnId === null) this.#controlTurn = undefined;
      }
      this.#speedSession.scheduleDefaults();
    } catch {
      if (this.#pendingControlStart) this.#pendingControlStart.blocked = true;
      this.#controlTurn = undefined; this.#subagentSpawningTurn = undefined; this.#speedSession.invalidate();
    }
  }

  async perform(
    input: RegisteredBackendActionInput,
  ): Promise<BackendActionResult> {
    this.#assertOpen();
    return await this.#withMutation(async () => {
      const thread = this.#assertMutableProjection();
      switch (input.action) {
        case "rename": {
          let dispatched = false;
          try {
            const inspected = await this.#client.requestWithReceipt(
              codexThreadReadMethod,
              { threadId: thread.id, includeTurns: false },
              { timeoutMilliseconds: REQUEST_TIMEOUT_MILLISECONDS },
            );
            this.#assertCurrentReceipt(inspected.generation);
            this.#validateThread(inspected.result.thread);
            if (
              assertCodexHistoryMode(inspected.result.thread) !==
              thread.historyMode
            ) {
              throw codexError(
                "incompatible_protocol",
                "Codex changed history mode while renaming the thread.",
                "codex_history_mode_changed",
              );
            }
            if (inspected.result.thread.name === input.title) {
              return { accepted: true };
            }
            dispatched = true;
            const response = await this.#client.requestWithReceipt(
              codexThreadSetNameMethod,
              { threadId: thread.id, name: input.title },
              { timeoutMilliseconds: REQUEST_TIMEOUT_MILLISECONDS },
            );
            this.#assertMutationReceipt(response.generation);
            this.#nativeThread = {
              ...thread,
              name: input.title,
            };
            return { accepted: true };
          } catch (error) {
            throw dispatched ? mapCodexMutationError(error, "rename", true) : mapCodexReadError(error);
          }
        }
        case "compact": {
          if (input.instructions?.trim()) {
            throw codexError(
              "rejected",
              "Codex compaction does not accept custom instructions.",
              "codex_compaction_instructions_unsupported",
            );
          }
          const previous = this.#compactOperations.get(
            input.applicationOperationId,
          );
          if (previous === "accepted") return { accepted: true };
          if (previous === "outcome_unknown") {
            throw mutationOutcomeUnknown("compact");
          }
          let compactDispatched = false;
          let pendingCompaction:
            | {
                generation: number;
                readonly dispatchContinuity: string;
                readonly existingCompactionMarkers: ReadonlySet<string>;
                readonly existingTurnIds: ReadonlySet<string>;
                readonly disqualifiedTurnIds: Set<string>;
                observedCompactionTurnId: string | undefined;
                ambiguousSettlement: boolean;
                settled: boolean;
              }
            | undefined;
          try {
            if (!this.#model?.reasoningEffort) {
              throw codexError(
                "rejected",
                "The active Codex model and reasoning effort are not resolved.",
                "model_policy_rejected",
              );
            }
            this.#assertModelPolicyAllowed(
              this.#model.id,
              this.#model.reasoningEffort,
            );
            const idleProof =
              await this.#confirmPaginatedIdleBeforeMutation(false);
            const confirmedThread = this.#assertSynchronousMutationAdmission({
              requireIdle: false,
              expectedGeneration: idleProof.expectedGeneration,
              expectedHeadTurnId: idleProof.expectedHeadTurnId,
              expectedLastPositiveActivity:
                idleProof.expectedLastPositiveActivity,
              expectedTurnCompletedSequence:
                idleProof.expectedTurnCompletedSequence,
              expectedObservedThreadStatus:
                idleProof.expectedObservedThreadStatus,
              expectedGuardToken: idleProof.confirmedGuardToken,
              checkExpectedState: idleProof.checkExpectedState,
            });
            if (confirmedThread.historyMode === "paginated") {
              // Arm the pending-compaction fence BEFORE dispatch so compaction
              // lifecycle notifications delivered before the RPC continuation
              // settle this exact fence rather than being erased by a late
              // receipt, and unknown/malformed delivery preserves the fence.
              pendingCompaction = {
                generation: this.#establishedGeneration,
                dispatchContinuity: this.#client.dispatchContinuity(),
                existingCompactionMarkers:
                  collectCompactionMarkerKeys(confirmedThread),
                existingTurnIds: new Set(
                  confirmedThread.turns.map((turn) => turn.id),
                ),
                disqualifiedTurnIds: new Set(),
                observedCompactionTurnId: undefined,
                ambiguousSettlement: false,
                settled: false,
              };
              this.#pendingCompaction = pendingCompaction;
            }
            compactDispatched = true;
            const response = await this.#client.requestWithReceipt(
              codexThreadCompactStartMethod,
              { threadId: confirmedThread.id },
              { timeoutMilliseconds: REQUEST_TIMEOUT_MILLISECONDS },
            );
            if (pendingCompaction) {
              if (pendingCompaction.settled) {
                if (this.#pendingCompaction === pendingCompaction) {
                  this.#pendingCompaction = undefined;
                }
              } else {
                this.#paginatedIdleGuardToken =
                  ++this.#nextPaginatedIdleGuardToken;
              }
            }
            this.#assertMutationReceipt(response.generation);
            rememberBoundedReceipt(
              this.#compactOperations,
              input.applicationOperationId,
              "accepted",
              (receipt) => receipt === "accepted",
            );
            return { accepted: true };
          } catch (error) {
            const mapped = compactDispatched
              ? mapCodexMutationError(error, "compact", true)
              : mapCodexReadError(error);
            const unknownDelivery =
              compactDispatched &&
              (mapped.crossedSubmissionBoundary ||
                mapped.category === "submission_unknown" ||
                (error instanceof CodexRpcDeliveryError &&
                  error.delivery === "sent_outcome_unknown"));
            if (
              pendingCompaction &&
              !unknownDelivery &&
              this.#pendingCompaction === pendingCompaction
            ) {
              this.#pendingCompaction = undefined;
            }
            if (unknownDelivery) {
              rememberBoundedReceipt(
                this.#compactOperations,
                input.applicationOperationId,
                "outcome_unknown",
                (receipt) => receipt === "accepted",
              );
            }
            throw mapped;
          }
        }
        case "set_model":
        case "set_thinking_level":
        case "set_tool_access":
          throw codexError(
            "invalid_state",
            "This Codex setting is not mutable through this handle.",
            "codex_setting_action_unavailable",
          );
      }
    });
  }

  async reconcileAction(
    input: RegisteredBackendActionInput,
  ): Promise<BackendMutationReconciliation> {
    this.#assertOpen();
    return await this.#withMutation(async () => {
      if (input.action === "compact") {
        return this.#compactOperations.get(input.applicationOperationId) ===
          "accepted"
          ? { outcome: "accepted" }
          : { outcome: "unknown" };
      }
      if (input.action !== "rename") return { outcome: "unknown" };
      try {
        const currentThread = this.#assertMutableProjection();
        const response = await this.#client.requestWithReceipt(
          codexThreadReadMethod,
          {
            threadId: this.binding.backendConversationId,
            includeTurns: false,
          },
          { timeoutMilliseconds: REQUEST_TIMEOUT_MILLISECONDS },
        );
        this.#assertCurrentReceipt(response.generation);
        this.#validateThread(response.result.thread);
        if (
          assertCodexHistoryMode(response.result.thread) !==
          currentThread.historyMode
        ) {
          throw codexError(
            "incompatible_protocol",
            "Codex changed history mode while reconciling the rename.",
            "codex_history_mode_changed",
          );
        }
        this.#nativeThread = {
          ...currentThread,
          name: response.result.thread.name,
        };
        return response.result.thread.name === input.title
          ? { outcome: "accepted" }
          : { outcome: "unknown" };
      } catch (error) {
        throw mapCodexReadError(error);
      }
    });
  }

  async respond(input: InteractionResponseInput): Promise<void> {
    this.#assertOpen();
    if (this.#policyHistory) this.#assertMutableProjection();
    try {
      await this.#interactions.respond(input);
    } catch (error) {
      throw mapCodexInteractionError(error);
    }
  }

  async reconcileInteractionResponse(
    input: InteractionResponseInput,
  ): Promise<BackendMutationReconciliation> {
    this.#assertOpen();
    try {
      return this.#interactions.reconcile(input);
    } catch (error) {
      throw mapCodexInteractionError(error);
    }
  }

  subscribe(listener: (event: BackendConversationEvent) => void): Unsubscribe {
    this.#assertOpen();
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Durable Goal create/pause/resume/clear. Receipts are prepared by the
   * application mutation boundary before this call.
   */
  async mutateProviderFeature(input: {
    readonly featureId: string;
    readonly schemaVersion: number;
    readonly actionId: string;
    readonly arguments: unknown;
  }): Promise<{
    readonly outcome: "accepted" | "uncertain" | "rejected";
    readonly projectedState?: unknown;
    readonly safeMessage?: string;
  }> {
    this.#assertOpen();
    if (this.#policyHistory) this.#assertMutableProjection();
    if (
      input.featureId === CODEX_TUI_FEATURE_REF.featureId &&
      input.schemaVersion === CODEX_TUI_FEATURE_REF.schemaVersion
    ) {
      if (
        !this.#managedTui ||
        input.arguments !== null ||
        (input.actionId !== "start" && input.actionId !== "stop")
      ) {
        return {
          outcome: "rejected",
          safeMessage: "The managed Codex TUI action is unavailable.",
        };
      }
      const lifecycle = this.#client.lifecycleSnapshot();
      if (
        lifecycle.state !== "ready" ||
        lifecycle.generation !== this.#establishedGeneration ||
        this.#establishedGeneration === 0
      ) {
        return {
          outcome: "rejected",
          safeMessage: "Codex must be reconciled before the TUI can change.",
        };
      }
      return await this.#managedTui.perform(
        this.#managedTuiAuthority(),
        input.actionId as CodexTuiActionId,
      );
    }
    if (
      input.featureId !== CODEX_GOAL_FEATURE_REF.featureId ||
      input.schemaVersion !== CODEX_GOAL_FEATURE_REF.schemaVersion
    ) {
      return {
        outcome: "rejected",
        safeMessage: "The provider feature is not supported by this handle.",
      };
    }
    this.#goalRecovery.cancelRecovery();
    return this.#mutateGoal(input, this.#establishedGeneration);
  }

  isNativeRecoveryTurn(backendTurnId: string): boolean {
    for (const turn of this.#nativeTurnById.values()) {
      if (codexBackendTurnId(this.binding.backendConversationId, turn.id) === backendTurnId) {
        return this.#goalRecovery.isGoalTurn(this.#establishedGeneration, turn.id);
      }
    }
    return false;
  }

  async recoverModelFailure(request: RecoverModelFailureInput): Promise<"accepted" | "uncertain" | "rejected"> {
    const receipts = this.#goalSessions?.recoveryReceipts;
    if (!receipts || !request.isCurrent() || this.#closing || this.#closed || this.#establishing || this.#projectionInvalidated) return "rejected";
    const nativeTurn = [...this.#nativeTurnById.values()].find(turn => codexBackendTurnId(this.binding.backendConversationId, turn.id) === request.backendTurnId);
    const generation = this.#establishedGeneration;
    const evidence = nativeTurn && this.#goalRecovery.recovery(generation, nativeTurn.id);
    if (!evidence) return "rejected";
    let admission: ReturnType<typeof receipts.begin> | undefined;
    try {
      return await this.#withMutation(async () => {
        this.#assertMutableProjection();
        const saved = this.#executionSettings.desiredSettings(this.#scope(), this.binding.applicationThreadId);
        const observed = this.#goalRecoveryPolicies.get(evidence.turnId);
        if (!saved || !observed || observed.policyObservation !== "complete" ||
            (["model", "reasoningEffort", "serviceTier", "sandboxMode", "networkAccess", "approvalPolicy", "approvalReviewer"] as const).some(key => saved[key] !== observed[key])) return "rejected";
        this.#executionSettings.assertExecutionPolicyAllowed(saved);
        this.#assertModelPolicyAllowed(saved.model, saved.reasoningEffort);
        await this.#validateExecutionSettingsForTurn(saved, this.#nativeCatalogProvider());
        const fresh = await this.#client.request(codexThreadGoalGetMethod, { threadId: this.binding.backendConversationId }, { timeoutMilliseconds: 10_000, signal: this.#controlLifetime.signal });
        if (!request.isCurrent() || !this.#goalRecovery.canResume(evidence, fresh.goal) || !fresh.goal) return "rejected";
        this.#goalSessions!.publishObserved({ scope: this.#scope(), applicationThreadId: this.binding.applicationThreadId,
          nativeThreadId: this.binding.backendConversationId, connectionGeneration: generation,
          state: projectCodexNativeGoal({ nativeGoal: fresh.goal, expectedThreadId: this.binding.backendConversationId }) });
        const outcome = await this.#mutateGoal({ ...CODEX_GOAL_FEATURE_REF, actionId: "resume", arguments: {} }, generation, undefined, {
          evidence, request, beforeWrite: () => {
            this.#assertMutableProjection();
            const latest = this.#executionSettings.desiredSettings(this.#scope(), this.binding.applicationThreadId);
            const native = this.#goalRecoveryObservedPolicy;
            if (!request.isCurrent() || this.#goalRecovery.recovery(generation, evidence.turnId)?.epoch !== evidence.epoch ||
                !latest || !sameExecutionSettingsTuple(saved, latest) || !native || native.policyObservation !== "complete" ||
                (["model", "reasoningEffort", "serviceTier", "sandboxMode", "networkAccess", "approvalPolicy", "approvalReviewer"] as const).some(key => saved[key] !== native[key])) return false;
            this.#assertModelPolicyAllowed(latest.model, latest.reasoningEffort);
            this.#executionSettings.assertExecutionPolicyAllowed(latest);
            admission = receipts.begin({ binding: this.binding, mutationId: request.mutationId, evidence,
              mutationRevision: this.#goalSessions!.projection(this.#scope(), this.binding.applicationThreadId)!.revision, now: this.#now() });
            if (admission.outcome !== "admitted") return false;
            request.onAdmitted();
            return true;
          },
        });
        if (admission && admission.outcome !== "admitted") return admission.outcome;
        if (admission?.finish && !admission.finish(outcome.outcome)) return "uncertain";
        return outcome.outcome;
      });
    } catch (error) {
      this.#reportError(error);
      return admission?.outcome === "admitted" ? "uncertain" : "rejected";
    }
  }

  async #mutateGoal(input: Parameters<NonNullable<ConversationHandle["mutateProviderFeature"]>>[0],
    generation: number, stop?: InterruptConversationInput,
    recovery?: { readonly evidence: CodexGoalRecoveryEvidence; readonly request: RecoverModelFailureInput; readonly beforeWrite: () => boolean },
  ): Promise<Awaited<ReturnType<NonNullable<ConversationHandle["mutateProviderFeature"]>>>> {
    if (!this.#goalSessions) {
      return {
        outcome: "rejected",
        safeMessage: "Codex Goal projection is unavailable.",
      };
    }
    const actionId = input.actionId as CodexGoalActionId;
    if (
      actionId !== "create" &&
      actionId !== "pause" &&
      actionId !== "resume" &&
      actionId !== "clear"
    ) {
      return {
        outcome: "rejected",
        safeMessage: "The Goal action is not registered.",
      };
    }
    const lifecycle = this.#client.lifecycleSnapshot();
    if (
      lifecycle.state !== "ready" ||
      lifecycle.generation !== generation ||
      generation === 0
    ) {
      return {
        outcome: "rejected",
        safeMessage: "Codex must be reconciled before Goal can change.",
      };
    }
    const stopSignal = stop ? AbortSignal.any([this.#controlLifetime.signal,
      AbortSignal.timeout(Math.max(1, stop.deadlineAt - Date.now())), ...(stop.signal ? [stop.signal] : [])]) : undefined;
    const checkBudget = () => {
      if (stop && (stop.deadlineAt <= Date.now() || stopSignal?.aborted)) throw codexError("unavailable",
        "The Stop deadline has elapsed.", "codex_interrupt_deadline", false);
    };
    checkBudget();
    const scope = this.#scope();
    const current =
      (!stop ? this.#goalSessions.projection(scope, this.binding.applicationThreadId) : undefined) ??
      (await this.#goalSessions.refresh({
        scope,
        applicationThreadId: this.binding.applicationThreadId,
        nativeThreadId: this.binding.backendConversationId,
        connectionGeneration: generation,
        client: this.#client,
        signal: stopSignal,
      }));
    if (current.availability !== "available") {
      return {
        outcome: "rejected",
        safeMessage:
          current.unavailableReason ?? "Codex Goal is temporarily unavailable.",
      };
    }
    let desired;
    try {
      desired = desiredPostconditionForCodexGoalAction({
        actionId,
        arguments: input.arguments,
        currentState: current.state,
      });
    } catch {
      return {
        outcome: "rejected",
        safeMessage: "The Goal action arguments are invalid.",
      };
    }
    if (!availableCodexGoalActionIds(current.state).includes(actionId)) {
      return {
        outcome: "rejected",
        safeMessage: "The requested Goal action is not available.",
      };
    }
    checkBudget();
    // Automatic recovery must verify idle defaults, unlike an explicit Goal
    // action which can intentionally steer an already active turn.
    if (recovery && !this.#speedSession.isIdleForGoalStart()) return { outcome: "rejected" };
    if ((actionId === "create" || actionId === "resume") &&
        this.#speedSession.isIdleForGoalStart() &&
        (current.state.state === "unset" || current.state.status !== "active")) {
      let defaultState: CodexSpeedDefaultState = "unknown";
      try { defaultState = await this.#speedSession.syncDefaults(); } catch { /* No native Goal effect before verified convergence. */ }
      if (defaultState !== "confirmed") {
        const saved = this.#executionSettings.desiredSettings(scope, this.binding.applicationThreadId);
        const speedAllowed = saved && codexSpeedPolicyAllows(
          this.#fastModeSessions.projection(scope, this.binding.applicationThreadId), saved.serviceTier,
        );
        return {
          outcome: "rejected",
          safeMessage: !speedAllowed
            ? "Saved Speed is unavailable for this Codex session. Select an available Speed before starting Goal."
            : defaultState === "not_convergent"
              ? "Codex did not accept saved Speed as the thread default. Select a different Speed or reconnect before starting Goal."
              : defaultState === "deferred"
                ? "Codex is not ready to confirm saved Speed. Reconnect after current work finishes, then try starting Goal again."
                : "Saved Speed could not be confirmed before starting Goal. Reconnect and try again.",
        };
      }
    }
    if (recovery) {
      const fresh = await this.#client.request(codexThreadGoalGetMethod, { threadId: this.binding.backendConversationId }, { timeoutMilliseconds: 10_000, signal: this.#controlLifetime.signal });
      if (!recovery.request.isCurrent() || !this.#goalRecovery.canResume(recovery.evidence, fresh.goal)) return { outcome: "rejected" };
    }
    const outcome = await this.#goalSessions.mutateNative({
      client: this.#client,
      nativeThreadId: this.binding.backendConversationId,
      actionId,
      desired,
      arguments: input.arguments,
      currentState: current.state,
      origin: stop || recovery ? "automatic" : "user",
      ...(recovery ? { beforeWrite: recovery.beforeWrite, signal: this.#controlLifetime.signal } : {}),
      ...(stop ? { deadlineAt: stop.deadlineAt, signal: stopSignal } : {}),
    });
    if (outcome.kind === "accepted") {
      // A confirmed Goal response is native state evidence even if this Stop's
      // budget expired immediately afterwards. Never publish into a new owner.
      if (stop) this.#assertControlGeneration(generation);
      this.#goalSessions.publishObserved({
        scope,
        applicationThreadId: this.binding.applicationThreadId,
        nativeThreadId: this.binding.backendConversationId,
        connectionGeneration: generation,
        state: outcome.state,
      });
      return {
        outcome: "accepted",
        projectedState: outcome.state,
      };
    }
    if (outcome.kind === "uncertain") {
      // Uncertainty must replace stale Goal state even after the Stop budget
      // elapsed. Its evidence belongs only to the captured control generation.
      if (stop) this.#assertControlGeneration(generation);
      if (outcome.observed) {
        this.#goalSessions.publishObserved({
          scope,
          applicationThreadId: this.binding.applicationThreadId,
          nativeThreadId: this.binding.backendConversationId,
          connectionGeneration: generation,
          state: outcome.observed,
        });
      } else {
        this.#goalSessions.withdraw({
          scope,
          applicationThreadId: this.binding.applicationThreadId,
          nativeThreadId: this.binding.backendConversationId,
          connectionGeneration: generation,
          reason: outcome.reason,
        });
      }
      return {
        outcome: "uncertain",
        ...(outcome.observed ? { projectedState: outcome.observed } : {}),
        safeMessage:
          "The Goal mutation could not be confirmed. Refresh the thread.",
      };
    }
    checkBudget();
    return {
      outcome: "rejected",
      safeMessage: outcome.reason,
    };
  }

  close(options?: { readonly reason: "evicted" }): Promise<void> {
    this.#closePromise ??= this.#performClose(options?.reason === "evicted");
    return this.#closePromise;
  }

  /** Best-effort shutdown of Sedes-owned stdio only; never used by ordinary handle close. */
  async interruptForOwnedStop(): Promise<void> {
    const lifecycle = this.#client.lifecycleSnapshot();
    const thread = this.#nativeThread;
    const turnId = thread && activeNativeTurnId(thread);
    if (this.#closing || this.#closed || !thread || !turnId || lifecycle.state !== "ready" ||
      lifecycle.generation !== this.#establishedGeneration) return;
    try {
      await this.#client.requestWithReceipt(codexTurnInterruptMethod, { threadId: thread.id, turnId }, { timeoutMilliseconds: 1_000 });
    } catch { /* Owned transport EOF/termination still follows a refused or timed-out interrupt. */ }
  }

  async #refreshGoalProjection(signal?: AbortSignal): Promise<void> {
    if (!this.#goalSessions || this.#establishedGeneration === 0) return;
    try {
      await this.#goalSessions.refresh({
        scope: this.#scope(),
        applicationThreadId: this.binding.applicationThreadId,
        nativeThreadId: this.binding.backendConversationId,
        connectionGeneration: this.#establishedGeneration,
        client: this.#client,
        onReadGoal: goal => {
          if (this.#goalRecoveryGeneration !== this.#establishedGeneration) {
            this.#goalRecovery.establish(this.#establishedGeneration, goal);
            this.#goalRecoveryGeneration = this.#establishedGeneration;
          }
        },
        ...(signal ? { signal } : {}),
      });
    } catch (cause) {
      if (signal?.aborted) throw projectionCancelled(cause);
      throw cause;
    }
  }

  async #refreshEmptyThreadFastMode(
    generation: number,
    signal: AbortSignal,
  ): Promise<void> {
    const projection = await this.#fastModeSessions.refresh({
      scope: this.#scope(),
      applicationThreadId: this.binding.applicationThreadId,
      nativeThreadId: this.binding.backendConversationId,
      connectionGeneration: generation,
      client: this.#client,
      signal,
    });
    this.#assertEstablishmentMayContinue(signal);
    const lifecycle = this.#client.lifecycleSnapshot();
    if (lifecycle.state !== "ready" || lifecycle.generation !== generation) {
      return;
    }
    if (this.#desiredSpeedDisabled(projection)) {
      // Empty history confirms no native execution tuple. Resolve durable
      // intent without replaying native or managed-TUI settings.
      await this.#reconcileDisabledFastMode(projection, false);
    }
    this.#assertEstablishmentMayContinue(signal);
  }

  /**
   * The account-scoped catalog decides whether an accelerated tier exists. A
   * durable Fast or Ultrafast selection the desired model no longer offers
   * resolves to Standard, as a disabled native flag for that tier does. The clamp applies
   * only while the checked selection is still current; a selection changed
   * during the catalog read is checked again. `writable` reports whether the
   * resolved tier may be written natively for the desired model: a catalog
   * read failure keeps the selection but withholds the write, and every turn
   * still rechecks it before submission.
   */
  async #resolveUnofferedServiceTier(): Promise<CodexServiceTierResolution> {
    const current = () =>
      this.#executionSettings.desiredSettings(
        this.#scope(),
        this.binding.applicationThreadId,
      );
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const checked = current();
      if (!checked || checked.serviceTier === "standard") {
        return { desired: checked, writable: true };
      }
      let offered: boolean;
      try {
        offered = await this.#serviceTierOffered(
          checked.model,
          checked.serviceTier,
          this.#nativeCatalogProvider(),
        );
      } catch {
        return { desired: checked, writable: false };
      }
      const latest = current();
      if (!latest || !sameExecutionSettingsTuple(latest, checked)) continue;
      if (this.#closing || this.#closed) {
        return { desired: latest, writable: false };
      }
      if (offered) return { desired: latest, writable: true };
      // Re-read and clamp run without an intervening await.
      const resolved = this.#executionSettings.resolveUnavailableServiceTier(
        this.#scope(),
        {
          applicationThreadId: this.binding.applicationThreadId,
          unavailableServiceTiers: [checked.serviceTier],
          now: this.#now(),
        },
      );
      if (resolved) this.#speedSession.scheduleDefaults();
      return { desired: resolved, writable: true };
    }
    return { desired: current(), writable: false };
  }

  /**
   * Whether the live catalog offers a tier on `model`, which can differ from
   * the desired model when Codex resumed another one; `undefined` when the
   * catalog could not be read.
   */
  async #serviceTierOfferedOn(
    model: string,
    serviceTier: CodexServiceTierSelection,
  ): Promise<boolean | undefined> {
    if (serviceTier === "standard") return true;
    try {
      return await this.#serviceTierOffered(model, serviceTier, this.#nativeCatalogProvider());
    } catch {
      return undefined;
    }
  }

  /** Replay only Sedes's durable tier; all other resume fields stay native. */
  async #replayDesiredServiceTier(
    observation: CodexSettingsObservationReceipt,
    desired: CodexServiceTierSelection | undefined,
    speedPolicy: CodexFastModeProjection,
    signal: AbortSignal,
  ): Promise<CodexSettingsObservationReceipt> {
    void desired; void speedPolicy; void signal;
    this.#speedSession.scheduleDefaults();
    return observation;
  }

  #desiredSpeedDisabled(projection: CodexFastModeProjection): boolean {
    return codexSpeedPolicyDisables(projection, this.#executionSettings.desiredSettings(
      this.#scope(), this.binding.applicationThreadId,
    )?.serviceTier);
  }

  async #reconcileDisabledFastMode(
    projection: CodexFastModeProjection,
    syncManagedTui = true,
  ): Promise<CodexServiceTierSelection | undefined> {
    if (!this.#desiredSpeedDisabled(projection)) {
      return this.#executionSettings.desiredSettings(
        this.#scope(),
        this.binding.applicationThreadId,
      )?.serviceTier;
    }
    let resolved: CodexExecutionSettingsTuple | null = null;
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (
        !sameSpeedPolicyProjection(
          this.#fastModeSessions.projection(
            this.#scope(),
            this.binding.applicationThreadId,
          ),
          projection,
        )
      ) {
        return undefined;
      }
      try {
        resolved = this.#executionSettings.resolveUnavailableServiceTier(
          this.#scope(),
          {
            applicationThreadId: this.binding.applicationThreadId,
            unavailableServiceTiers: (["fast", "ultrafast"] as const).filter(
              (tier) => codexSpeedPolicyDisables(projection, tier),
            ),
            now: this.#now(),
          },
        );
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (lastError !== undefined) throw lastError;
    if (resolved && syncManagedTui) this.#speedSession.scheduleDefaults();
    return resolved?.serviceTier;
  }

  async #recoverFastModeProjection(projection: CodexFastModeProjection): Promise<void> {
    if (this.#closing || this.#closed || this.#policyHistory) return;
    if (this.#desiredSpeedDisabled(projection)) await this.#reconcileDisabledFastMode(projection, false);
    else await this.#resolveUnofferedServiceTier();
    this.#speedSession.scheduleDefaults();
    if (this.#establishedGeneration !== 0) this.#emit({ type: "capabilities_changed", capabilities: this.#capabilities() });
  }

  #invalidateGoalProjection(): void {
    if (!this.#goalSessions || this.#establishedGeneration === 0) return;
    this.#goalSessions.scheduleInvalidation({
      scope: this.#scope(),
      applicationThreadId: this.binding.applicationThreadId,
      nativeThreadId: this.binding.backendConversationId,
      connectionGeneration: this.#establishedGeneration,
      client: this.#client,
      onSettled: () => {
        this.#speedSession.goalProjectionSettled();
        // Republish through the actor so clients receive a fresh presentation
        // snapshot with updated provider feature state.
        this.#emit({
          type: "capabilities_changed",
          capabilities: this.#capabilities(),
        });
      },
    });
  }

  async #releasePolicyHistory(): Promise<void> {
    const history = this.#policyHistory;
    this.#policyHistory = undefined;
    await history?.reader.close();
  }

  async #readPolicyRejectedHistory(
    inspectedThread: CodexThread,
    generation: number,
    inboundSequence: number,
    signal: AbortSignal,
    rejectedCatalogSelection?: Pick<CodexExecutionSettingsTuple, "model" | "reasoningEffort">,
  ): Promise<CodexStableResumeProjection> {
    const validateQuiescentThread = (thread: CodexThread) => {
      this.#validateThread(thread);
      if (thread.status.type !== "idle" && thread.status.type !== "notLoaded") {
        throw codexError("unavailable", "Codex must become idle before history can be read with the saved execution policy unavailable.",
          "codex_execution_policy_history_not_idle", true);
      }
    };
    validateQuiescentThread(inspectedThread);
    const reader = new CodexHistoryReader({
      client: this.#client,
      threadId: this.binding.backendConversationId,
      correlationScope: this.#correlationScope,
      validateThread: validateQuiescentThread,
      mapError: mapCodexReadError,
      project: (thread, before, limit, captureSignal, timestamps) =>
        this.#projectNativeHistorySliceDurably(thread, before, limit, new Map(), { signal: captureSignal }, timestamps),
    });
    const policyHistory = { reader, capabilities: await reader.backendCapabilities(), rejectedCatalogSelection, recoveryRequested: false };
    this.#policyHistory = policyHistory;
    this.#recoverAllowedExecutionPolicy();
    try {
      const projection = await reader.readSnapshot({ signal });
      this.#assertEstablishmentMayContinue(signal);
      this.#assertCurrentReceipt(generation);
      if (policyHistory.recoveryRequested) {
        throw codexError("unavailable", "Codex activity or execution settings changed while its history was being read.",
          "codex_execution_policy_history_changed", true);
      }
      // Detached history has no native subscription or observed execution
      // tuple. Keep the rejected selection intact until the user repairs it.
      this.#establishedGeneration = generation;
      this.#subscribedGeneration = 0;
      this.#model = undefined;
      this.#modelInputModalities = ["text"];
      this.#nativeThread = undefined;
      this.#snapshotWindow = undefined;
      this.#lastSettingsObservation = undefined;
      this.#projectionInvalidated = false;
      this.#clearPaginatedHistoryAuthority();
      this.#liveProjectionOverlay.dispose();
      this.#markConfirmationUnknown();
      return { ...projection, generation, inboundSequence };
    } catch (error) {
      await this.#releasePolicyHistory();
      throw error;
    }
  }

  async #readResumeUntilQuiet(
    signal: AbortSignal,
  ): Promise<CodexStableResumeProjection> {
    await this.#releasePolicyHistory();
    try {
      for (
        let attempt = 0;
        attempt < MAXIMUM_ESTABLISHMENT_ATTEMPTS;
        attempt += 1
      ) {
        this.#resetPaginatedEstablishmentNotifications();
        this.#assertEstablishmentMayContinue(signal);
        const lifecycle = this.#client.lifecycleSnapshot();
        if (lifecycle.state !== "ready") {
          throw codexError(
            "unavailable",
            "The Codex daemon is not ready.",
            "codex_daemon_not_ready",
            true,
          );
        }

        const controlObservationBeforeRead = this.#controlObservationRevision;
        const inspected = await this.#client.requestWithReceipt(
          codexThreadReadMethod,
          {
            threadId: this.binding.backendConversationId,
            includeTurns: false,
          },
          {
            timeoutMilliseconds: CODEX_HISTORY_TIMEOUT_MILLISECONDS,
            signal,
          },
        );
        this.#assertEstablishmentMayContinue(signal);
        this.#assertCurrentReceipt(inspected.generation);
        this.#validateThread(inspected.result.thread);
        this.#observeCatalogProvider(inspected.result.thread.modelProvider, inspected.generation, inspected.inboundSequence);
        this.#publishControl(inspected.result.thread, inspected.generation, controlObservationBeforeRead, "omitted");
        const historyMode = assertCodexHistoryMode(inspected.result.thread);

        let desiredBeforeResume = this.#executionSettings.desiredSettings(
          this.#scope(), this.binding.applicationThreadId,
        );
        let resumed;
        let requestedNativeResume = false;
        let serviceTierResolution: CodexServiceTierResolution | undefined;
        const controlObservationBeforeResume = this.#controlObservationRevision;
        try {
          // Reading an archive is passive through CodexHistoryReader. An
          // execution attach must restore the native thread before either a
          // retained persistent session or a new resume can admit work. This
          // remains required when future native archive linking is disabled.
          if (isCodexThreadArchived(inspected.result.thread)) {
            const restored = await this.#client.requestWithReceipt(
              codexThreadUnarchiveMethod,
              { threadId: this.binding.backendConversationId },
              { timeoutMilliseconds: CODEX_HISTORY_TIMEOUT_MILLISECONDS, signal },
            );
            this.#assertEstablishmentMayContinue(signal);
            this.#assertCurrentReceipt(restored.generation);
            if (restored.generation !== inspected.generation) {
              throw codexError("unavailable", "Codex changed connection while restoring the thread.",
                "codex_native_restore_generation_changed", true);
            }
            this.#validateThread(restored.result.thread);
            if (isCodexThreadArchived(restored.result.thread)) {
              throw codexError("incompatible_protocol", "Codex did not confirm the thread was restored.",
                "codex_native_restore_unconfirmed");
            }
          }
          resumed = await this.#client.persistentSessions?.reattachThread(
            this.binding.backendConversationId,
            {
              timeoutMilliseconds: CODEX_HISTORY_TIMEOUT_MILLISECONDS,
              signal,
            },
          );
          if (!resumed) {
            if (desiredBeforeResume) {
              try {
                this.#executionSettings.assertExecutionPolicyAllowed(desiredBeforeResume);
                this.#assertModelPolicyAllowed(desiredBeforeResume.model, desiredBeforeResume.reasoningEffort);
              } catch (error) {
                if (!isExecutionPolicyRejected(error)) throw error;
                return await this.#readPolicyRejectedHistory(inspected.result.thread, inspected.generation, inspected.inboundSequence, signal);
              }
            }
            const cliEnvironment =
              await this.#acquireAgentToolCliEnvironment(signal);
            this.#assertEstablishmentMayContinue(signal);
            const lifecycleAfterCliEnvironment = this.#client.lifecycleSnapshot();
            if (
              lifecycleAfterCliEnvironment.state !== "ready" ||
              lifecycleAfterCliEnvironment.generation !== inspected.generation
            ) {
              continue;
            }
            this.#assertCurrentReceipt(inspected.generation);
            const executionEnvironment = await this.#resolveThreadEnvironment(this.binding.applicationThreadId);
            // A new native subscription can rebuild the thread from global
            // config even while the external app-server process stays alive.
            // Restore the saved model, effort and security selection for that
            // reconstruction. A turn-level effort override alone cannot fix
            // an invalid session baseline inherited from config.toml.
            // Codex ignores these overrides when another subscription retains
            // the live session, whose returned settings remain authoritative.
            const resumeResolution = await this.#resolveUnofferedServiceTier();
            desiredBeforeResume = resumeResolution.desired;
            serviceTierResolution = resumeResolution;
            this.#assertEstablishmentMayContinue(signal);
            this.#assertCurrentReceipt(inspected.generation);
            if (desiredBeforeResume) {
              try {
                this.#executionSettings.assertExecutionPolicyAllowed(desiredBeforeResume);
                this.#assertModelPolicyAllowed(desiredBeforeResume.model, desiredBeforeResume.reasoningEffort);
              } catch (error) {
                if (!isExecutionPolicyRejected(error)) throw error;
                this.#releaseAgentToolCliEnvironmentLease();
                return await this.#readPolicyRejectedHistory(inspected.result.thread, inspected.generation, inspected.inboundSequence, signal);
              }
              // Session prewarming validates this baseline before the first
              // turn. Never pin an effort that the current model no longer
              // accepts, even when the saved selection remains policy-allowed.
              const admittedEffort = await this.#resolveImportedReasoningEffort(
                desiredBeforeResume.model, desiredBeforeResume.reasoningEffort, inspected.result.thread.modelProvider,
              );
              this.#assertEstablishmentMayContinue(signal);
              this.#assertCurrentReceipt(inspected.generation);
              const latestDesired = this.#executionSettings.desiredSettings(this.#scope(), this.binding.applicationThreadId);
              if (!latestDesired || !sameExecutionSettingsTuple(desiredBeforeResume, latestDesired)) continue;
              if (admittedEffort !== desiredBeforeResume.reasoningEffort) {
                this.#releaseAgentToolCliEnvironmentLease();
                return await this.#readPolicyRejectedHistory(
                  inspected.result.thread, inspected.generation, inspected.inboundSequence, signal,
                  { model: desiredBeforeResume.model, reasoningEffort: desiredBeforeResume.reasoningEffort },
                );
              }
            }
            const resumePolicy = desiredBeforeResume
              ? codexExecutionPolicy(desiredBeforeResume).thread
              : undefined;
            const resumeConfig = withCodexAgentToolCliEnvironment(
              withCodexExecutionEnvironment({ ...resumePolicy?.configOverrides,
                ...(desiredBeforeResume ? { model_reasoning_effort: desiredBeforeResume.reasoningEffort } : {}),
                ...(this.#executionSettings.isSedesCreated(this.#scope(), this.binding.applicationThreadId, this.binding.backendConversationId)
                  ? CODEX_STEP_MODEL_SWITCHING_CONFIG : {}),
              }, executionEnvironment),
              {
                resolution: cliEnvironment,
                executionEnvironment,
                applicationThreadId: this.binding.applicationThreadId,
              },
            );
            requestedNativeResume = true;
            resumed = await this.#client.requestWithReceipt(
              codexThreadResumeMethod,
              {
                threadId: this.binding.backendConversationId,
                ...(desiredBeforeResume ? { model: desiredBeforeResume.model } : {}),
                ...(resumePolicy
                  ? {
                      sandbox: resumePolicy.sandbox,
                      approvalPolicy: resumePolicy.approvalPolicy,
                      approvalsReviewer: resumePolicy.approvalsReviewer,
                    }
                  : {}),
                ...(Object.keys(resumeConfig).length > 0
                  ? { config: resumeConfig }
                  : {}),
                ...(historyMode === "paginated"
                  ? {
                      excludeTurns: true as const,
                      initialTurnsPage: {
                        limit: SNAPSHOT_TURN_LIMIT,
                        sortDirection: "desc" as const,
                        itemsView: "notLoaded" as const,
                      },
                    }
                  : {}),
              },
              {
                environmentVariablesFingerprint: this.#resolveThreadEnvironment.fingerprint?.(this.binding.applicationThreadId),
                timeoutMilliseconds: CODEX_HISTORY_TIMEOUT_MILLISECONDS,
                signal,
              },
            );
          }
        } catch (resumeError) {
          if (!isUnmaterializedThreadError(resumeError)) {
            if (
              !isMissingPaginatedSourceRolloutError(
                resumeError,
                inspected.result.thread,
              ) ||
              (this.#snapshotWindow?.orderedBackendTurnIds.length ?? 0) !== 0
            ) {
              throw resumeError;
            }
            if (resumeError.generation !== inspected.generation) {
              continue;
            }
            // A newly created paginated root can have a live empty session
            // before its source rollout exists. Confirm full native history;
            // metadata alone cannot distinguish it from lost history.
            const confirmation = await this.#client.requestWithReceipt(
              codexThreadReadMethod,
              {
                threadId: this.binding.backendConversationId,
                includeTurns: true,
              },
              {
                timeoutMilliseconds: CODEX_HISTORY_TIMEOUT_MILLISECONDS,
                signal,
              },
            );
            this.#assertEstablishmentMayContinue(signal);
            if (confirmation.generation !== inspected.generation) {
              continue;
            }
            this.#validateThread(confirmation.result.thread);
            if (!isEmptyPaginatedRoot(confirmation.result.thread)) {
              throw resumeError;
            }
          }
          if (resumeError.generation !== inspected.generation) {
            continue;
          }
          const lifecycleBeforeEmptyConfirmation =
            this.#client.lifecycleSnapshot();
          if (
            lifecycleBeforeEmptyConfirmation.state !== "ready" ||
            lifecycleBeforeEmptyConfirmation.generation !== inspected.generation
          ) {
            continue;
          }
          if (historyMode === "paginated") {
            if (
              inspected.result.thread.turns.length !== 0 ||
              inspected.result.thread.status.type === "active"
            ) {
              throw resumeError;
            }
            const projectionThread: CodexThread = {
              ...inspected.result.thread,
              status: { type: "idle" },
              turns: [],
            };
            const adapter = new CodexPaginatedHistoryAdapter({
              client: this.#client,
              thread: inspected.result.thread,
              generation: inspected.generation,
              correlationScope: this.#correlationScope,
            });
            const page: CodexPaginatedNativePage = {
              thread: projectionThread,
              itemTimestamps: new Map(),
              source: { segments: [] },
            };
            const projection =
              await this.#projectThreadHistoryDurably(projectionThread);
            await this.#refreshEmptyThreadFastMode(inspected.generation, signal);
            const current = this.#client.lifecycleSnapshot();
            if (
              current.state !== "ready" ||
              current.generation !== inspected.generation
            ) {
              continue;
            }
            this.#subscribedGeneration = inspected.generation;
            this.#model = undefined;
            this.#modelInputModalities = ["text"];
            const installed = this.#installProjection(
              projection,
              projectionThread,
              inspected.generation,
              projectionThread,
              new Map(),
              { adapter, page },
              inspected.inboundSequence,
            );
            return {
              ...installed,
              generation: inspected.generation,
              inboundSequence: inspected.inboundSequence,
            };
          }
          let fullHistoryConfirmed = false;
          try {
            await this.#client.requestWithReceipt(
              codexThreadReadMethod,
              {
                threadId: this.binding.backendConversationId,
                includeTurns: true,
              },
              {
                timeoutMilliseconds: CODEX_HISTORY_TIMEOUT_MILLISECONDS,
                signal,
              },
            );
            fullHistoryConfirmed = true;
          } catch (confirmationError) {
            if (!isUnmaterializedThreadError(confirmationError)) {
              throw confirmationError;
            }
            if (confirmationError.generation !== inspected.generation) {
              continue;
            }
          }
          if (fullHistoryConfirmed) {
            // A successful full-history read disproves the empty-thread
            // classification. Preserve the original resume failure rather
            // than installing a metadata-only projection.
            throw resumeError;
          }
          // Current Codex releases reject resume for an empty thread, but the
          // attempt still carries the freshly resolved config so a release
          // that can materialize here never establishes with stale CLI
          // eligibility. For the known rejection, thread/start remains the
          // authoritative config source until the first message materializes
          // the thread.
          const projection = await this.#projectThreadHistoryDurably(
            inspected.result.thread,
          );
          await this.#refreshEmptyThreadFastMode(inspected.generation, signal);
          const current = this.#client.lifecycleSnapshot();
          if (
            current.state !== "ready" ||
            current.generation !== inspected.generation
          ) {
            continue;
          }
          this.#subscribedGeneration = inspected.generation;
          this.#model = undefined;
          this.#modelInputModalities = ["text"];
          const installed = this.#installProjection(
            projection,
            inspected.result.thread,
            inspected.generation,
            inspected.result.thread,
            inferLiveProjectionItems(inspected.result.thread),
            undefined,
            inspected.inboundSequence,
          );
          return {
            ...installed,
            generation: inspected.generation,
            inboundSequence: inspected.inboundSequence,
          };
        }
        // A successful resume subscribes this connection even if close or a
        // lifecycle transition raced its response.
        this.#subscribedGeneration = resumed.generation;
        this.#assertEstablishmentMayContinue(signal);
        this.#assertCurrentReceipt(resumed.generation);
        this.#validateThread(resumed.result.thread);
        if (resumed.result.cwd !== this.#canonicalWorkspacePath) {
          throw bindingMismatch();
        }
        if (assertCodexHistoryMode(resumed.result.thread) !== historyMode) {
          throw codexError(
            "incompatible_protocol",
            "Codex changed history mode while the thread was attaching.",
            "codex_history_mode_changed",
          );
        }
        this.#publishControl(resumed.result.thread, resumed.generation, controlObservationBeforeResume,
          historyMode === "legacy" ? "included" : "omitted");
        if (requestedNativeResume) this.#usageCapture?.resumed({ generation: resumed.generation, sequence: resumed.inboundSequence,
          idle: resumed.result.thread.status.type === "idle" });
        let projection: CodexWindowProjection;
        let projectionThread: CodexThread;
        let paginatedInstallation:
          | {
              readonly adapter: CodexPaginatedHistoryAdapter;
              readonly page: CodexPaginatedNativePage;
            }
          | undefined;
        if (historyMode === "legacy") {
          assertCompleteLegacyResume(resumed.result);
          projectionThread = resumed.result.thread;
          projection =
            await this.#projectThreadHistoryDurably(projectionThread);
        } else {
          const adapter = new CodexPaginatedHistoryAdapter({
            client: this.#client,
            thread: resumed.result.thread,
            generation: resumed.generation,
            correlationScope: this.#correlationScope,
          });
          const page = await adapter.bootstrap(resumed.result, signal);
          projectionThread = page.thread;
          projection = await this.#projectThreadHistoryDurably(page.thread, page.itemTimestamps);
          paginatedInstallation = { adapter, page };
        }
        if (
          this.#establishmentMutationRequiresRetry(
            resumed,
            historyMode === "paginated",
          )
        ) {
          continue;
        }
        const current = this.#client.lifecycleSnapshot();
        if (
          current.state !== "ready" ||
          current.generation !== resumed.generation
        ) {
          continue;
        }
        if (historyMode === "paginated") {
          // History can disprove retained control, but cannot grant it. Keep
          // the pre-resume fence so newer live control observations win.
          const control = this.#controlTurn;
          if (control?.generation === resumed.generation && control.turnId !== null &&
              controlObservationBeforeResume === this.#controlObservationRevision &&
              activeNativeTurnId(projectionThread) !== control.turnId) {
            this.#controlTurn = undefined;
            this.#speedSession.invalidate();
          }
        }
        this.#observeCatalogProvider(resumed.result.modelProvider, resumed.generation, resumed.inboundSequence);
        let settingsReceipt: CodexSettingsObservationReceipt = {
          generation: resumed.generation,
          inboundSequence: resumed.inboundSequence,
          modelProvider: resumed.result.modelProvider,
          settings: codexObservedThreadExecutionSettings(
            resumed.result.model,
            resumed.result.reasoningEffort,
            resumed.result.serviceTier,
            resumed.result.approvalPolicy,
            resumed.result.approvalsReviewer,
            resumed.result.sandbox,
          ),
        };
        const fastModeProjection = await this.#fastModeSessions.refresh({
          scope: this.#scope(),
          applicationThreadId: this.binding.applicationThreadId,
          nativeThreadId: this.binding.backendConversationId,
          connectionGeneration: resumed.generation,
          client: this.#client,
          signal,
          onRecovered: async (projection) =>
            await this.#recoverFastModeProjection(projection),
          shouldRecover: () => !this.#closing && !this.#closed,
        });
        // The retained tier is durable intent and stays authoritative over
        // the observed native tier during import; the replay tier is only the
        // permission to write it natively now.
        let retainedServiceTier: CodexServiceTierSelection | undefined;
        let replayServiceTier: CodexServiceTierSelection | undefined;
        if (this.#desiredSpeedDisabled(fastModeProjection)) {
          retainedServiceTier =
            await this.#reconcileDisabledFastMode(fastModeProjection);
          replayServiceTier = retainedServiceTier;
        } else {
          // A retained persistent session resumes without Sedes's resume
          // overrides, so its tier is resolved before the replay instead.
          const resolution =
            serviceTierResolution ?? (await this.#resolveUnofferedServiceTier());
          const desired = resolution.desired;
          // The replay writes only the tier, onto whichever model Codex
          // resumed; withhold a tier that model does not offer. Importing
          // another resumed model is a model change, so a tier that model
          // does not offer is retained as Standard.
          const resumedModel = settingsReceipt.settings.model;
          const offeredOnResumedModel =
            !desired || resumedModel === desired.model
              ? resolution.writable || undefined
              : await this.#serviceTierOfferedOn(
                  resumedModel,
                  desired.serviceTier,
                );
          retainedServiceTier =
            desired && offeredOnResumedModel === false
              ? "standard"
              : desired?.serviceTier;
          replayServiceTier =
            desired && offeredOnResumedModel === true
              ? desired.serviceTier
              : undefined;
        }
        this.#assertEstablishmentMayContinue(signal);
        settingsReceipt = await this.#replayDesiredServiceTier(
          settingsReceipt,
          replayServiceTier,
          fastModeProjection,
          signal,
        );
        let historyRaced = false;
        for (
          let settingsAttempt = 0;
          settingsAttempt < MAXIMUM_ESTABLISHMENT_ATTEMPTS;
          settingsAttempt += 1
        ) {
          const newerSettings = this.#newerSettingsObservation(settingsReceipt);
          if (newerSettings) settingsReceipt = newerSettings;
          // The resumed backend tuple is authoritative for desired intent:
          // always resolve the import candidate, not only when the durable
          // row is empty.
          const desiredReasoningEffort =
            await this.#resolveImportedReasoningEffort(
              settingsReceipt.settings.model,
              settingsReceipt.settings.reasoningEffort,
              settingsReceipt.modelProvider,
            );
          this.#assertEstablishmentMayContinue(signal);
          this.#assertCurrentReceipt(resumed.generation);
          if (
            this.#establishmentMutationRequiresRetry(
              resumed,
              historyMode === "paginated",
            )
          ) {
            historyRaced = true;
            break;
          }
          const racedSettings = this.#newerSettingsObservation(settingsReceipt);
          if (racedSettings) {
            const valuesMatch = sameSettingsObservation(
              settingsReceipt,
              racedSettings,
            );
            settingsReceipt = racedSettings;
            if (!valuesMatch) continue;
          }
          this.#model = {
            provider: settingsReceipt.modelProvider,
            id: settingsReceipt.settings.model,
            ...(settingsReceipt.settings.reasoningEffort
              ? { reasoningEffort: settingsReceipt.settings.reasoningEffort }
              : {}),
          };
          this.#modelInputModalities = ["text"];
          await this.#refreshModelInputModalities(
            settingsReceipt.settings.model,
          );
          this.#confirmEffective(
            settingsReceipt.settings,
            resumed.generation,
            importedDesiredSettings(
              settingsReceipt.settings,
              desiredReasoningEffort,
              retainedServiceTier,
            ),
          );
          this.#markSettingsObservationApplied(settingsReceipt);
          const installed = this.#installProjection(
            projection,
            projectionThread,
            resumed.generation,
            projectionThread,
            inferLiveProjectionItems(projectionThread),
            paginatedInstallation,
            resumed.inboundSequence,
          );
          this.#armPaginatedEstablishmentCatchUp(
            historyMode,
            resumed.generation,
            resumed.inboundSequence,
          );
          return {
            ...installed,
            generation: resumed.generation,
            inboundSequence: resumed.inboundSequence,
          };
        }
        if (historyRaced) continue;
        this.#assertEstablishmentMayContinue(signal);
        this.#assertCurrentReceipt(resumed.generation);
        if (
          this.#establishmentMutationRequiresRetry(
            resumed,
            historyMode === "paginated",
          )
        ) {
          continue;
        }
        settingsReceipt =
          this.#newerSettingsObservation(settingsReceipt) ?? settingsReceipt;
        this.#model = {
          provider: settingsReceipt.modelProvider,
          id: settingsReceipt.settings.model,
          ...(settingsReceipt.settings.reasoningEffort
            ? { reasoningEffort: settingsReceipt.settings.reasoningEffort }
            : {}),
        };
        this.#modelInputModalities = ["text"];
        await this.#refreshModelInputModalities(settingsReceipt.settings.model);
        // Settings-only churn must not make stable history unavailable. The
        // next-turn guard remains unresolved and fail-closed. A later stable
        // observation can retry initialization without rereading history.
        this.#confirmEffective(settingsReceipt.settings, resumed.generation);
        this.#markSettingsObservationApplied(settingsReceipt);
        const installed = this.#installProjection(
          projection,
          projectionThread,
          resumed.generation,
          projectionThread,
          inferLiveProjectionItems(projectionThread),
          paginatedInstallation,
          resumed.inboundSequence,
        );
        this.#armPaginatedEstablishmentCatchUp(
          historyMode,
          resumed.generation,
          resumed.inboundSequence,
        );
        return {
          ...installed,
          generation: resumed.generation,
          inboundSequence: resumed.inboundSequence,
        };
      }
      throw codexError(
        "unavailable",
        "Codex history did not become stable during reconciliation.",
        "codex_projection_not_quiet",
        true,
      );
    } catch (error) {
      if (signal.aborted) throw projectionCancelled(signal.reason);
      throw mapCodexReadError(error);
    }
  }

  #installProjection(
    projection: CodexWindowProjection,
    settledNativeThread: CodexThread,
    generation: number,
    liveNativeThread: CodexThread = settledNativeThread,
    streamingNativeItems: CodexStreamingNativeItems = inferLiveProjectionItems(
      liveNativeThread,
    ),
    paginatedInstallation?: {
      readonly adapter: CodexPaginatedHistoryAdapter;
      readonly page: CodexPaginatedNativePage;
    },
    coveredInboundSequence?: number,
  ): Pick<CodexStableResumeProjection, "snapshot" | "history"> {
    return this.#projectionWorkQueue.execute(() => {
      if (
        this.#snapshotWindow &&
        !this.#projectionInvalidated &&
        serializedUtf8Bytes(this.#snapshotWindow) !==
          this.#projectionSerializedBytes
      ) {
        throw codexError(
          "incompatible_protocol",
          "The Codex projection byte ledger drifted.",
          "codex_projection_byte_ledger_drift",
          false,
          undefined,
          true,
        );
      }
      const snapshot = projection.snapshot;
      this.#usageCapture?.registerTurns(Object.values(snapshot.turnsById), settledNativeThread.turns.map(turn => turn.id));
      const projectionBytes = verifiedCodexProjectionBytes(projection);
      const normalizedSettled = normalizeCodexTurnStatuses(settledNativeThread);
      const normalizedLive = normalizeCodexTurnStatuses(liveNativeThread);
      if (
        this.#nativeThread &&
        this.#nativeThread.historyMode !== normalizedSettled.historyMode
      ) {
        throw codexError(
          "incompatible_protocol",
          "Codex changed history mode for an attached thread.",
          "codex_history_mode_changed",
        );
      }
      if (
        normalizedSettled.historyMode !== "legacy" &&
        normalizedSettled.historyMode !== "paginated"
      ) {
        throw codexError(
          "incompatible_protocol",
          "Codex returned an unknown history mode.",
          "codex_history_mode_invalid",
        );
      }
      const retainedSettled =
        normalizedSettled.historyMode === "paginated"
          ? {
              ...normalizedSettled,
              turns: normalizedSettled.turns.filter(({ id }) =>
                projection.backendTurnIdByNativeId.has(id),
              ),
            }
          : normalizedSettled;
      if (paginatedInstallation) {
        if (normalizedSettled.historyMode !== "paginated") {
          throw codexError(
            "incompatible_protocol",
            "Codex mixed paginated history authority with a legacy thread.",
            "codex_history_mode_changed",
          );
        }
        paginatedInstallation.adapter.installCurrentBoundary(
          paginatedInstallation.page,
          projection.startNativeTurnIndex,
          new Set(projection.backendTurnIdByNativeId.keys()),
        );
        this.#paginatedHistoryAdapter = paginatedInstallation.adapter;
        this.#paginatedIdleGuardToken = undefined;
        this.#clearCoveredIntakeEvidence(generation, coveredInboundSequence);
        const retainedRawSettled: CodexThread = {
          ...settledNativeThread,
          turns: settledNativeThread.turns.filter(({ id }) =>
            projection.backendTurnIdByNativeId.has(id),
          ),
        };
        if (this.#pendingCompaction) {
          const sameContinuity =
            this.#client.dispatchContinuity() ===
            this.#pendingCompaction.dispatchContinuity;
          if (
            this.#pendingCompaction.settled ||
            !sameContinuity ||
            hasPositiveCompactionSettlement(
              retainedRawSettled,
              this.#pendingCompaction,
            )
          ) {
            this.#pendingCompaction = undefined;
          } else {
            this.#pendingCompaction.generation = generation;
          }
        }
      } else if (normalizedSettled.historyMode === "legacy") {
        this.#paginatedHistoryAdapter = undefined;
        this.#paginatedHistoryPreviousCursor = undefined;
        this.#paginatedIdleGuardToken = undefined;
        this.#pendingCompaction = undefined;
        this.#clearCoveredIntakeEvidence(generation, coveredInboundSequence);
      } else if (!this.#paginatedHistoryAdapter) {
        throw codexError(
          "invalid_state",
          "Codex paginated history authority is not installed.",
          "codex_history_not_established",
        );
      }
      const previousPaginatedVisibleTurnIds =
        !paginatedInstallation && normalizedSettled.historyMode === "paginated"
          ? (this.#nativeThread?.turns.map(({ id }) => id) ?? [])
          : undefined;
      this.#projectionInstallEpoch += 1;
      this.#snapshotWindow = snapshot;
      this.#itemTimestamps = projection.itemTimestamps;
      this.#projectedItemByNativeCoordinate = new Map(
        projection.projectedItemByNativeCoordinate,
      );
      this.#projectedItemCount = projection.projectedItemCount;
      this.#reservedViewedImageBytes = projection.reservedViewedImageBytes;
      this.#reservedViewedImagesByTurn = new Map();
      for (const { identity } of projection.pendingViewedImages) {
        this.#reservedViewedImagesByTurn.set(identity.backendTurnId,
          (this.#reservedViewedImagesByTurn.get(identity.backendTurnId) ?? 0) + 1);
      }
      this.#projectionSerializedBytes = projectionBytes;
      this.#nativeThread = retainedSettled;
      const projectedNativeTurnIds = new Set(
        [...projection.projectedItemByNativeCoordinate.values()].map(
          ({ nativeTurnId }) => nativeTurnId,
        ),
      );
      for (const nativeTurnId of projection.backendTurnIdByNativeId.keys()) {
        projectedNativeTurnIds.add(nativeTurnId);
      }
      this.#nativeTurnById = new Map(
        retainedSettled.turns
          .filter(({ id }) => projectedNativeTurnIds.has(id))
          .map((turn) => [turn.id, turn]),
      );
      this.#streamingNativeItems =
        copyStreamingNativeItems(streamingNativeItems);
      this.#projectionInvalidated = false;
      this.#terminalErrorRecoveryGeneration = undefined;
      this.#terminalErrorFallbackThread = undefined;
      this.#failureFencedGeneration = undefined;
      this.#liveProjectionOverlay.reset({
        generation,
        installEpoch: this.#projectionInstallEpoch,
        seeds: liveProjectionSeeds(
          normalizedLive,
          projection,
          this.#streamingNativeItems,
        ),
      });
      if (this.#liveProjectionOverlay.invalidated) {
        throw codexError(
          "incompatible_protocol",
          "The Codex live projection exceeded its bounded state.",
          "codex_live_projection_overflow",
          false,
          undefined,
          true,
        );
      }
      if (this.#establishing || this.#establishedGeneration !== generation) {
        this.#historyNonce = randomUUID();
      }
      if (retainedSettled.historyMode === "paginated") {
        const retainedVisibleTurnIds = retainedSettled.turns.map(({ id }) => id);
        if (previousPaginatedVisibleTurnIds) {
          const previousSet = new Set(previousPaginatedVisibleTurnIds);
          const visibleOrder = [
            ...previousPaginatedVisibleTurnIds,
            ...retainedVisibleTurnIds.filter((id) => !previousSet.has(id)),
          ];
          this.#paginatedHistoryAdapter!.noteLiveVisibleTurns(
            visibleOrder,
            new Set(retainedVisibleTurnIds),
          );
        }
        this.#paginatedHistoryPreviousCursor =
          this.#paginatedHistoryAdapter!.cursorAfterCurrentTurns(
            retainedVisibleTurnIds,
          );
      }
      this.#establishedGeneration = generation;
      this.#viewedImageCapture.schedule(projection.pendingViewedImages, this.#establishing ? 4 : 32);
      if (projection.pendingViewedImages.some(({ retained }) => retained)) {
        this.#viewedImageCompletionPending = true;
      }
      this.#interactions.activate(generation);
      if (this.#usageGeneration !== generation) {
        this.#usage = {};
        this.#usageGeneration = 0;
      }
      return {
        snapshot: structuredClone(this.#snapshotWindow),
        history: {
          operational: true,
          ...((
            retainedSettled.historyMode === "paginated"
              ? this.#paginatedHistoryPreviousCursor
              : projection.startNativeTurnIndex > 0
                ? this.#historyCursor(projection.startNativeTurnIndex)
                : undefined
          )
            ? {
                previousCursor:
                  retainedSettled.historyMode === "paginated"
                    ? this.#paginatedHistoryPreviousCursor
                    : this.#historyCursor(projection.startNativeTurnIndex),
              }
            : {}),
        },
      };
    });
  }

  #validateThread(thread: CodexThread): void {
    if (
      thread.id !== this.binding.backendConversationId ||
      !isCodexDiscoverableThread(thread, this.#canonicalWorkspacePath)
    ) {
      throw bindingMismatch();
    }
  }

  #assertCurrentReceipt(generation: number): void {
    const lifecycle = this.#client.lifecycleSnapshot();
    if (lifecycle.state !== "ready" || lifecycle.generation !== generation) {
      throw codexError(
        "unavailable",
        "The Codex daemon generation changed during reconciliation.",
        "codex_generation_changed",
        true,
      );
    }
  }

  #assertMutableProjection(): CodexThread {
    if (this.#policyHistory) {
      const desired = this.#executionSettings.desiredSettings(this.#scope(), this.binding.applicationThreadId);
      if (desired) {
        this.#executionSettings.assertExecutionPolicyAllowed(desired);
        this.#assertModelPolicyAllowed(desired.model, desired.reasoningEffort);
        if (this.#policyHistory.rejectedCatalogSelection?.model === desired.model &&
            this.#policyHistory.rejectedCatalogSelection.reasoningEffort === desired.reasoningEffort) {
          throw codexError("rejected", "The selected Codex model or reasoning effort is no longer available.",
            "codex_execution_settings_catalog_rejected");
        }
      }
      throw codexError("unavailable", "Codex must restore its allowed execution settings before accepting work.",
        "codex_execution_policy_reconciliation_required", true);
    }
    const lifecycle = this.#client.lifecycleSnapshot();
    if (
      lifecycle.state !== "ready" ||
      lifecycle.generation !== this.#establishedGeneration ||
      !this.#nativeThread ||
      !this.#snapshotWindow
    ) {
      throw codexError(
        "unavailable",
        "Codex must be reconciled before it can be mutated.",
        "codex_mutation_reconciliation_required",
        true,
      );
    }
    return this.#nativeThread;
  }

  #abortPendingAdmissions(): void {
    for (const controller of this.#pendingAdmissionAborts) {
      controller.abort();
    }
  }

  #clearCoveredIntakeEvidence(
    generation: number,
    coveredInboundSequence: number | undefined,
  ): void {
    if (
      this.#intakeInvalidated &&
      (this.#intakeInvalidated.generation !== generation ||
        (coveredInboundSequence !== undefined &&
          this.#intakeInvalidated.sequence <= coveredInboundSequence))
    ) {
      this.#intakeInvalidated = undefined;
    }
    if (
      this.#lastObservedThreadStatus &&
      (this.#lastObservedThreadStatus.generation !== generation ||
        (coveredInboundSequence !== undefined &&
          this.#lastObservedThreadStatus.sequence <= coveredInboundSequence))
    ) {
      this.#lastObservedThreadStatus = undefined;
    }
    if (
      this.#lastObservedStartedTurn &&
      (this.#lastObservedStartedTurn.generation !== generation ||
        (coveredInboundSequence !== undefined &&
          this.#lastObservedStartedTurn.sequence <= coveredInboundSequence))
    ) {
      this.#lastObservedStartedTurn = undefined;
    }
    for (const key of this.#pendingUnobservedCompletions) {
      const [keyGenStr, keySeqStr] = key.split(":");
      const keyGen = Number(keyGenStr);
      const keySeq = Number(keySeqStr);
      if (
        keyGen !== generation ||
        (coveredInboundSequence !== undefined && keySeq <= coveredInboundSequence)
      ) {
        this.#pendingUnobservedCompletions.delete(key);
      }
    }
  }

  async #awaitNotificationWorkAbortable(requireIdle: boolean): Promise<void> {
    const abortController = new AbortController();
    this.#pendingAdmissionAborts.add(abortController);
    try {
      await new Promise<void>((resolve, reject) => {
        if (abortController.signal.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        const onAbort = () =>
          reject(new DOMException("Aborted", "AbortError"));
        abortController.signal.addEventListener("abort", onAbort, {
          once: true,
        });
        this.#notificationWork.then(
          () => {
            abortController.signal.removeEventListener("abort", onAbort);
            resolve();
          },
          () => {
            abortController.signal.removeEventListener("abort", onAbort);
            resolve();
          },
        );
      });
    } catch {
      if (abortController.signal.aborted) {
        this.#assertSynchronousIntakeNotBlocking(requireIdle);
      }
    } finally {
      this.#pendingAdmissionAborts.delete(abortController);
    }
  }

  #assertSynchronousIntakeNotBlocking(requireIdle: boolean): void {
    const generation = this.#establishedGeneration;
    if (
      this.#projectionInvalidated ||
      this.#intakeInvalidated?.generation === generation
    ) {
      throw codexError(
        "unavailable",
        "Codex must be reconciled before this mutation can start.",
        "codex_mutation_reconciliation_required",
        true,
      );
    }
    if (
      this.#inflightHeadRecoveryCount > 0 ||
      this.#pendingUnobservedCompletions.size > 0
    ) {
      throw codexError(
        "unavailable",
        "Codex must finish recovering durable history before this mutation can start.",
        "codex_history_reconciliation_required",
        true,
      );
    }
    const thread = this.#nativeThread;
    const mustBeIdle = requireIdle || thread?.historyMode === "paginated";
    if (!mustBeIdle) return;
    const hasPendingCompaction =
      this.#pendingCompaction !== undefined &&
      !this.#pendingCompaction.settled &&
      (this.#pendingCompaction.generation === generation ||
        this.#client.dispatchContinuity() ===
          this.#pendingCompaction.dispatchContinuity);
    if (hasPendingCompaction && this.#pendingCompaction!.ambiguousSettlement) {
      throw codexError(
        "unavailable",
        "Codex compaction settlement could not be confirmed; reconciliation is required before starting another mutation.",
        "codex_history_reconciliation_required",
        true,
      );
    }
    if (
      hasPendingCompaction ||
      this.#lastObservedStartedTurn?.generation === generation ||
      (this.#controlTurn?.generation === generation &&
        Boolean(this.#controlTurn.turnId)) ||
      (this.#lastObservedThreadStatus?.generation === generation &&
        this.#lastObservedThreadStatus.type === "active")
    ) {
      throw codexError(
        "invalid_state",
        "A Codex turn is already active.",
        "codex_turn_already_active",
      );
    }
    if (
      thread?.historyMode === "paginated" &&
      this.#lastObservedThreadStatus?.generation === generation
    ) {
      const knownFailedThread =
        thread.status.type === "systemError" ||
        thread.turns.at(-1)?.status === "failed";
      if (
        this.#lastObservedThreadStatus.type === "notLoaded" ||
        (this.#lastObservedThreadStatus.type === "systemError" &&
          !knownFailedThread)
      ) {
        throw codexError(
          "unavailable",
          "Codex thread metadata requires reconciliation before this mutation can start.",
          "codex_history_reconciliation_required",
          true,
        );
      }
    }
  }

  #assertSynchronousMutationAdmission(options: {
    readonly requireIdle: boolean;
    readonly expectedGeneration?: number;
    readonly expectedHeadTurnId?: string;
    readonly expectedLastPositiveActivity?: {
      readonly generation: number;
      readonly sequence: number;
    };
    readonly expectedTurnCompletedSequence?: {
      readonly generation: number;
      readonly sequence: number;
    };
    readonly expectedObservedThreadStatus?: {
      readonly generation: number;
      readonly sequence: number;
      readonly type: CodexThread["status"]["type"];
    };
    readonly expectedGuardToken?: number;
    readonly checkExpectedState?: boolean;
  }): CodexThread {
    const thread = this.#assertMutableProjection();
    this.#assertSynchronousIntakeNotBlocking(options.requireIdle);
    if (
      options.expectedGeneration !== undefined &&
      options.expectedGeneration !== this.#establishedGeneration
    ) {
      throw codexError(
        "unavailable",
        "Codex must be reconciled before this mutation can start.",
        "codex_history_reconciliation_required",
        true,
      );
    }
    const mustBeIdle = options.requireIdle || thread.historyMode === "paginated";
    if (mustBeIdle && thread.status.type === "active") {
      throw codexError(
        "invalid_state",
        "A Codex turn is already active.",
        "codex_turn_already_active",
      );
    }
    if (options.checkExpectedState) {
      const observedStatusChangedToNonIdle =
        this.#lastObservedThreadStatus !==
          options.expectedObservedThreadStatus &&
        this.#lastObservedThreadStatus?.generation ===
          this.#establishedGeneration &&
        this.#lastObservedThreadStatus.type !== "idle";
      if (
        observedStatusChangedToNonIdle ||
        thread.turns.at(-1)?.id !== options.expectedHeadTurnId ||
        this.#lastPositiveActivity !== options.expectedLastPositiveActivity ||
        this.#lastObservedTurnCompletedSequence !==
          options.expectedTurnCompletedSequence ||
        this.#paginatedIdleGuardToken !== options.expectedGuardToken
      ) {
        throw codexError(
          "unavailable",
          "Codex thread state changed while confirming idle before mutation.",
          "codex_history_reconciliation_required",
          true,
        );
      }
    }
    return thread;
  }

  async #confirmPaginatedIdleBeforeMutation(
    requireIdle: boolean,
  ): Promise<{
    readonly expectedGeneration: number;
    readonly confirmedGuardToken: number | undefined;
    readonly expectedHeadTurnId: string | undefined;
    readonly expectedLastPositiveActivity:
      | { readonly generation: number; readonly sequence: number }
      | undefined;
    readonly expectedTurnCompletedSequence:
      | { readonly generation: number; readonly sequence: number }
      | undefined;
    readonly expectedObservedThreadStatus:
      | {
          readonly generation: number;
          readonly sequence: number;
          readonly type: CodexThread["status"]["type"];
        }
      | undefined;
    readonly checkExpectedState: boolean;
  }> {
    const thread = this.#assertSynchronousMutationAdmission({ requireIdle });
    const generation = this.#establishedGeneration;
    const needsIdleConfirmation =
      this.#paginatedIdleGuardToken !== undefined ||
      this.#lastPositiveActivity?.generation === generation ||
      this.#lastObservedTurnCompletedSequence?.generation === generation;
    if (thread.historyMode !== "paginated" || !needsIdleConfirmation) {
      return {
        expectedGeneration: this.#establishedGeneration,
        confirmedGuardToken: undefined,
        expectedHeadTurnId: undefined,
        expectedLastPositiveActivity: undefined,
        expectedTurnCompletedSequence: undefined,
        expectedObservedThreadStatus: undefined,
        checkExpectedState: false,
      };
    }
    // Live turn/completed settles the UI without blocking on a history RPC, so
    // confirm the provider is actually idle immediately before dispatching a
    // turn-starting or compaction mutation (which in Codex would steer or
    // abort an already-active successor turn whose turn/started notification
    // is still in transit).
    const confirmedGuardToken = this.#paginatedIdleGuardToken;
    const expectedHeadTurnId = thread.turns.at(-1)?.id;
    const expectedLastPositiveActivity = this.#lastPositiveActivity;
    const expectedTurnCompletedSequence =
      this.#lastObservedTurnCompletedSequence;
    const expectedObservedThreadStatus = this.#lastObservedThreadStatus;
    const admissionReadAbort = new AbortController();
    this.#pendingAdmissionAborts.add(admissionReadAbort);
    const readPromise = this.#client.requestWithReceipt(
      codexThreadReadMethod,
      { threadId: thread.id, includeTurns: false },
      {
        timeoutMilliseconds: REQUEST_TIMEOUT_MILLISECONDS,
        signal: admissionReadAbort.signal,
      },
    );
    readPromise.catch(() => {});
    let inspected: Awaited<typeof readPromise>;
    try {
      inspected = await new Promise((resolve, reject) => {
        if (admissionReadAbort.signal.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        const onAbort = () =>
          reject(new DOMException("Aborted", "AbortError"));
        admissionReadAbort.signal.addEventListener("abort", onAbort, {
          once: true,
        });
        readPromise.then(
          (value) => {
            admissionReadAbort.signal.removeEventListener("abort", onAbort);
            resolve(value);
          },
          (error) => {
            admissionReadAbort.signal.removeEventListener("abort", onAbort);
            reject(error);
          },
        );
      });
    } catch (error) {
      if (admissionReadAbort.signal.aborted) {
        this.#assertSynchronousMutationAdmission({ requireIdle });
        throw codexError(
          "unavailable",
          "Codex thread state changed while confirming idle before mutation.",
          "codex_history_reconciliation_required",
          true,
        );
      }
      const mapped = mapCodexReadError(error);
      if (mapped.category === "unavailable" && !mapped.retryable) {
        throw codexError(
          "unavailable",
          mapped.safeMessage,
          mapped.backendCode ?? "codex_thread_read_unavailable",
          true,
          error,
        );
      }
      throw mapped;
    } finally {
      this.#pendingAdmissionAborts.delete(admissionReadAbort);
    }
    const refreshedThread = this.#assertMutableProjection();
    if (inspected.generation !== this.#establishedGeneration) {
      throw codexError(
        "unavailable",
        "Codex must be reconciled before this mutation can start.",
        "codex_history_reconciliation_required",
        true,
      );
    }
    const inspectedThread = inspected.result.thread;
    this.#validateThread(inspectedThread);
    if (
      assertCodexHistoryMode(inspectedThread) !== refreshedThread.historyMode
    ) {
      throw codexError(
        "incompatible_protocol",
        "Codex changed history mode before the mutation started.",
        "codex_history_mode_changed",
      );
    }
    if (inspectedThread.status.type === "active") {
      throw codexError(
        "invalid_state",
        "A Codex turn is already active.",
        "codex_turn_already_active",
      );
    }
    const knownFailedThread =
      refreshedThread.status.type === "systemError" ||
      refreshedThread.turns.at(-1)?.status === "failed";
    if (
      inspectedThread.status.type === "notLoaded" ||
      (inspectedThread.status.type === "systemError" && !knownFailedThread)
    ) {
      throw codexError(
        "unavailable",
        "Codex thread metadata requires reconciliation before this mutation can start.",
        "codex_history_reconciliation_required",
        true,
      );
    }
    return {
      expectedGeneration: inspected.generation,
      confirmedGuardToken,
      expectedHeadTurnId,
      expectedLastPositiveActivity,
      expectedTurnCompletedSequence,
      expectedObservedThreadStatus,
      checkExpectedState: true,
    };
  }

  #assertMutationReceipt(generation: number): void {
    const lifecycle = this.#client.lifecycleSnapshot();
    if (
      lifecycle.state !== "ready" ||
      generation !== this.#establishedGeneration ||
      lifecycle.generation !== generation
    ) {
      throw mutationOutcomeUnknown("generation_changed");
    }
  }

  async #withMutation<Result>(
    operation: () => Promise<Result>,
  ): Promise<Result> {
    if (this.#mutationInFlight) {
      throw codexError(
        "invalid_state",
        "Another Codex mutation is already in progress.",
        "codex_mutation_in_progress",
        true,
      );
    }
    this.#mutationInFlight = true;
    try {
      return await operation();
    } finally {
      this.#mutationInFlight = false;
    }
  }

  #projectThreadHistory(thread: CodexThread): CodexWindowProjection {
    const normalized = normalizeCodexTurnStatuses(thread);
    return this.#projectNativeHistorySlice(
      normalized,
      normalized.turns.length,
      SNAPSHOT_TURN_LIMIT,
      this.#streamingNativeItemsForProjection(normalized),
    );
  }

  #projectNativeHistorySlice(
    thread: CodexThread,
    beforeNativeTurnIndex: number,
    visibleLimit: number,
    streamingNativeItems: CodexStreamingNativeItems = new Map(),
    liveWindow = true,
    itemTimestamps: CodexHistoryItemTimestamps = this.#itemTimestamps,
  ): CodexWindowProjection {
    let candidateLimit = visibleLimit;
    for (;;) {
      try {
        const selected = selectCodexNativeHistorySlice(
          thread,
          this.#correlationScope,
          beforeNativeTurnIndex,
          candidateLimit,
        );
        return {
          ...projectCodexThreadHistory(
            selected.thread,
            this.#correlationScope,
            streamingNativeItems,
            this.#generatedImageProjectionContext(liveWindow),
            itemTimestamps,
            this.#subagentCreationSettings,
          ),
          startNativeTurnIndex: selected.startNativeTurnIndex,
        };
      } catch (error) {
        const mapped = mapCodexHistoryProjectionError(error);
        if (
          !(mapped instanceof BackendError) ||
          mapped.backendCode !== "history_too_large" ||
          candidateLimit === 1
        ) {
          throw mapped;
        }
        candidateLimit = Math.max(1, Math.floor(candidateLimit / 2));
      }
    }
  }

  async #projectNativeHistorySliceDurably(
    thread: CodexThread,
    beforeNativeTurnIndex: number,
    visibleLimit: number,
    streamingNativeItems: CodexStreamingNativeItems = new Map(),
    historyPage?: CodexHistoryPageCapture,
    itemTimestamps: CodexHistoryItemTimestamps = this.#itemTimestamps,
  ): Promise<CodexWindowProjection> {
    const context = this.#generatedImageProjectionContext();
    const normalized = normalizeCodexTurnStatuses(thread);
    let candidateLimit = visibleLimit;
    let captureBudgetUsed = false;
    for (;;) {
      try {
        let selected = this.#projectNativeHistorySlice(
          normalized,
          beforeNativeTurnIndex,
          candidateLimit,
          streamingNativeItems,
          historyPage === undefined,
          itemTimestamps,
        );
        if (historyPage && !captureBudgetUsed && selected.pendingViewedImages.length > 0) {
          captureBudgetUsed = true;
          historyPage.beforeCapture?.();
          await this.#viewedImageCapture.capturePage(selected.pendingViewedImages, historyPage.signal);
          historyPage.signal?.throwIfAborted();
          selected = this.#projectNativeHistorySlice(normalized, beforeNativeTurnIndex,
            candidateLimit, streamingNativeItems, false, itemTimestamps);
        }
        const projection = await materializeCodexGeneratedImagePublications(
          selected,
          context,
        );
        this.#usageCapture?.registerTurns(Object.values(projection.snapshot.turnsById), thread.turns.map(turn => turn.id));
        const projectionBytes = verifiedCodexProjectionBytes(projection);
        if (projectionBytes > MAXIMUM_BACKEND_SNAPSHOT_OR_PAGE_BYTES) {
          throw codexError(
            "unavailable",
            "This Codex thread is too large to display safely.",
            "history_too_large",
          );
        }
        return {
          ...projection,
          startNativeTurnIndex: selected.startNativeTurnIndex,
        };
      } catch (error) {
        const mapped = mapCodexHistoryProjectionError(error);
        if (
          !(mapped instanceof BackendError) ||
          mapped.backendCode !== "history_too_large" ||
          candidateLimit === 1
        ) {
          throw mapped;
        }
        candidateLimit = Math.max(1, Math.floor(candidateLimit / 2));
      }
    }
  }

  async #projectThreadHistoryDurably(
    thread: CodexThread,
    itemTimestamps: CodexHistoryItemTimestamps = this.#establishing ? new Map() : this.#itemTimestamps,
  ): Promise<CodexWindowProjection> {
    const normalized = normalizeCodexTurnStatuses(thread);
    return await this.#projectNativeHistorySliceDurably(
      normalized,
      normalized.turns.length,
      SNAPSHOT_TURN_LIMIT,
      this.#streamingNativeItemsForProjection(normalized),
      undefined,
      itemTimestamps,
    );
  }

  async #projectThreadHistoryWithStreamingItemsDurably(
    thread: CodexThread,
    streamingNativeItems: CodexStreamingNativeItems,
  ): Promise<CodexWindowProjection> {
    const normalized = normalizeCodexTurnStatuses(thread);
    return await this.#projectNativeHistorySliceDurably(
      normalized,
      normalized.turns.length,
      SNAPSHOT_TURN_LIMIT,
      streamingNativeItems,
    );
  }

  #streamingNativeItemsForProjection(
    thread: CodexThread,
  ): CodexStreamingNativeItems {
    if (!this.#establishing) return this.#streamingNativeItems;
    return inferStreamingNativeItems(thread);
  }

  #withStreamingNativeItem(
    turnId: string,
    itemId: string,
  ): Map<string, Set<string>> {
    const next = copyStreamingNativeItems(this.#streamingNativeItems);
    const items = next.get(turnId) ?? new Set<string>();
    items.add(itemId);
    next.set(turnId, items);
    return next;
  }

  #withoutStreamingNativeItem(
    turnId: string,
    itemId: string,
  ): Map<string, Set<string>> {
    const next = copyStreamingNativeItems(this.#streamingNativeItems);
    const items = next.get(turnId);
    if (!items) return next;
    items.delete(itemId);
    if (items.size === 0) next.delete(turnId);
    return next;
  }

  #withoutStreamingNativeTurn(turnId: string): Map<string, Set<string>> {
    const next = copyStreamingNativeItems(this.#streamingNativeItems);
    next.delete(turnId);
    return next;
  }

  #projectThreadHistoryWithStreamingItems(
    thread: CodexThread,
    streamingNativeItems: CodexStreamingNativeItems,
    itemTimestamps: CodexHistoryItemTimestamps = this.#itemTimestamps,
  ): CodexWindowProjection {
    const normalized = normalizeCodexTurnStatuses(thread);
    return this.#projectNativeHistorySlice(
      normalized,
      normalized.turns.length,
      SNAPSHOT_TURN_LIMIT,
      streamingNativeItems,
      true,
      itemTimestamps,
    );
  }

  #installCapturedViewedImages(): void {
    if (!this.#viewedImageCompletionPending) return;
    const lifecycle = this.#client.lifecycleSnapshot();
    const previous = this.#snapshotWindow;
    if (this.#closing || this.#closed || this.#establishing || this.#projectionInvalidated ||
        this.#pendingNotificationWork > 0 || this.#inflightNotificationProjection > 0 || !previous || !this.#nativeThread || lifecycle.state !== "ready" ||
        lifecycle.generation !== this.#establishedGeneration) return;
    this.#viewedImageCompletionPending = false;
    // Mutate only the reviewed image children. Native deltas and live overlay remain authoritative.
    const itemsById = { ...previous.itemsById };
    const turnsById = { ...previous.turnsById };
    const additions: BackendItem[] = [];
    const coordinates = new Map(this.#projectedItemByNativeCoordinate);
    const changedTurns = new Set<string>();
    const additionsByTurn = new Map<string, number>();
    for (const [key, coordinate] of coordinates) {
      if (coordinate.itemType !== "imageView" || coordinate.orderedBackendItemIds.length !== 1 ||
          this.#streamingNativeItems.get(coordinate.nativeTurnId)?.has(coordinate.nativeItemId)) continue;
      const turn = this.#nativeTurnById.get(coordinate.nativeTurnId);
      const nativeItem = turn?.items[coordinate.nativeOrdinal];
      if (!turn || nativeItem?.type !== "imageView") continue;
      const slice = projectCodexItemSlice(this.#nativeThread.id, turn, nativeItem,
        coordinate.backendTurnId, coordinate.nativeOrdinal, coordinate.sourceOrder,
        false, this.#correlationScope, undefined, undefined, this.#generatedImageProjectionContext(), [],
        this.#itemTimestamps.get(key));
      const image = slice[1];
      if (!image || image.semanticKind !== "image" || itemsById[image.backendItemId]) continue;
      const existingTurn = turnsById[image.backendTurnId]!;
      // Only a child still holding its planned capacity enters the live window;
      // streaming growth may have reclaimed it since planning.
      const turnAdditions = additionsByTurn.get(image.backendTurnId) ?? 0;
      if (existingTurn.orderedBackendItemIds.length >= CODEX_C1_MAX_ITEMS_PER_TURN ||
          (this.#reservedViewedImagesByTurn.get(image.backendTurnId) ?? 0) <= turnAdditions ||
          this.#reservedViewedImageBytes < (additions.length + 1) * VIEWED_IMAGE_CHILD_RESERVATION_BYTES) continue;
      additionsByTurn.set(image.backendTurnId, turnAdditions + 1);
      itemsById[image.backendItemId] = image;
      additions.push(image);
      turnsById[image.backendTurnId] = { ...existingTurn,
        orderedBackendItemIds: [...existingTurn.orderedBackendItemIds, image.backendItemId]
          .sort((left, right) => itemsById[left]!.sourceOrder - itemsById[right]!.sourceOrder) };
      changedTurns.add(image.backendTurnId);
      coordinates.set(key, { ...coordinate, orderedBackendItemIds: slice.map(item => item.backendItemId) });
    }
    if (additions.length === 0) return;
    const candidate = { ...previous, itemsById, turnsById };
    const bytes = serializedUtf8Bytes(candidate);
    if (bytes > MAXIMUM_BACKEND_SNAPSHOT_OR_PAGE_BYTES) return;
    const parsed = backendConversationSnapshotSchema.safeParse(candidate);
    if (!parsed.success) return;
    this.#snapshotWindow = parsed.data;
    this.#projectionSerializedBytes = bytes;
    this.#projectedItemCount += additions.length;
    this.#reservedViewedImageBytes = Math.max(0, this.#reservedViewedImageBytes - additions.length * VIEWED_IMAGE_CHILD_RESERVATION_BYTES);
    for (const { backendTurnId } of additions) {
      const reserved = (this.#reservedViewedImagesByTurn.get(backendTurnId) ?? 0) - 1;
      if (reserved > 0) this.#reservedViewedImagesByTurn.set(backendTurnId, reserved);
      else this.#reservedViewedImagesByTurn.delete(backendTurnId);
    }
    this.#projectedItemByNativeCoordinate = coordinates;
    for (const item of additions) this.#emit({ type: "item_completed", item });
    for (const backendTurnId of changedTurns) this.#emit({ type: "turn_updated", turn: turnsById[backendTurnId]! });
  }

  #generatedImageProjectionContext(liveWindow = false) {
    // Subscribers must receive a viewed-image child as an item before any turn
    // names it, so live reprojection never absorbs one they have not seen.
    const delivered = liveWindow && !this.#establishing ? this.#snapshotWindow : undefined;
    return {
      scope: {
        tenantId: this.binding.tenantId,
        principalId: this.binding.ownerPrincipalId,
      },
      applicationThreadId: this.binding.applicationThreadId,
      outputArtifacts: this.#outputArtifacts,
      verifiedPublicationKeys: this.#verifiedGeneratedImagePublicationKeys,
      ...(delivered ? {
        admitsRetainedViewedImage: (backendItemId: string) =>
          delivered.itemsById[backendItemId] !== undefined,
      } : {}),
    } as const;
  }

  #hasNewerActivity(generation: number, sequence: number): boolean {
    return this.#lastPositiveActivity?.generation === generation && this.#lastPositiveActivity.sequence > sequence;
  }

  async #installTerminalizedStreamingProjection(thread: CodexThread, generation: number, sequence: number) {
    const previousSnapshot = this.#snapshotWindow;
    const previousNativeThread = this.#nativeThread;
    const expectedInstallEpoch = this.#projectionInstallEpoch;
    const projection =
      await this.#projectThreadHistoryWithStreamingItemsDurably(
        thread,
        new Map(),
      );
    if (thread.status.type === "idle" && this.#hasNewerActivity(generation, sequence)) return undefined;
    if (
      this.#closing ||
      this.#closed ||
      this.#projectionInstallEpoch !== expectedInstallEpoch ||
      this.#nativeThread !== previousNativeThread
    ) {
      throw new Error("codex_projection_changed_during_artifact_publication");
    }
    const completedItems = Object.values(projection.snapshot.itemsById).filter(
      (item) =>
        previousSnapshot?.itemsById[item.backendItemId]?.status ===
          "streaming" && item.status !== "streaming",
    );
    const changedTurns = Object.values(projection.snapshot.turnsById).filter(
      (turn) => {
        const previous = previousSnapshot?.turnsById[turn.backendTurnId];
        return previous && JSON.stringify(previous) !== JSON.stringify(turn);
      },
    );
    this.#installProjection(
      projection,
      thread,
      this.#establishedGeneration,
      thread,
      new Map(),
    );
    this.#streamingNativeItems = new Map();
    for (const item of completedItems) {
      this.#emit({ type: "item_completed", item });
    }
    for (const turn of changedTurns) {
      this.#emit({ type: "turn_updated", turn });
    }
    return projection;
  }

  #installExhaustedErrorProjection(
    error: unknown,
  ): Pick<CodexStableResumeProjection, "snapshot" | "history"> | undefined {
    const generation = this.#terminalErrorRecoveryGeneration;
    const lifecycle = this.#client.lifecycleSnapshot();
    if (
      !(error instanceof BackendError) ||
      error.backendCode !== "codex_projection_not_quiet" ||
      generation === undefined ||
      lifecycle.state !== "ready" ||
      lifecycle.generation !== generation ||
      !this.#nativeThread
    ) {
      return undefined;
    }
    const settledThread = this.#nativeThread;
    const fallbackSource =
      this.#terminalErrorFallbackThread ?? this.#nativeThread;
    const streamingNativeItems = copyStreamingNativeItems(
      this.#streamingNativeItems,
    );
    const failedThread: CodexThread = {
      ...fallbackSource,
      status: { type: "systemError" },
      turns: fallbackSource.turns.map((turn) =>
        turn.status === "inProgress"
          ? {
              ...turn,
              status: "failed" as const,
              completedAt: turn.completedAt ?? this.#now() / 1_000,
              items: turn.items.map(failInProgressNativeItem),
            }
          : turn,
      ),
    };
    const projected = this.#projectThreadHistoryWithStreamingItems(
      failedThread,
      new Map(),
    );
    const failureItems = { ...projected.snapshot.itemsById };
    for (const [nativeTurnId, nativeItemIds] of streamingNativeItems) {
      for (const nativeItemId of nativeItemIds) {
        const projectedCoordinate =
          projected.projectedItemByNativeCoordinate.get(
            codexNativeItemCoordinate(nativeTurnId, nativeItemId),
          );
        if (
          !projectedCoordinate ||
          !["agentMessage", "plan", "reasoning"].includes(
            projectedCoordinate.itemType,
          )
        ) {
          continue;
        }
        for (const backendItemId of projectedCoordinate.orderedBackendItemIds) {
          const item = failureItems[backendItemId];
          if (!item) continue;
          failureItems[backendItemId] = backendItemSchema.parse({
            ...item,
            status: "interrupted",
            ...(item.semanticKind === "plan"
              ? {
                  entries: item.entries.map((entry) => ({
                    ...entry,
                    status:
                      entry.status === "in_progress"
                        ? ("cancelled" as const)
                        : entry.status,
                  })),
                }
              : {}),
          });
        }
      }
    }
    const failureSnapshot = backendConversationSnapshotSchema.parse({
      ...projected.snapshot,
      itemsById: failureItems,
    });
    const projection: CodexWindowProjection = {
      ...projected,
      snapshot: failureSnapshot,
      serializedSnapshotBytes: serializedUtf8Bytes(failureSnapshot),
    };
    const installed = this.#installProjection(
      projection,
      settledThread,
      generation,
      failedThread,
      new Map(),
    );
    this.#terminalErrorRecoveryGeneration = undefined;
    this.#terminalErrorFallbackThread = undefined;
    this.#failureFencedGeneration = generation;
    return installed;
  }

  #installAndEmitTurnStart(thread: CodexThread, nativeTurnId: string): string {
    const projection = this.#projectThreadHistory(thread);
    const backendTurnId = projection.backendTurnIdByNativeId.get(nativeTurnId);
    const turn = backendTurnId
      ? projection.snapshot.turnsById[backendTurnId]
      : undefined;
    if (!backendTurnId || !turn) {
      throw codexError(
        "incompatible_protocol",
        "Codex started a turn that could not be projected.",
        "codex_started_turn_unprojectable",
        false,
        undefined,
        true,
      );
    }
    this.#installProjection(projection, thread, this.#establishedGeneration);
    this.#emit({ type: "turn_started", turn });
    for (const itemId of turn.orderedBackendItemIds) {
      const item = projection.snapshot.itemsById[itemId];
      if (!item) continue;
      this.#emit({
        type: item.status === "streaming" ? "item_started" : "item_completed",
        item,
      });
    }
    this.#emit({
      type: "run_state_changed",
      state: "running",
      activeBackendTurnId: backendTurnId,
    });
    return backendTurnId;
  }

  #flushLiveProjection(
    items: readonly CodexLiveProjectionFlushItem[],
  ): ReadonlySet<string> | false {
    try {
      const lifecycle = this.#client.lifecycleSnapshot();
      const snapshot = this.#snapshotWindow;
      if (
        this.#projectionInvalidated ||
        lifecycle.state !== "ready" ||
        lifecycle.generation !== this.#establishedGeneration ||
        !snapshot ||
        !this.#nativeThread
      ) {
        return false;
      }
      const replacements: Array<{
        readonly oldItem: BackendConversationSnapshot["itemsById"][string];
        readonly newItem: BackendConversationSnapshot["itemsById"][string];
      }> = [];
      const additions: BackendConversationSnapshot["itemsById"][string][] = [];
      const turnReplacements: Array<{
        readonly oldTurn: BackendConversationSnapshot["turnsById"][string];
        readonly newTurn: BackendConversationSnapshot["turnsById"][string];
      }> = [];
      const coordinateReplacements: Array<{
        readonly key: string;
        readonly coordinate: CodexProjectedItemCoordinate;
      }> = [];
      const publishedCoordinates = new Set<string>();
      let byteDelta = 0;
      const releasedReservationTurns = new Set<string>();
      for (const live of items) {
        const liveKey = codexNativeItemCoordinate(
          live.nativeTurnId,
          live.nativeItemId,
        );
        const coordinate = this.#projectedItemByNativeCoordinate.get(liveKey);
        const nativeTurn = this.#nativeTurnById.get(live.nativeTurnId);
        if (
          !coordinate ||
          coordinate.nativeOrdinal !== live.coordinate.nativeOrdinal ||
          coordinate.itemType !== live.item.type ||
          !nativeTurn ||
          !this.#streamingNativeItems
            .get(live.nativeTurnId)
            ?.has(live.nativeItemId)
        ) {
          return false;
        }
        const projected = projectCodexItemSlice(
          this.#nativeThread.id,
          nativeTurn,
          live.item,
          coordinate.backendTurnId,
          coordinate.nativeOrdinal,
          coordinate.sourceOrder,
          true,
          this.#correlationScope,
          undefined,
          undefined,
          this.#generatedImageProjectionContext(),
          [],
          this.#itemTimestamps.get(liveKey),
          live.item.type === "subAgentActivity"
            ? this.#subagentCreationSettings.get(live.item.agentThreadId) : undefined,
        ).map((item) => backendItemSchema.parse(item));
        const oldSliceIds = coordinate.orderedBackendItemIds;
        const sameShape =
          projected.length === oldSliceIds.length &&
          projected.every(
            (item, index) => item.backendItemId === oldSliceIds[index],
          );
        const isTailExtension =
          !sameShape &&
          coordinate.itemType === "fileChange" &&
          projected.length > oldSliceIds.length &&
          oldSliceIds.every(
            (backendItemId, index) =>
              projected[index]?.backendItemId === backendItemId,
          ) &&
          nativeTurn.items.at(-1)?.id === live.nativeItemId;
        if (!sameShape && !isTailExtension) {
          return false;
        }
        let changed = false;
        for (const newItem of projected.slice(0, oldSliceIds.length)) {
          const oldItem = snapshot.itemsById[newItem.backendItemId];
          if (
            !oldItem ||
            !sameLiveSliceIdentity(oldItem, newItem, coordinate.itemType)
          ) {
            return false;
          }
          if (JSON.stringify(oldItem) === JSON.stringify(newItem)) continue;
          byteDelta +=
            serializedUtf8Bytes(newItem) - serializedUtf8Bytes(oldItem);
          replacements.push({ oldItem, newItem });
          changed = true;
        }
        if (isTailExtension) {
          const oldTurn = snapshot.turnsById[coordinate.backendTurnId];
          if (
            !oldTurn ||
            oldTurn.status !== "in_progress" ||
            !endsWithExactIds(oldTurn.orderedBackendItemIds, oldSliceIds)
          ) {
            return false;
          }
          const appendedItems = projected.slice(oldSliceIds.length);
          if (
            appendedItems.some(({ status }) => status !== "streaming") ||
            turnReplacements.some(
              ({ oldTurn: pendingTurn }) =>
                pendingTurn.backendTurnId === oldTurn.backendTurnId,
            ) ||
            appendedItems.some(
              (item) =>
                snapshot.itemsById[item.backendItemId] !== undefined ||
                additions.some(
                  ({ backendItemId }) => backendItemId === item.backendItemId,
                ),
            )
          ) {
            return false;
          }
          const nextOrderedIds = [
            ...oldTurn.orderedBackendItemIds,
            ...appendedItems.map(({ backendItemId }) => backendItemId),
          ];
          if (nextOrderedIds.length > CODEX_C1_MAX_ITEMS_PER_TURN) {
            return false;
          }
          // Transcript growth takes precedence over preview reservations.
          if (nextOrderedIds.length +
              (this.#reservedViewedImagesByTurn.get(coordinate.backendTurnId) ?? 0) >
              CODEX_C1_MAX_ITEMS_PER_TURN) {
            releasedReservationTurns.add(coordinate.backendTurnId);
          }
          const newTurn = backendTurnSchema.parse({
            ...oldTurn,
            orderedBackendItemIds: nextOrderedIds,
          });
          byteDelta +=
            serializedUtf8Bytes(newTurn) - serializedUtf8Bytes(oldTurn);
          for (const newItem of appendedItems) {
            byteDelta += serializedRecordAdditionBytes(
              newItem.backendItemId,
              newItem,
              this.#projectedItemCount + additions.length > 0,
            );
            additions.push(newItem);
          }
          turnReplacements.push({ oldTurn, newTurn });
          coordinateReplacements.push({
            key: liveKey,
            coordinate: {
              ...coordinate,
              orderedBackendItemIds: projected.map(
                ({ backendItemId }) => backendItemId,
              ),
            },
          });
          changed = true;
        }
        if (changed) {
          publishedCoordinates.add(liveKey);
        }
      }
      if (
        this.#projectionSerializedBytes + byteDelta >
        MAXIMUM_BACKEND_SNAPSHOT_OR_PAGE_BYTES
      ) {
        return false;
      }
      // A late child that no longer fits stays a notice; completion rechecks capacity.
      if (this.#projectionSerializedBytes + byteDelta + this.#reservedViewedImageBytes >
          MAXIMUM_BACKEND_SNAPSHOT_OR_PAGE_BYTES) {
        this.#reservedViewedImageBytes = 0;
        this.#reservedViewedImagesByTurn.clear();
      }
      for (const backendTurnId of releasedReservationTurns) {
        const released = this.#reservedViewedImagesByTurn.get(backendTurnId) ?? 0;
        this.#reservedViewedImagesByTurn.delete(backendTurnId);
        this.#reservedViewedImageBytes = Math.max(0,
          this.#reservedViewedImageBytes - released * VIEWED_IMAGE_CHILD_RESERVATION_BYTES);
      }
      for (const { newItem } of replacements) {
        snapshot.itemsById[newItem.backendItemId] = newItem;
      }
      for (const newItem of additions) {
        snapshot.itemsById[newItem.backendItemId] = newItem;
      }
      for (const { newTurn } of turnReplacements) {
        snapshot.turnsById[newTurn.backendTurnId] = newTurn;
      }
      for (const { key, coordinate } of coordinateReplacements) {
        this.#projectedItemByNativeCoordinate.set(key, coordinate);
      }
      this.#projectedItemCount += additions.length;
      this.#projectionSerializedBytes += byteDelta;
      for (const { newItem } of replacements) {
        this.#emit({ type: "item_updated", item: newItem });
      }
      for (const newItem of additions) {
        this.#emit({ type: "item_started", item: newItem });
      }
      for (const { newTurn } of turnReplacements) {
        this.#emit({ type: "turn_updated", turn: newTurn });
      }
      return publishedCoordinates;
    } catch (error) {
      this.#reportError(error);
      return false;
    }
  }

  #clearPaginatedHistoryAuthority(): void {
    this.#paginatedHistoryAdapter = undefined;
    this.#paginatedHistoryPreviousCursor = undefined;
    this.#paginatedIdleGuardToken = undefined;
    this.#intakeInvalidated = undefined;
    this.#pendingUnobservedCompletions.clear();
    this.#lastObservedThreadStatus = undefined;
    this.#abortPendingAdmissions();
    if (this.#pendingCompaction) {
      const lifecycle = this.#client.lifecycleSnapshot();
      if (
        this.#pendingCompaction.settled ||
        lifecycle.state === "closed" ||
        (lifecycle.state === "ready" &&
          this.#client.dispatchContinuity() !==
            this.#pendingCompaction.dispatchContinuity)
      ) {
        this.#pendingCompaction = undefined;
      } else if (lifecycle.state === "ready") {
        this.#pendingCompaction.generation = lifecycle.generation;
      }
    }
  }

  #invalidateProjection(
    reason: Extract<
      BackendConversationEvent,
      { readonly type: "resnapshot_required" }
    >["reason"],
  ): void {
    this.#subagentSpawningTurn = undefined;
    if (this.#projectionInvalidated) return;
    this.#projectionInvalidated = true;
    this.#projectionInstallEpoch += 1;
    this.#clearPaginatedHistoryAuthority();
    this.#liveProjectionOverlay.dispose();
    if (
      !this.#closing &&
      !this.#closed &&
      !this.#establishing &&
      this.#establishedGeneration !== 0
    ) {
      this.#emit({ type: "resnapshot_required", reason });
    }
  }

  #assertEstablishmentMayContinue(signal: AbortSignal): void {
    if (signal.aborted) throw projectionCancelled(signal.reason);
    if (this.#closing || this.#closed) {
      throw conversationClosed();
    }
  }

  readonly #consumeNotification: CodexNotificationListener = (notification) => {
    const targetThreadId = isCodexRpcUndecodableNotification(notification)
      ? notification.nativeThreadId
      : notificationThreadId(notification.params);
    if (targetThreadId !== this.binding.backendConversationId) return;
    this.#observeControlNotification(notification);
    this.#rememberSubagentCreationSettings(notification);
    if (this.#consumeConversationAdvisory(notification)) return;
    if (this.#policyHistory) {
      const lifecycle = this.#client.lifecycleSnapshot();
      if (this.#closing || this.#closed || lifecycle.state !== "ready" ||
          notification.generation !== lifecycle.generation ||
          !["thread/status/changed", "turn/started", "turn/completed"].includes(notification.method)) return;
      // Detached history cannot project live work. Refresh its frozen reader
      // when native activity changes, and fence a read still being captured.
      this.#policyHistory.recoveryRequested = true;
      this.#recordMutation(notification.generation, notification.sequence);
      this.#invalidateProjection("contradictory_state");
      return;
    }
    if (this.#deferPaginatedEstablishmentNotification(notification)) return;
    if (
      this.#pendingNotificationWork === 0 &&
      !mayCompleteGeneratedImage(notification) &&
      !(
        notification.method === "turn/completed" &&
        this.#nativeThread?.historyMode === "paginated"
      )
    ) {
      void this.#consumeNotificationNow(notification).catch((error) => {
        this.#reportError(error);
        this.#projectionWorkQueue.enqueue(() => {
          this.#invalidateProjection("contradictory_state");
        });
      });
      return;
    }
    if (this.#pendingNotificationWork >= 1_000) {
      this.#usageCapture?.gap("capture_gap");
      this.#projectionWorkQueue.enqueue(() => {
        this.#invalidateProjection("buffer_overflow");
      });
      return;
    }
    this.#pendingNotificationWork += 1;
    const operation = this.#notificationWork.then(async () => {
      await this.#consumeNotificationNow(notification);
    });
    this.#notificationWork = operation
      .catch((error) => {
        this.#reportError(error);
        this.#projectionWorkQueue.enqueue(() => {
          this.#invalidateProjection("contradictory_state");
        });
      })
      .finally(() => {
        this.#pendingNotificationWork -= 1;
        this.#projectionWorkQueue.enqueue(() => this.#installCapturedViewedImages());
      });
  };

  #consumeConversationAdvisory(notification: CodexRpcNotification): boolean {
    if (isCodexRpcUndecodableNotification(notification) ||
        !isCodexConversationAdvisoryNotification(notification.method)) return false;
    const lifecycle = this.#client.lifecycleSnapshot();
    if (this.#closing || this.#closed || lifecycle.state !== "ready" ||
        lifecycle.generation !== notification.generation ||
        notificationThreadId(notification.params) !== this.binding.backendConversationId) return true;
    try {
      // These exact official notifications carry moderation/verification,
      // buffering UI, prediction, native read receipts or native section membership,
      // not transcript or completion facts.
      // Validate admission and bounded identities before discarding them here,
      // outside the asynchronous transcript queue and mutation bookkeeping.
      let threadId: string;
      let turnId: string | undefined;
      if (notification.method === "thread/readState/changed") {
        const params = assertCodexAttestedServerNotificationParams(notification.method, notification.params);
        threadId = params.threadId;
        refineCodexThreadReadState(params.readState);
      } else if (notification.method === "thread/section/changed") {
        const params = assertCodexAttestedServerNotificationParams(notification.method, notification.params);
        threadId = params.threadId;
        if (params.sectionId !== null &&
            (params.sectionId.length === 0 || params.sectionId.length > 512)) {
          throw new Error("codex_advisory_identity_invalid");
        }
      } else if (notification.method === "thread/prediction/updated") {
        const params = assertCodexAttestedServerNotificationParams(notification.method, notification.params);
        threadId = params.threadId;
        turnId = params.sourceTurnId;
      } else {
        const params = assertCodexAttestedServerNotificationParams(notification.method, notification.params);
        threadId = params.threadId;
        turnId = params.turnId;
      }
      if (threadId.length === 0 || threadId.length > 512 ||
          (turnId !== undefined && (turnId.length === 0 || turnId.length > 512))) {
        throw new Error("codex_advisory_identity_invalid");
      }
    } catch (error) {
      this.#recordMutation(notification.generation, notification.sequence);
      this.#reportError(error);
      this.#invalidateProjection("contradictory_state");
    }
    return true;
  }

  #rememberSubagentCreationSettings(notification: Parameters<CodexNotificationListener>[0]): void {
    if (this.#closing || this.#closed || this.#policyHistory || this.#establishing ||
        this.#projectionInvalidated || this.#replayingPaginatedEstablishmentNotification ||
        isCodexRpcUndecodableNotification(notification) ||
        (notification.method !== "item/started" && notification.method !== "item/completed")) return;
    // Routing guards inspect only scalar metadata. Only the owning handle's new
    // subagent-start item reaches the full attested codec and can mutate evidence.
    const params = notification.params;
    if (!isRecord(params) || params.threadId !== this.binding.backendConversationId ||
        !isRecord(params.item) || params.item.type !== "subAgentActivity" ||
        params.item.kind !== "started" || typeof params.item.agentThreadId !== "string" ||
        this.#subagentCreationSettings.has(params.item.agentThreadId)) return;
    const lifecycle = this.#client.lifecycleSnapshot();
    if (lifecycle.state !== "ready" || lifecycle.generation !== notification.generation ||
        notification.generation !== this.#establishedGeneration) return;
    try {
      const parsed = codexC2NotificationSchemas[notification.method].parse(notification.params);
      const item = parsed.item;
      if (parsed.threadId !== this.binding.backendConversationId || item.type !== "subAgentActivity" ||
          item.kind !== "started" || this.#subagentCreationSettings.has(item.agentThreadId)) return;
      // Capture at inbound delivery; queued settings changes make evidence uncertain.
      const confirmed = this.#subagentSpawningTurn;
      const turn = this.#nativeTurnById.get(parsed.turnId);
      const settings = this.#pendingNotificationWork === 0 && this.#inflightNotificationProjection === 0 &&
        turn?.status === "inProgress" && !turn.items.some(existing =>
          existing.type === "subAgentActivity" && existing.kind === "started" &&
          existing.agentThreadId === item.agentThreadId) &&
        confirmed?.generation === notification.generation && confirmed.turnId === parsed.turnId
        ? confirmed.settings : null;
      this.#subagentCreationSettings.set(item.agentThreadId, settings);
      // Bound resident presentation evidence; evicted evidence becomes unknown.
      if (this.#subagentCreationSettings.size > 1_000) {
        this.#subagentCreationSettings.delete(this.#subagentCreationSettings.keys().next().value!);
      }
    } catch {
      // The ordinary notification path owns invalid-protocol reporting.
    }
  }

  readonly #consumeNotificationNow = async (
    notification: Parameters<CodexNotificationListener>[0],
  ): Promise<void> => {
    this.#inflightNotificationProjection += 1;
    try {
      await this.#applyNotificationNow(notification);
    } finally {
      this.#pendingUnobservedCompletions.delete(
        `${notification.generation}:${notification.sequence}`,
      );
      this.#inflightNotificationProjection -= 1;
      // Generated-image publication can await with a planned snapshot. Insert
      // viewed children only after that install, never into its older baseline.
      this.#projectionWorkQueue.enqueue(() => this.#installCapturedViewedImages());
    }
  };

  readonly #applyNotificationNow = async (
    notification: Parameters<CodexNotificationListener>[0],
  ): Promise<void> => {
    if (this.#closing || this.#closed || this.#policyHistory) return;
    if (isCodexRpcUndecodableNotification(notification)) {
      // MCP progress is advisory only, including malformed native progress.
      // It cannot invalidate an otherwise authoritative transcript receipt.
      if (notification.method === "mcpServer/startupStatus/updated") return;
      if (notification.nativeThreadId !== this.binding.backendConversationId) {
        return;
      }
      const lifecycle = this.#client.lifecycleSnapshot();
      if (lifecycle.state === "ready" && lifecycle.generation === notification.generation &&
        ["thread/tokenUsage/updated", "turn/started", "turn/completed"].includes(notification.method)) {
        this.#usageCapture?.gap("invalid_evidence");
      }
      this.#recordMutation(notification.generation, notification.sequence);
      this.#reportError(new Error(notification.code));
      this.#invalidateProjection("contradictory_state");
      return;
    }
    const currentLifecycle = this.#client.lifecycleSnapshot();
    if (currentLifecycle.state !== "ready" || currentLifecycle.generation !== notification.generation) return;
    const threadId = notificationThreadId(notification.params);
    if (threadId !== this.binding.backendConversationId) return;
    if (notification.method === "turn/started") {
      try { this.#usageCapture?.started({ turnId: codexC2NotificationSchemas["turn/started"].parse(notification.params).turn.id,
        generation: notification.generation, sequence: notification.sequence }); }
      catch { this.#usageCapture?.gap("invalid_evidence"); }
    }
    if (notification.method === "turn/completed") {
      try { this.#usageCapture?.completed({ turnId: codexC2NotificationSchemas["turn/completed"].parse(notification.params).turn.id,
        generation: notification.generation, sequence: notification.sequence }); }
      catch { this.#usageCapture?.gap("invalid_evidence"); }
    }
    if (notification.method === "thread/tokenUsage/updated") {
      try {
        const parsed = codexC2NotificationSchemas[
          "thread/tokenUsage/updated"
        ].parse(notification.params);
        // #model holds only provider-confirmed tuples (turn/start receipt,
        // resume reply, settings notification) for the established generation.
        const pending = this.#pendingUsageTuple;
        const model = notification.generation === this.#establishedGeneration &&
          this.#model !== this.#unconfirmedUsageModel &&
          (!pending || (pending.model === this.#model?.id && pending.reasoningEffort === (this.#model?.reasoningEffort ?? null)))
          ? this.#model : undefined;
        this.#usageCapture?.observe({ generation: notification.generation, sequence: notification.sequence,
          turnId: parsed.turnId, usage: parsed.tokenUsage,
          attribution: model ? { model: { provider: model.provider ?? null, model: model.id }, reasoningEffort: model.reasoningEffort ?? null }
            : { model: null, reasoningEffort: null } });
        this.#usage = projectCodexUsage(parsed.tokenUsage);
        this.#usageGeneration = notification.generation;
      } catch (error) {
        this.#usageCapture?.gap("invalid_evidence");
        this.#recordMutation(notification.generation, notification.sequence);
        this.#reportError(error);
        if (!this.#establishing) {
          this.#emit({
            type: "resnapshot_required",
            reason: "contradictory_state",
          });
        }
        return;
      }
      if (!this.#establishing) {
        this.#emit({ type: "usage_changed", usage: this.#usage });
      }
      return;
    }
    if (notification.method === "model/rerouted") { this.#invalidateProjection("sequence_gap"); return; }
    if (notification.method === "thread/settings/updated") {
      try {
        const observation = this.#rememberSettingsObservation(
          notification.generation,
          notification.sequence,
          notification.params,
        );
        if (this.#establishing) return;
        if (notification.generation !== this.#establishedGeneration) {
          this.#emit({ type: "resnapshot_required", reason: "sequence_gap" });
          return;
        }
        this.#applySettingsObservation(observation);
        this.#scheduleDesiredInitialization(observation);
        this.#speedSession.scheduleDefaults();
      } catch (error) {
        this.#subagentSpawningTurn = undefined;
        this.#recordMutation(notification.generation, notification.sequence);
        this.#reportError(error);
        if (!this.#establishing) {
          this.#emit({
            type: "resnapshot_required",
            reason: "contradictory_state",
          });
        }
      }
      return;
    }
    if (
      notification.method === "thread/goal/updated" ||
      notification.method === "thread/goal/cleared"
    ) {
      try {
        if (notification.method === "thread/goal/updated") {
          refineCodexThreadGoalUpdatedNotification(
            assertCodexAttestedServerNotificationParams(
              "thread/goal/updated",
              notification.params,
            ),
          );
        } else {
          refineCodexThreadGoalClearedNotification(
            assertCodexAttestedServerNotificationParams(
              "thread/goal/cleared",
              notification.params,
            ),
          );
        }
        this.#recordGoalNotification(
          notification.generation,
          notification.sequence,
        );
        if (!this.#establishing) {
          if (notification.generation !== this.#establishedGeneration) {
            this.#emit({
              type: "resnapshot_required",
              reason: "sequence_gap",
            });
          } else {
            this.#invalidateGoalProjection();
          }
        }
      } catch (error) {
        this.#recordMutation(notification.generation, notification.sequence);
        this.#reportError(error);
        if (!this.#establishing) {
          this.#emit({
            type: "resnapshot_required",
            reason: "contradictory_state",
          });
        }
      }
      return;
    }
    if (notification.method === "mcpServer/startupStatus/updated") {
      try {
        const parsed = assertCodexAttestedServerNotificationParams(
          "mcpServer/startupStatus/updated", notification.params,
        );
        const scope = parsed.environmentId ?? null;
        if (scope !== null && (scope.length === 0 || scope.length > 512)) return;
        const serverKey = JSON.stringify([scope, parsed.name]);
        // Names are configuration-owned, but still untrusted presentation.
        // Raw provider errors may contain filesystem paths or credentials.
        if (parsed.status !== "failed") {
          this.#pendingMcpStartupNotices.delete(serverKey);
          return;
        }
        const serverDescription = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(parsed.name)
          ? `MCP server "${parsed.name}"`
          : "A configured MCP server";
        const event: Extract<BackendConversationEvent, { readonly type: "notice" }> = {
          type: "notice",
          notice: {
            id: `codex-mcp-startup:${notification.generation}:${notification.sequence}`,
            tone: "warning",
            message: boundedDisplayTextSchema.parse({
              text: `${serverDescription} failed to start. Its tools are unavailable. Check the MCP configuration on the execution host.`,
            }),
            createdAt: new Date(notification.emittedAtMs ?? this.#now()).toISOString(),
          },
        };
        if (this.#establishing) {
          if (this.#pendingMcpStartupNotices.has(serverKey) ||
              this.#pendingMcpStartupNotices.size < MAXIMUM_PENDING_MCP_STARTUP_NOTICES) {
            this.#pendingMcpStartupNotices.set(serverKey, { generation: notification.generation, event });
          }
        } else if (notification.generation === this.#establishedGeneration) {
          this.#emit(event);
        }
      } catch {
        // Invalid native advisory input neither publishes untrusted text nor
        // changes snapshot reconciliation or the daemon generation.
      }
      return;
    }
    if (
      notification.method === "modelProvider/authRecoveryStarted" ||
      notification.method === "modelProvider/authRecoveryCompleted"
    ) {
      try {
        codexC2NotificationSchemas[notification.method].parse(
          notification.params,
        );
        if (!this.#establishing) {
          const completed =
            notification.method === "modelProvider/authRecoveryCompleted";
          this.#emit({
            type: "notice",
            notice: {
              id: `codex-auth-recovery:${notification.generation}:${notification.sequence}`,
              tone: completed ? "success" : "warning",
              message: boundedDisplayTextSchema.parse({
                text: completed
                  ? CODEX_AUTH_RECOVERY_COMPLETED_NOTICE
                  : CODEX_AUTH_RECOVERY_STARTED_NOTICE,
              }),
              createdAt: new Date(
                notification.emittedAtMs ?? this.#now(),
              ).toISOString(),
            },
          });
        }
      } catch (error) {
        this.#reportError(error);
        if (!this.#establishing) {
          this.#emit({
            type: "resnapshot_required",
            reason: "contradictory_state",
          });
        }
      }
      return;
    }
    if (notification.method === "warning") {
      try {
        const parsed = codexC2NotificationSchemas.warning.parse(
          notification.params,
        );
        if (!this.#establishing) {
          this.#emit({
            type: "notice",
            notice: {
              id: `codex-warning:${notification.generation}:${notification.sequence}`,
              tone: "warning",
              message: boundedDisplayTextSchema.parse({ text: parsed.message }),
              createdAt: new Date(
                notification.emittedAtMs ?? this.#now(),
              ).toISOString(),
            },
          });
        }
      } catch (error) {
        this.#reportError(error);
        if (!this.#establishing) {
          this.#emit({
            type: "resnapshot_required",
            reason: "contradictory_state",
          });
        }
      }
      return;
    }
    this.#recordMutation(notification.generation, notification.sequence);
    if (this.#establishing) return;
    if (
      this.#failureFencedGeneration === notification.generation &&
      isFailureFencedTranscriptNotification(notification.method)
    ) {
      if (!this.#projectionInvalidated) {
        this.#emit({ type: "run_state_changed", state: "reconciling" });
        this.#invalidateProjection("contradictory_state");
      }
      return;
    }
    if (
      notification.generation !== this.#establishedGeneration ||
      !isCodexC2NotificationMethod(notification.method)
    ) {
      this.#invalidateProjection("sequence_gap");
      return;
    }
    if (this.#projectionInvalidated) return;
    try {
      if (
        !(await this.#applyStableNotification(
          notification.generation,
          notification.sequence,
          notification.method,
          notification.params,
        ))
      ) {
        this.#invalidateProjection("contradictory_state");
      }
    } catch (error) {
      this.#reportError(error);
      this.#invalidateProjection("contradictory_state");
    }
  };

  async #applyStableNotification(
    generation: number,
    sequence: number,
    method: CodexC2NotificationMethod,
    params: unknown,
  ): Promise<boolean> {
    const thread = this.#nativeThread;
    if (!thread) return false;
    switch (method) {
      case "thread/status/changed": {
        const parsed =
          codexC2NotificationSchemas["thread/status/changed"].parse(params);
        if (
          parsed.status.type === "idle" &&
          (thread.turns.at(-1)?.status === "inProgress" || this.#hasNewerActivity(generation, sequence))
        ) {
          // Codex can publish idle immediately before the authoritative
          // turn/completed notification, including after every item has
          // completed. Do not infer interruption or retention from this
          // transport-level hint; the terminal turn is the authority.
          return true;
        }
        const updated = { ...thread, status: parsed.status };
        const liveUpdated = materializeLiveThread(
          updated,
          this.#liveProjectionOverlay.materializedItems(),
        );
        const projection =
          parsed.status.type === "active"
            ? this.#projectThreadHistoryWithStreamingItems(
                liveUpdated,
                this.#streamingNativeItems,
              )
            : await this.#installTerminalizedStreamingProjection(liveUpdated, generation, sequence);
        if (!projection) return true;
        if (parsed.status.type === "active") {
          this.#installProjection(
            projection,
            updated,
            this.#establishedGeneration,
            liveUpdated,
            this.#streamingNativeItems,
          );
          this.#paginatedIdleGuardToken = undefined;
        } else if (updated.historyMode === "paginated") {
          this.#paginatedIdleGuardToken = ++this.#nextPaginatedIdleGuardToken;
        }
        this.#emit({
          type: "run_state_changed",
          state: projection.snapshot.runState,
          ...(projection.snapshot.activeBackendTurnId
            ? {
                activeBackendTurnId: projection.snapshot.activeBackendTurnId,
              }
            : {}),
        });
        return true;
      }
      case "turn/started":
      case "turn/completed": {
        const parsed =
          method === "turn/started"
            ? codexC2NotificationSchemas["turn/started"].parse(params)
            : codexC2NotificationSchemas["turn/completed"].parse(params);
        const currentTurn = thread.turns.find(({ id }) => id === parsed.turn.id);
        const head = thread.turns.at(-1);
        const completesEarlierTurn = method === "turn/completed" && currentTurn !== undefined && currentTurn !== head;
        if (method === "turn/completed" && !currentTurn && head?.status === "inProgress") {
          // An unobserved turn cannot be inserted behind the active head incrementally.
          return false;
        }
        const notificationTurn = materializeNotificationTurn(
          currentTurn,
          parsed.turn,
          method,
          this.#streamingNativeItems.get(parsed.turn.id) ?? new Set(),
        );
        if (!notificationTurn) return false;
        const streamingNativeItems = this.#withoutStreamingNativeTurn(
          notificationTurn.id,
        );
        if (method === "turn/completed") {
          this.#liveProjectionOverlay.removeTurn(notificationTurn.id);
        }
        const notificationUpdated: CodexThread = {
          ...thread,
          status:
            method === "turn/started"
              ? { type: "active", activeFlags: [] }
              : completesEarlierTurn
                ? thread.status
                : notificationTurn.status === "failed"
                  ? { type: "systemError" }
                  : { type: "idle" },
          turns: replaceById(thread.turns, notificationTurn),
        };
        let paginatedInstallation:
          | {
              readonly adapter: CodexPaginatedHistoryAdapter;
              readonly page: CodexPaginatedNativePage;
            }
          | undefined;
        let updated = notificationUpdated;
        const expectedInstallEpoch = this.#projectionInstallEpoch;
        const hasNewerRawActivity = () =>
          this.#hasNewerActivity(generation, sequence) ||
          (this.#controlTurn?.generation === generation &&
            Boolean(this.#controlTurn.turnId) &&
            this.#controlTurn.turnId !== notificationTurn.id);
        let observedPaginatedLiveCompletion = false;
        if (
          method === "turn/completed" &&
          !completesEarlierTurn &&
          notificationUpdated.historyMode === "paginated"
        ) {
          const adapter = this.#paginatedHistoryAdapter;
          if (!adapter) return false;
          if (
            currentTurn === head &&
            currentTurn?.status === "inProgress" &&
            notificationTurn.status !== "inProgress" &&
            thread.status.type === "active" &&
            codexNativeHistoryVisibleTurnCount(
              { ...thread, turns: [notificationTurn] },
              this.#correlationScope,
            ) === 1
          ) {
            // The contiguous live notification stream already supplies this
            // turn's terminal items and status. Older-page cursors resolve
            // lazily on history() instead of blocking turn settlement on RPCs.
            observedPaginatedLiveCompletion = true;
            if (hasNewerRawActivity()) {
              updated = { ...notificationUpdated, status: thread.status };
            }
          } else {
            this.#inflightHeadRecoveryCount += 1;
            let page: CodexPaginatedNativePage;
            try {
              page = await adapter.refreshCurrentHead(
                SNAPSHOT_TURN_LIMIT,
                new AbortController().signal,
              );
            } finally {
              this.#inflightHeadRecoveryCount -= 1;
            }
            if (page.thread.status.type === "active") {
              // The provider head advanced beyond this completion before its
              // turn/started lifecycle reached Sedes. Installing that turn
              // would publish an active id with no incremental turn/item
              // events, so require one atomic replacement instead.
              return false;
            }
            if (
              this.#closing ||
              this.#closed ||
              this.#projectionInvalidated ||
              this.#projectionInstallEpoch !== expectedInstallEpoch ||
              this.#nativeThread !== thread ||
              this.#client.lifecycleSnapshot().generation !== generation
            ) {
              return false;
            }
            updated = {
              ...notificationUpdated,
              status: page.thread.status,
              turns: page.thread.turns,
            };
            paginatedInstallation = { adapter, page };
          }
        }
        const liveUpdated = materializeLiveThread(
          updated,
          this.#liveProjectionOverlay.materializedItems(),
        );
        // A producer may omit persisted item times it already emitted live.
        // Retain that observed evidence for unchanged native coordinates.
        const itemTimestamps = new Map(this.#itemTimestamps);
        for (const [coordinate, persisted] of paginatedInstallation?.page.itemTimestamps ?? []) {
          const observed = itemTimestamps.get(coordinate);
          itemTimestamps.set(coordinate, refineCodexItemLifecycleTimestamps({
            startedAtMs: persisted.startedAtMs ?? observed?.startedAtMs,
            completedAtMs: persisted.completedAtMs ?? observed?.completedAtMs,
          }));
        }
        let projection = this.#projectThreadHistoryWithStreamingItems(
          liveUpdated,
          streamingNativeItems,
          itemTimestamps,
        );
        if (projection.pendingGeneratedImages.length > 0) {
          projection = {
            ...(await materializeCodexGeneratedImagePublications(
              projection,
              this.#generatedImageProjectionContext(),
            )),
            startNativeTurnIndex: projection.startNativeTurnIndex,
          };
          if (
            this.#closing ||
            this.#closed ||
            this.#projectionInstallEpoch !== expectedInstallEpoch ||
            this.#nativeThread !== thread
          ) {
            return false;
          }
          if (
            observedPaginatedLiveCompletion &&
            updated.status.type !== "active" &&
            hasNewerRawActivity()
          ) {
            const nextBytes =
              projection.serializedSnapshotBytes +
              "running".length -
              projection.snapshot.runState.length;
            if (nextBytes > MAXIMUM_BACKEND_SNAPSHOT_OR_PAGE_BYTES) {
              return false;
            }
            updated = { ...updated, status: thread.status };
            projection = {
              ...projection,
              snapshot: { ...projection.snapshot, runState: "running" },
              serializedSnapshotBytes: nextBytes,
            };
          }
        }
        const backendTurnId = projection.backendTurnIdByNativeId.get(
          notificationTurn.id,
        );
        const projectedTurn = backendTurnId
          ? projection.snapshot.turnsById[backendTurnId]
          : undefined;
        if (!projectedTurn) return false;
        const previousSnapshot = this.#snapshotWindow;
        const previousTurn = backendTurnId
          ? previousSnapshot?.turnsById[backendTurnId]
          : undefined;
        const changedItems = projectedTurn.orderedBackendItemIds
          .map((itemId) => projection.snapshot.itemsById[itemId])
          .filter(
            (item): item is NonNullable<typeof item> =>
              !!item &&
              JSON.stringify(
                previousSnapshot?.itemsById[item.backendItemId],
              ) !== JSON.stringify(item),
          );
        this.#installProjection(
          projection,
          updated,
          this.#establishedGeneration,
          liveUpdated,
          streamingNativeItems,
          paginatedInstallation,
          paginatedInstallation ? sequence : undefined,
        );
        if (
          observedPaginatedLiveCompletion &&
          updated.status.type !== "active"
        ) {
          this.#paginatedIdleGuardToken = ++this.#nextPaginatedIdleGuardToken;
        } else if (updated.status.type === "active") {
          this.#paginatedIdleGuardToken = undefined;
        }
        this.#streamingNativeItems = streamingNativeItems;
        const turnChanged =
          !previousTurn ||
          JSON.stringify(previousTurn) !== JSON.stringify(projectedTurn);
        if (method === "turn/started" && turnChanged) {
          this.#emit({ type: "turn_started", turn: projectedTurn });
        }
        for (const item of changedItems) {
          const previousItem = previousSnapshot?.itemsById[item.backendItemId];
          this.#emit({
            type:
              item.status === "streaming"
                ? previousItem
                  ? "item_updated"
                  : "item_started"
                : "item_completed",
            item,
          });
        }
        if (method === "turn/completed" && turnChanged) {
          this.#emit({ type: "turn_completed", turn: projectedTurn });
        }
        this.#emit({
          type: "run_state_changed",
          state: projection.snapshot.runState,
          ...(projection.snapshot.activeBackendTurnId
            ? {
                activeBackendTurnId: projection.snapshot.activeBackendTurnId,
              }
            : {}),
        });
        return true;
      }
      case "item/started":
      case "item/completed": {
        const parsed =
          method === "item/started"
            ? codexC2NotificationSchemas["item/started"].parse(params)
            : codexC2NotificationSchemas["item/completed"].parse(params);
        const currentTurn = thread.turns.find(({ id }) => id === parsed.turnId);
        const currentItem = currentTurn?.items.find(
          ({ id }) => id === parsed.item.id,
        );
        if (
          !currentTurn ||
          (method === "item/started" && currentItem !== undefined) ||
          (method === "item/completed" &&
            currentItem !== undefined &&
            currentItem.type !== parsed.item.type)
        ) {
          return false;
        }
        const updated = replaceNativeTurnItem(
          thread,
          parsed.turnId,
          parsed.item,
        );
        if (!updated) return false;
        const coordinate = codexNativeItemCoordinate(parsed.turnId, parsed.item.id);
        const previousTimestamps = this.#itemTimestamps.get(coordinate) ?? {
          startedAtMs: null, completedAtMs: null,
        };
        const observedTimestamps = resolveCodexItemLifecycleTimestamps(parsed.item, {
          startedAtMs: "startedAtMs" in parsed ? parsed.startedAtMs : undefined,
          completedAtMs: "completedAtMs" in parsed ? parsed.completedAtMs : undefined,
        });
        const { startedAtMs, completedAtMs } = observedTimestamps;
        if ((startedAtMs != null && previousTimestamps.startedAtMs !== null &&
              startedAtMs !== previousTimestamps.startedAtMs) ||
            (completedAtMs != null && previousTimestamps.completedAtMs !== null &&
              completedAtMs !== previousTimestamps.completedAtMs)) {
          return false;
        }
        const timestamps = refineCodexItemLifecycleTimestamps({
          startedAtMs: startedAtMs ?? previousTimestamps.startedAtMs,
          completedAtMs: completedAtMs ?? previousTimestamps.completedAtMs,
        });
        const itemTimestamps = new Map(this.#itemTimestamps);
        if (timestamps.startedAtMs !== null || timestamps.completedAtMs !== null) {
          itemTimestamps.set(coordinate, timestamps);
        }
        const streamingNativeItems =
          method === "item/started"
            ? this.#withStreamingNativeItem(parsed.turnId, parsed.item.id)
            : this.#withoutStreamingNativeItem(parsed.turnId, parsed.item.id);
        if (method === "item/completed") {
          this.#liveProjectionOverlay.remove(parsed.turnId, parsed.item.id);
        }
        const liveUpdated = materializeLiveThread(
          updated,
          this.#liveProjectionOverlay.materializedItems(),
        );
        const expectedInstallEpoch = this.#projectionInstallEpoch;
        let projection = this.#projectThreadHistoryWithStreamingItems(
          liveUpdated,
          streamingNativeItems,
          itemTimestamps,
        );
        if (projection.pendingGeneratedImages.length > 0) {
          projection = {
            ...(await materializeCodexGeneratedImagePublications(
              projection,
              this.#generatedImageProjectionContext(),
            )),
            startNativeTurnIndex: projection.startNativeTurnIndex,
          };
          if (
            this.#closing ||
            this.#closed ||
            this.#projectionInstallEpoch !== expectedInstallEpoch ||
            this.#nativeThread !== thread
          ) {
            return false;
          }
        }
        const backendTurnId = projection.backendTurnIdByNativeId.get(
          parsed.turnId,
        );
        const projectedTurn = backendTurnId
          ? projection.snapshot.turnsById[backendTurnId]
          : undefined;
        const previousTurn = backendTurnId
          ? this.#snapshotWindow?.turnsById[backendTurnId]
          : undefined;
        const items = projectedTurn
          ? projectedTurn.orderedBackendItemIds
              .map((itemId) => projection.snapshot.itemsById[itemId])
              .filter(
                (item): item is NonNullable<typeof item> =>
                  !!item &&
                  JSON.stringify(
                    this.#snapshotWindow?.itemsById[item.backendItemId],
                  ) !== JSON.stringify(item),
              )
          : [];
        this.#installProjection(
          projection,
          updated,
          this.#establishedGeneration,
          liveUpdated,
          streamingNativeItems,
        );
        this.#streamingNativeItems = streamingNativeItems;
        for (const item of items) {
          this.#emit({
            type:
              item.status === "streaming"
                ? method === "item/started"
                  ? "item_started"
                  : "item_updated"
                : "item_completed",
            item,
            ...(method === "item/started" && parsed.item.type === "agentMessage" &&
              currentTurn.status === "inProgress" &&
              item.semanticKind === "assistant_message" && item.status === "streaming" &&
              ((parsed.item.phase === "final_answer" && item.responsePhase === "final") ||
               (parsed.item.phase === "commentary" && item.responsePhase === "provisional")) &&
              projection.projectedItemByNativeCoordinate.get(coordinate)?.orderedBackendItemIds.includes(item.backendItemId)
              ? { liveSpeechStart: item.responsePhase } : {}),
            ...(method === "item/completed" && parsed.item.type === "agentMessage" &&
              (parsed.item.phase === "commentary" || parsed.item.phase === "partial_answer") && currentTurn.status === "inProgress" &&
              item.semanticKind === "assistant_message" && item.status === "completed" &&
              (item.responsePhase === "provisional" || item.responsePhase === "partial") && item.markdown.text.trim()
              ? { liveProgress: true as const } : {}),
          });
        }
        if (
          projectedTurn &&
          (!previousTurn ||
            JSON.stringify(previousTurn) !== JSON.stringify(projectedTurn))
        ) {
          this.#emit({ type: "turn_updated", turn: projectedTurn });
        }
        return true;
      }
      case "item/agentMessage/delta":
      case "item/plan/delta":
      case "item/commandExecution/outputDelta": {
        const parsed = codexC2NotificationSchemas[method].parse(params);
        return this.#liveProjectionOverlay.appendText(
          parsed.turnId,
          parsed.itemId,
          method === "item/agentMessage/delta"
            ? "agentMessage"
            : method === "item/plan/delta"
              ? "plan"
              : "commandExecution",
          parsed.delta,
        );
      }
      case "item/reasoning/summaryPartAdded":
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        if (method === "item/reasoning/summaryPartAdded") {
          const parsed = codexC2NotificationSchemas[method].parse(params);
          return this.#liveProjectionOverlay.addReasoningSummaryPart(
            parsed.turnId,
            parsed.itemId,
            parsed.summaryIndex,
          );
        }
        if (method === "item/reasoning/summaryTextDelta") {
          const parsed = codexC2NotificationSchemas[method].parse(params);
          return this.#liveProjectionOverlay.appendReasoningSummary(
            parsed.turnId,
            parsed.itemId,
            parsed.summaryIndex,
            parsed.delta,
          );
        }
        const parsed = codexC2NotificationSchemas[method].parse(params);
        return this.#liveProjectionOverlay.appendReasoningContent(
          parsed.turnId,
          parsed.itemId,
          parsed.contentIndex,
          parsed.delta,
        );
      }
      case "item/fileChange/patchUpdated": {
        const parsed =
          codexC2NotificationSchemas["item/fileChange/patchUpdated"].parse(
            params,
          );
        return this.#liveProjectionOverlay.replaceFileChanges(
          parsed.turnId,
          parsed.itemId,
          parsed.changes,
        );
      }
      case "item/mcpToolCall/progress": {
        const parsed =
          codexC2NotificationSchemas["item/mcpToolCall/progress"].parse(params);
        return this.#liveProjectionOverlay.appendMcpProgress(
          parsed.turnId,
          parsed.itemId,
          parsed.message,
        );
      }
      case "item/fileChange/outputDelta":
        // Codex's file-change output stream is informational command output;
        // the normalized file item is driven by patchUpdated and completed.
        // It does not invalidate the canonical projection.
        codexC2NotificationSchemas[method].parse(params);
        return true;
      case "thread/name/updated": {
        const parsed =
          codexC2NotificationSchemas["thread/name/updated"].parse(params);
        this.#nativeThread = { ...thread, name: parsed.threadName ?? null };
        return true;
      }
      case "error": {
        const parsed = codexC2NotificationSchemas.error.parse(params);
        // A retryable provider error is not a lifecycle boundary. Preserve
        // the active projection and streaming overlay until Codex either
        // resumes deltas or publishes an actual item/turn completion.
        if (parsed.willRetry) return true;
        this.#terminalErrorRecoveryGeneration = generation;
        this.#terminalErrorFallbackThread = materializeLiveThread(
          {
            ...thread,
            turns: thread.turns.map((turn) => turn.id === parsed.turnId
              ? { ...turn, error: parsed.error }
              : turn),
          },
          this.#liveProjectionOverlay.materializedItems(),
        );
        this.#failureFencedGeneration = undefined;
        this.#emit({ type: "run_state_changed", state: "reconciling" });
        this.#invalidateProjection("contradictory_state");
        return true;
      }
      case "model/rerouted":
      case "thread/settings/updated":
        // Routed before history-mutation accounting by #consumeNotification.
        return false;
      case "modelProvider/authRecoveryStarted":
      case "modelProvider/authRecoveryCompleted":
        // Routed as transient notices before history-mutation accounting.
        return false;
      case "warning":
        // Routed as an informational notice before history-mutation accounting.
        return false;
      case "thread/goal/updated":
      case "thread/goal/cleared": {
        // Notifications are invalidation hints only — coalesce and reread via get.
        if (method === "thread/goal/updated") {
          refineCodexThreadGoalUpdatedNotification(
            assertCodexAttestedServerNotificationParams(
              "thread/goal/updated",
              params,
            ),
          );
        } else {
          refineCodexThreadGoalClearedNotification(
            assertCodexAttestedServerNotificationParams(
              "thread/goal/cleared",
              params,
            ),
          );
        }
        this.#invalidateGoalProjection();
        return true;
      }
      case "turn/diff/updated":
      case "turn/plan/updated":
        // These are aggregate presentation hints. Canonical transcript state
        // is carried by fileChange/patchUpdated and plan item lifecycle/delta
        // notifications, so the aggregate cannot invalidate or replace it.
        codexC2NotificationSchemas[method].parse(params);
        return true;
      case "thread/compacted":
        // Compaction rewrites durable history and is a true projection
        // replacement boundary.
        codexC2NotificationSchemas[method].parse(params);
        this.#invalidateProjection("sequence_gap");
        return true;
      case "serverRequest/resolved": {
        const parsed =
          codexC2NotificationSchemas["serverRequest/resolved"].parse(params);
        this.#interactions.observeProviderResolved(
          generation,
          parsed.requestId,
        );
        return true;
      }
      case "thread/tokenUsage/updated":
        return true;
    }
  }

  readonly #consumeLifecycle: CodexLifecycleListener = (lifecycle) => {
    if (lifecycle.state !== "ready" || this.#projectionReconnect?.generation !== lifecycle.generation) {
      this.#projectionReconnect?.lifetime.abort();
    }
    const replacementReady = !this.#closing && this.#projectionEpoch > 0 && lifecycle.state === "ready" &&
      lifecycle.generation > this.#establishedGeneration && lifecycle.generation > (this.#projectionReconnect?.generation ?? 0);
    if (replacementReady) {
      this.#projectionReconnect = { generation: lifecycle.generation, lifetime: new AbortController() };
    }
    this.#speedSession.lifecycle();
    if (lifecycle.state !== "ready" || lifecycle.generation !== this.#controlGeneration) {
      this.#controlLifetime.abort();
      this.#abortPendingAdmissions();
      if (this.#pendingCompaction) {
        if (
          lifecycle.state === "closed" ||
          (lifecycle.state === "ready" &&
            this.#client.dispatchContinuity() !==
              this.#pendingCompaction.dispatchContinuity)
        ) {
          this.#pendingCompaction = undefined;
        } else if (lifecycle.state === "ready") {
          this.#pendingCompaction.generation = lifecycle.generation;
        }
      }
      this.#goalRecovery.invalidate();
      this.#goalRecoveryGeneration = 0;
      this.#goalRecoveryPolicies.clear();
      this.#goalRecoveryObservedPolicy = undefined;
      this.#controlTurn = undefined;
    }
    this.#projectionWorkQueue.enqueue(() => {
      this.#consumeLifecycleNow(lifecycle, replacementReady);
    });
  };

  #consumeLifecycleNow(lifecycle: CodexClientLifecycleSnapshot, replacementReady: boolean): void {
    if (lifecycle.state !== "ready" || lifecycle.generation !== this.#subagentSpawningTurn?.generation) {
      this.#subagentSpawningTurn = undefined;
    }
    if (lifecycle.state !== "ready" || (this.#establishedGeneration !== 0 && lifecycle.generation !== this.#establishedGeneration)) {
      this.#usageCapture?.gap("capture_gap");
    }
    if (lifecycle.state !== "ready") {
      this.#interactions.deactivate("codex_interaction_daemon_generation_lost");
      this.#streamingNativeItems.clear();
      this.#liveProjectionOverlay.dispose();
      this.#projectionInvalidated = true;
      this.#projectionInstallEpoch += 1;
      this.#terminalErrorRecoveryGeneration = undefined;
      this.#terminalErrorFallbackThread = undefined;
      this.#failureFencedGeneration = undefined;
      this.#verifiedGeneratedImagePublicationKeys.clear();
      this.#clearPaginatedHistoryAuthority();
    } else if (
      this.#establishedGeneration !== 0 &&
      lifecycle.generation !== this.#establishedGeneration
    ) {
      this.#streamingNativeItems.clear();
      this.#liveProjectionOverlay.dispose();
      this.#projectionInvalidated = true;
      this.#projectionInstallEpoch += 1;
      this.#terminalErrorRecoveryGeneration = undefined;
      this.#terminalErrorFallbackThread = undefined;
      this.#failureFencedGeneration = undefined;
      this.#verifiedGeneratedImagePublicationKeys.clear();
      this.#clearPaginatedHistoryAuthority();
    }
    if (this.#closing || this.#closed || this.#establishedGeneration === 0) {
      return;
    }
    if (lifecycle.state === "ready") {
      if (lifecycle.generation === this.#establishedGeneration) {
        try {
          this.#interactions.activate(lifecycle.generation);
        } catch (error) {
          this.#reportError(error);
          if (!this.#establishing) {
            this.#emit({
              type: "resnapshot_required",
              reason: "contradictory_state",
            });
          }
        }
      }
      const needsReconciliation = lifecycle.generation !== this.#establishedGeneration && !this.#establishing;
      if (needsReconciliation) {
        this.#usage = {};
        this.#usageGeneration = 0;
        this.#model = undefined;
        this.#modelInputModalities = ["text"];
        this.#markConfirmationUnknown();
        this.#emit({
          type: "run_state_changed",
          state: "reconciling",
        });
      }
      // The actor's raw listener survives a failed or still-pending baseline read.
      if (needsReconciliation || replacementReady) {
        this.#emit({
          type: "resnapshot_required",
          reason: "sequence_gap",
        });
      }
      return;
    }
    this.#usage = {};
    this.#usageGeneration = 0;
    this.#model = undefined;
    this.#modelInputModalities = ["text"];
    this.#markConfirmationUnknown();
    if (!this.#establishing) {
      this.#emit({
        type: "capabilities_changed",
        capabilities: this.#capabilities(),
      });
    }
    const state = lifecycleRunState(lifecycle);
    if (state && !this.#establishing) {
      this.#emit({ type: "run_state_changed", state });
    }
  }

  #scope(): ExecutionScope {
    return {
      tenantId: this.binding.tenantId,
      principalId: this.binding.ownerPrincipalId,
    };
  }

  #newerSettingsObservation(
    current: CodexSettingsObservationReceipt,
  ): CodexSettingsObservationReceipt | undefined {
    const latest = this.#lastSettingsObservation;
    return latest?.generation === current.generation &&
      latest.inboundSequence > current.inboundSequence
      ? latest
      : undefined;
  }

  #rememberSettingsObservation(
    generation: number,
    inboundSequence: number,
    params: unknown,
  ): CodexSettingsObservationReceipt {
    const parsed =
      codexC2NotificationSchemas["thread/settings/updated"].parse(params);
    const observation = {
      generation,
      inboundSequence,
      modelProvider: parsed.threadSettings.modelProvider,
      settings: codexObservedExecutionSettings(
        parsed.threadSettings.model,
        parsed.threadSettings.effort,
        parsed.threadSettings.serviceTier,
        parsed.threadSettings.approvalPolicy,
        parsed.threadSettings.approvalsReviewer,
        parsed.threadSettings.sandboxPolicy,
      ),
    } satisfies CodexSettingsObservationReceipt;
    if (this.#subagentSpawningTurn &&
        (this.#subagentSpawningTurn.settings.model !== observation.settings.model ||
          this.#subagentSpawningTurn.settings.reasoningEffort !== (observation.settings.reasoningEffort ?? null))) {
      this.#subagentSpawningTurn = undefined;
    }
    this.#lastSettingsObservationGeneration = generation;
    this.#lastSettingsObservationInboundSequence = inboundSequence;
    this.#lastSettingsObservation = observation;
    this.#observeCatalogProvider(observation.modelProvider, observation.generation, observation.inboundSequence);
    return observation;
  }

  #applySettingsObservation(
    observation: CodexSettingsObservationReceipt,
  ): void {
    this.#model = {
      provider: observation.modelProvider,
      id: observation.settings.model,
      ...(observation.settings.reasoningEffort
        ? { reasoningEffort: observation.settings.reasoningEffort }
        : {}),
    };
    this.#modelInputModalities = ["text"];
    this.#confirmEffective(observation.settings, observation.generation);
    this.#markSettingsObservationApplied(observation);
    this.#emit({
      type: "capabilities_changed",
      capabilities: this.#capabilities(),
    });
    void this.#refreshModelInputModalities(observation.settings.model)
      .then(() => {
        if (this.#model?.id !== observation.settings.model) return;
        this.#emit({
          type: "capabilities_changed",
          capabilities: this.#capabilities(),
        });
      })
      .catch((error: unknown) => this.#reportError(error));
  }

  async #drainPendingSettingsObservation(signal: AbortSignal): Promise<void> {
    for (
      let attempt = 0;
      attempt < MAXIMUM_ESTABLISHMENT_ATTEMPTS;
      attempt += 1
    ) {
      const observation = this.#pendingSettingsObservation();
      if (!observation) return;
      const desiredReasoningEffort = await this.#resolveImportedReasoningEffort(
        observation.settings.model,
        observation.settings.reasoningEffort,
        observation.modelProvider,
      );
      this.#assertEstablishmentMayContinue(signal);
      this.#assertCurrentReceipt(observation.generation);
      if (this.#pendingSettingsObservation() !== observation) continue;
      this.#model = {
        provider: observation.modelProvider,
        id: observation.settings.model,
        ...(observation.settings.reasoningEffort
          ? { reasoningEffort: observation.settings.reasoningEffort }
          : {}),
      };
      this.#modelInputModalities = ["text"];
      await this.#refreshModelInputModalities(observation.settings.model);
      this.#confirmEffective(
        observation.settings,
        observation.generation,
        importedDesiredSettings(
          observation.settings,
          desiredReasoningEffort,
          this.#executionSettings.desiredSettings(
            this.#scope(),
            this.binding.applicationThreadId,
          )?.serviceTier,
        ),
      );
      this.#markSettingsObservationApplied(observation);
      return;
    }
    const latest = this.#pendingSettingsObservation();
    if (latest) this.#applySettingsObservation(latest);
  }

  #pendingSettingsObservation(): CodexSettingsObservationReceipt | undefined {
    const latest = this.#lastSettingsObservation;
    if (!latest) return undefined;
    if (latest.generation !== this.#establishedGeneration) return undefined;
    return this.#appliedSettingsObservationGeneration !== latest.generation ||
      this.#appliedSettingsObservationInboundSequence < latest.inboundSequence
      ? latest
      : undefined;
  }

  #markSettingsObservationApplied(
    observation: CodexSettingsObservationReceipt,
  ): void {
    this.#appliedSettingsObservationGeneration = observation.generation;
    this.#appliedSettingsObservationInboundSequence =
      observation.inboundSequence;
  }

  #scheduleDesiredInitialization(
    observation: CodexSettingsObservationReceipt,
  ): void {
    if (this.#desiredInitializationSettled) {
      return;
    }
    const operation = this.#reconcileDesiredInitialization(observation);
    const settled = operation
      .catch((error: unknown) => {
        if (!this.#closing && !this.#closed) this.#reportError(error);
      })
      .finally(() => {
        if (this.#desiredInitializationSettled === settled) {
          this.#desiredInitializationSettled = undefined;
        }
        if (this.#closing || this.#closed) return;
        const latest = this.#lastSettingsObservation;
        if (
          latest?.generation === observation.generation &&
          latest.inboundSequence > observation.inboundSequence
        ) {
          this.#scheduleDesiredInitialization(latest);
        }
      });
    this.#desiredInitializationSettled = settled;
  }

  async #reconcileDesiredInitialization(
    observation: CodexSettingsObservationReceipt,
  ): Promise<void> {
    const desiredReasoningEffort = await this.#resolveImportedReasoningEffort(
      observation.settings.model,
      observation.settings.reasoningEffort,
      observation.modelProvider,
    );
    if (this.#closing || this.#closed) return;
    const lifecycle = this.#client.lifecycleSnapshot();
    if (
      lifecycle.state !== "ready" ||
      lifecycle.generation !== observation.generation ||
      observation.generation !== this.#establishedGeneration ||
      this.#lastSettingsObservation !== observation ||
      desiredReasoningEffort === undefined
    ) {
      return;
    }
    const initializeDesired = importedDesiredSettings(
      observation.settings,
      desiredReasoningEffort,
      this.#executionSettings.desiredSettings(
        this.#scope(),
        this.binding.applicationThreadId,
      )?.serviceTier,
    );
    if (!initializeDesired) return;
    this.#confirmEffective(
      observation.settings,
      observation.generation,
      initializeDesired,
    );
    this.#emit({
      type: "capabilities_changed",
      capabilities: this.#capabilities(),
    });
  }

  #confirmEffective(
    settings: CodexObservedExecutionSettings,
    confirmationGeneration: number,
    initializeDesired?: CodexExecutionSettingsTuple,
  ): void {
    this.#goalRecoveryObservedPolicy = settings;
    if (this.#controlTurn?.turnId && this.#controlTurn.generation === confirmationGeneration) {
      rememberBoundedReceipt(this.#goalRecoveryPolicies, this.#controlTurn.turnId, settings);
    }
    try {
      this.#executionSettings.observeEffective(this.#scope(), {
        applicationThreadId: this.binding.applicationThreadId,
        settings,
        ...(initializeDesired ? { initializeDesired } : {}),
        confirmationGeneration,
        now: this.#now(),
      });
    } catch (error) {
      // A concurrent desired-setting revision may legitimately make this
      // confirmation stale. Keep it pending rather than destabilizing the
      // authoritative conversation projection.
      this.#reportError(error);
    }
  }

  #markConfirmationUnknown(): void {
    try {
      this.#executionSettings.markEffectiveUnknown(this.#scope(), {
        applicationThreadId: this.binding.applicationThreadId,
        now: this.#now(),
      });
    } catch (error) {
      this.#reportError(error);
    }
  }

  #recordMutation(
    generation: number,
    sequence: number,
    replayableDuringPaginatedEstablishment = false,
  ): void {
    if (
      !replayableDuringPaginatedEstablishment &&
      !this.#replayingPaginatedEstablishmentNotification &&
      (this.#establishing || this.#paginatedEstablishmentCatchUp !== undefined)
    ) {
      if (
        generation !== this.#lastUnreplayableEstablishmentMutationGeneration
      ) {
        this.#lastUnreplayableEstablishmentMutationGeneration = generation;
        this.#lastUnreplayableEstablishmentMutationSequence = sequence;
      } else {
        this.#lastUnreplayableEstablishmentMutationSequence = Math.max(
          this.#lastUnreplayableEstablishmentMutationSequence,
          sequence,
        );
      }
    }
    if (generation !== this.#lastMutationGeneration) {
      this.#lastMutationGeneration = generation;
      this.#lastMutationInboundSequence = sequence;
      return;
    }
    this.#lastMutationInboundSequence = Math.max(
      this.#lastMutationInboundSequence,
      sequence,
    );
  }

  #deferPaginatedEstablishmentNotification(
    notification: Parameters<CodexNotificationListener>[0],
  ): boolean {
    if (
      (!this.#establishing &&
        this.#paginatedEstablishmentCatchUp === undefined) ||
      isCodexRpcUndecodableNotification(notification) ||
      notificationThreadId(notification.params) !==
        this.binding.backendConversationId ||
      !isPaginatedTranscriptNotification(notification.method)
    ) {
      return false;
    }
    this.#recordMutation(notification.generation, notification.sequence, true);
    const overflow = this.#paginatedEstablishmentNotificationOverflow;
    if (overflow) {
      this.#paginatedEstablishmentNotificationOverflow = {
        generation:
          overflow.generation === notification.generation
            ? overflow.generation
            : null,
        throughSequence: Math.max(
          overflow.throughSequence,
          notification.sequence,
        ),
      };
      return true;
    }
    const bytes = serializedUtf8Bytes({
      method: notification.method,
      params: notification.params,
    });
    if (
      this.#paginatedEstablishmentNotifications.length >=
        MAXIMUM_PAGINATED_ESTABLISHMENT_NOTIFICATIONS ||
      this.#paginatedEstablishmentNotificationBytes + bytes >
        MAXIMUM_PAGINATED_ESTABLISHMENT_NOTIFICATION_BYTES
    ) {
      this.#paginatedEstablishmentNotificationOverflow = {
        generation: notification.generation,
        throughSequence: notification.sequence,
      };
      return true;
    }
    this.#paginatedEstablishmentNotifications.push({ notification, bytes });
    this.#paginatedEstablishmentNotificationBytes += bytes;
    return true;
  }

  #resetPaginatedEstablishmentNotifications(): void {
    this.#paginatedEstablishmentNotifications = [];
    this.#paginatedEstablishmentNotificationBytes = 0;
    this.#paginatedEstablishmentNotificationOverflow = undefined;
    this.#paginatedEstablishmentCatchUp = undefined;
    this.#paginatedEstablishmentCatchUpDraining = false;
    this.#lastUnreplayableEstablishmentMutationSequence = 0;
    this.#lastUnreplayableEstablishmentMutationGeneration = 0;
  }

  #establishmentMutationRequiresRetry(
    receipt: { readonly generation: number; readonly inboundSequence: number },
    allowPaginatedCatchUp = this.#paginatedEstablishmentCatchUp?.generation ===
      receipt.generation &&
      this.#paginatedEstablishmentCatchUp.afterSequence ===
        receipt.inboundSequence,
  ): boolean {
    if (allowPaginatedCatchUp) {
      this.#discardSupersededPaginatedEstablishmentNotifications(receipt);
    }
    if (
      this.#lastMutationGeneration !== receipt.generation ||
      this.#lastMutationInboundSequence <= receipt.inboundSequence
    ) {
      return false;
    }
    if (!allowPaginatedCatchUp) return true;
    if (
      this.#paginatedEstablishmentNotificationOverflow ||
      (this.#lastUnreplayableEstablishmentMutationGeneration ===
        receipt.generation &&
        this.#lastUnreplayableEstablishmentMutationSequence >
          receipt.inboundSequence)
    ) {
      throw codexError(
        "unavailable",
        "Codex paginated catch-up could not preserve the live resume boundary.",
        "codex_paginated_catch_up_unavailable",
        true,
      );
    }
    return false;
  }

  #discardSupersededPaginatedEstablishmentNotifications(receipt: {
    readonly generation: number;
    readonly inboundSequence: number;
  }): void {
    this.#paginatedEstablishmentNotifications =
      this.#paginatedEstablishmentNotifications.filter((entry) => {
        const superseded =
          entry.notification.generation === receipt.generation &&
          entry.notification.sequence <= receipt.inboundSequence;
        if (superseded) {
          this.#paginatedEstablishmentNotificationBytes = Math.max(
            0,
            this.#paginatedEstablishmentNotificationBytes - entry.bytes,
          );
        }
        return !superseded;
      });
    const overflow = this.#paginatedEstablishmentNotificationOverflow;
    if (
      overflow?.generation === receipt.generation &&
      overflow.throughSequence <= receipt.inboundSequence
    ) {
      this.#paginatedEstablishmentNotificationOverflow = undefined;
    }
  }

  #armPaginatedEstablishmentCatchUp(
    historyMode: CodexThread["historyMode"],
    generation: number,
    afterSequence: number,
  ): void {
    this.#paginatedEstablishmentCatchUp =
      historyMode === "paginated" ? { generation, afterSequence } : undefined;
  }

  #releasePaginatedEstablishmentNotifications(): void {
    const catchUp = this.#paginatedEstablishmentCatchUp;
    if (!catchUp) {
      this.#resetPaginatedEstablishmentNotifications();
      return;
    }
    if (this.#paginatedEstablishmentCatchUpDraining) return;
    this.#paginatedEstablishmentCatchUpDraining = true;
    const operation = this.#notificationWork.then(
      async () => await this.#drainPaginatedEstablishmentNotifications(catchUp),
    );
    this.#notificationWork = operation.catch((error) => {
      if (this.#paginatedEstablishmentCatchUp !== catchUp) return;
      this.#reportError(error);
      this.#resetPaginatedEstablishmentNotifications();
      this.#invalidateProjection("contradictory_state");
    });
  }

  async #drainPaginatedEstablishmentNotifications(catchUp: {
    readonly generation: number;
    readonly afterSequence: number;
  }): Promise<void> {
    let lastSequence = catchUp.afterSequence;
    for (;;) {
      if (this.#paginatedEstablishmentCatchUp !== catchUp) return;
      if (this.#paginatedEstablishmentNotificationOverflow) {
        throw new Error("codex_paginated_establishment_buffer_overflow");
      }
      const entry = this.#paginatedEstablishmentNotifications.shift();
      if (!entry) {
        this.#resetPaginatedEstablishmentNotifications();
        return;
      }
      this.#paginatedEstablishmentNotificationBytes = Math.max(
        0,
        this.#paginatedEstablishmentNotificationBytes - entry.bytes,
      );
      const { notification } = entry;
      if (notification.generation !== catchUp.generation) {
        throw new Error("codex_paginated_establishment_generation_changed");
      }
      if (notification.sequence <= catchUp.afterSequence) {
        continue;
      }
      if (notification.sequence <= lastSequence) {
        throw new Error("codex_paginated_establishment_sequence_invalid");
      }
      lastSequence = notification.sequence;
      this.#replayingPaginatedEstablishmentNotification = true;
      try {
        await this.#consumeNotificationNow(notification);
      } finally {
        this.#replayingPaginatedEstablishmentNotification = false;
      }
      if (this.#paginatedEstablishmentCatchUp !== catchUp) return;
      if (this.#projectionInvalidated) {
        this.#resetPaginatedEstablishmentNotifications();
        return;
      }
    }
  }

  #recordGoalNotification(generation: number, sequence: number): void {
    if (generation !== this.#lastGoalNotificationGeneration) {
      this.#lastGoalNotificationGeneration = generation;
      this.#lastGoalNotificationInboundSequence = sequence;
      return;
    }
    this.#lastGoalNotificationInboundSequence = Math.max(
      this.#lastGoalNotificationInboundSequence,
      sequence,
    );
  }

  #emit(event: BackendConversationEvent): void {
    if (this.#closed) return;
    const sequenced = {
      handleSequence: this.#nextHandleSequence,
      event,
    } satisfies SequencedBackendEvent;
    this.#nextHandleSequence += 1;
    this.#journal.push(sequenced);
    if (this.#journal.length > MAXIMUM_EVENT_JOURNAL) {
      this.#journal.splice(0, this.#journal.length - MAXIMUM_EVENT_JOURNAL);
    }
    for (const subscriber of [...this.#eventSubscribers]) {
      if (sequenced.handleSequence <= subscriber.after) continue;
      this.#invokeEventListener(subscriber.listener, sequenced);
    }
    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch (error) {
        this.#reportError(error);
      }
    }
  }

  #subscribeFrom(
    epoch: number,
    after: number,
    listener: BackendEventListener,
  ): Unsubscribe {
    this.#assertOpen();
    if (
      epoch !== this.#projectionEpoch ||
      this.#projectionSubscriptionClaimed
    ) {
      throw codexError(
        "invalid_state",
        "The Codex projection subscription is stale or already claimed.",
        "codex_projection_subscription_claimed",
      );
    }
    this.#projectionSubscriptionClaimed = true;
    const earliest = this.#journal[0]?.handleSequence;
    if (earliest !== undefined && after < earliest - 1) {
      this.#invokeEventListener(listener, {
        handleSequence: this.#nextHandleSequence,
        event: {
          type: "resnapshot_required",
          reason: "buffer_overflow",
        },
      });
      this.#nextHandleSequence += 1;
    } else {
      for (const event of this.#journal) {
        if (event.handleSequence > after) {
          this.#invokeEventListener(listener, event);
        }
      }
    }
    const subscriber = { after, listener };
    this.#eventSubscribers.add(subscriber);
    // A thread/resume performed while establishing this projection can replay
    // a still-pending Codex server request. That request is not represented in
    // thread history, so its interaction-opened event may precede the new
    // projection baseline. Re-emit the bridge's authoritative pending set to
    // the newly installed projection subscriber.
    for (const interaction of this.#interactions.pendingInteractions()) {
      this.#invokeEventListener(listener, {
        handleSequence: this.#nextHandleSequence,
        event: { type: "interaction_opened", interaction },
      });
      this.#nextHandleSequence += 1;
    }
    return () => this.#eventSubscribers.delete(subscriber);
  }

  #invokeEventListener(
    listener: BackendEventListener,
    event: SequencedBackendEvent,
  ): void {
    try {
      listener(event);
    } catch (error) {
      this.#reportError(error);
    }
  }

  async #performClose(evicted = false): Promise<void> {
    if (this.#closing || this.#closed) return;
    if (this.#pendingNotificationWork > 0 || (this.#nativeThread && activeNativeTurnId(this.#nativeThread))) {
      this.#usageCapture?.gap("capture_gap");
    }
    this.#usageCapture?.seal();
    this.#closing = true;
    this.#projectionReconnect?.lifetime.abort();
    this.#speedSession.close();
    this.#unsubscribeDesiredSettings();
    this.#controlLifetime.abort();
    this.#viewedImageCapture.close();
    this.#projectionWorkQueue.execute(() => {
      this.#projectionInvalidated = true;
      this.#projectionInstallEpoch += 1;
      this.#clearPaginatedHistoryAuthority();
      this.#liveProjectionOverlay.dispose();
    });
    await this.#establishmentSettled;
    await this.#desiredInitializationSettled;
    await this.#notificationWork;
    await this.#releasePolicyHistory();
    this.#subagentCreationSettings.clear();
    this.#subagentSpawningTurn = undefined;
    this.#interactions.close();
    this.#closed = true;
    this.#unsubscribeNotifications();
    this.#unsubscribeLifecycle();
    this.#unsubscribeManagedTui();
    let release = false;
    try {
      const lifecycle = this.#client.lifecycleSnapshot();
      if (
        this.#subscribedGeneration === 0 ||
        lifecycle.generation !== this.#subscribedGeneration ||
        lifecycle.state !== "ready"
      ) {
        release = true;
        return;
      }
      await this.#unsubscribeBestEffort(this.#subscribedGeneration, evicted);
      release = true;
    } catch (error) {
      throw mapCodexReadError(error);
    } finally {
      this.#releaseAgentToolCliEnvironmentLease();
      await this.#managedTui?.releaseRuntime(
        this.#managedTuiAuthority(),
        this.#establishedGeneration,
      );
      this.#listeners.clear();
      this.#eventSubscribers.clear();
      this.#journal.length = 0;
      this.#nativeThread = undefined;
      this.#nativeTurnById.clear();
      this.#streamingNativeItems.clear();
      this.#snapshotWindow = undefined;
      this.#projectedItemByNativeCoordinate.clear();
      this.#projectedItemCount = 0;
      this.#projectionSerializedBytes = 0;
      if (release) {
        this.#releaseSpeedSession();
        this.#releaseOwnership();
        await this.#runtimeLease?.release(evicted);
      }
    }
  }

  async #unsubscribeBestEffort(generation: number, evicted = false): Promise<void> {
    if (this.#client.persistentSessions) {
      await this.#client.persistentSessions.detachThread(this.binding.backendConversationId, generation, evicted);
      return;
    }
    let unsubscribeFailure: unknown;
    for (
      let attempt = 0;
      attempt < MAXIMUM_UNSUBSCRIBE_ATTEMPTS;
      attempt += 1
    ) {
      const lifecycle = this.#client.lifecycleSnapshot();
      if (lifecycle.generation !== generation || lifecycle.state !== "ready") {
        return;
      }
      try {
        await this.#client.requestWithReceipt(
          codexThreadUnsubscribeMethod,
          { threadId: this.binding.backendConversationId },
          { timeoutMilliseconds: REQUEST_TIMEOUT_MILLISECONDS },
        );
        return;
      } catch (error) {
        unsubscribeFailure = error;
        const current = this.#client.lifecycleSnapshot();
        if (current.generation !== generation || current.state !== "ready") {
          return;
        }
        if (!(error instanceof CodexRpcDeliveryError)) break;
      }
    }

    // thread/unsubscribe is connection-local and idempotent: a retry proves
    // either `unsubscribed` or `notSubscribed` when its response arrives. Once
    // this idle handle has detached all local listeners and interaction
    // routing, a still-ambiguous response leaves only a harmless stale remote
    // subscription until the shared connection naturally closes. Report that
    // uncertainty, but do not quarantine the thread or disrupt sibling work by
    // retiring their shared generation.
    this.#reportError(
      codexError(
        "unavailable",
        "Codex could not confirm release of an idle thread subscription.",
        "codex_unsubscribe_reconciliation_unproven",
        true,
        unsubscribeFailure,
      ),
    );
  }

  async #acquireAgentToolCliEnvironment(
    signal: AbortSignal,
  ): Promise<CodexAgentToolCliEnvironmentResolution> {
    if (this.#agentToolCliEnvironmentLease) {
      return this.#agentToolCliEnvironmentLease;
    }
    let resolution: CodexAgentToolCliEnvironmentResolution;
    try {
      resolution = await this.#agentToolCliEnvironment.acquire(
        this.#scope(),
        this.binding.applicationThreadId,
        { signal },
      );
    } catch (error) {
      this.#reportError(error);
      return Object.freeze({
        availability: "unavailable",
        reason: "sidecar_unavailable",
      });
    }
    if (resolution.availability !== "available") return resolution;
    if (this.#closing || this.#closed || signal.aborted) {
      resolution.release();
      return Object.freeze({
        availability: "unavailable",
        reason: "sidecar_unavailable",
      });
    }
    this.#installAgentToolCliEnvironmentLease(resolution);
    return resolution;
  }

  #installAgentToolCliEnvironmentLease(
    lease: Extract<
      CodexAgentToolCliEnvironmentResolution,
      { readonly availability: "available" }
    >,
  ): void {
    if (this.#agentToolCliEnvironmentLease) {
      throw new Error("codex_agent_tool_cli_lease_already_installed");
    }
    this.#agentToolCliEnvironmentLease = lease;
    void lease.closed.then(
      () => this.#retireAgentToolCliEnvironmentLease(lease),
      (error) => {
        this.#reportError(error);
        this.#retireAgentToolCliEnvironmentLease(lease);
      },
    );
  }

  #retireAgentToolCliEnvironmentLease(
    lease: Extract<
      CodexAgentToolCliEnvironmentResolution,
      { readonly availability: "available" }
    >,
  ): void {
    if (this.#agentToolCliEnvironmentLease !== lease) return;
    this.#agentToolCliEnvironmentLease = undefined;
    lease.release();
  }

  #releaseAgentToolCliEnvironmentLease(): void {
    const lease = this.#agentToolCliEnvironmentLease;
    if (!lease) return;
    this.#agentToolCliEnvironmentLease = undefined;
    lease.release();
  }

  #managedTuiAuthority(): import("./codex-managed-tui-controller.js").CodexManagedTuiHandleAuthority {
    return {
      scope: this.#scope(),
      applicationThreadId: this.binding.applicationThreadId,
      backendInstanceId: this.binding.backendInstanceId,
      connectionProfileId: this.binding.connectionProfileId,
      executionEnvironmentId: this.binding.executionEnvironmentId,
      backendConversationId: this.binding.backendConversationId,
      workspaceId: this.#workspaceId,
      canonicalWorkspacePath: this.#canonicalWorkspacePath,
      opaqueBindingDetail: this.#opaqueBindingDetail,
      runtimeLeaseId: this.#managedTuiRuntimeLeaseId,
    };
  }

  #historyCursor(before: number): string {
    return `codex-history:${this.#historyNonce}:${before}`;
  }

  #parseHistoryCursor(cursor: string): number {
    const match = /^codex-history:([0-9a-f-]{36}):(\d+)$/u.exec(cursor);
    const before = match ? Number(match[2]) : Number.NaN;
    if (
      !match ||
      match[1] !== this.#historyNonce ||
      !Number.isSafeInteger(before) ||
      before <= 0 ||
      !this.#nativeThread ||
      before > this.#nativeThread.turns.length
    ) {
      throw codexError(
        "rejected",
        "The Codex history cursor is invalid or stale.",
        "codex_history_cursor_invalid",
      );
    }
    return before;
  }

  #ownsServerRequestRoute(route: CodexServerRequestRoute): boolean {
    if (
      this.#policyHistory ||
      route.nativeThreadId !== this.binding.backendConversationId ||
      !this.#nativeThread
    ) {
      return false;
    }
    if (!route.nativeTurnId) {
      if (!route.nativeCallId) return route.nativeItemId === undefined;
      const activeTurnId = activeNativeTurnId(this.#nativeThread);
      return Boolean(
        activeTurnId &&
        this.#nativeThread.turns.some(
          ({ id, status }) => id === activeTurnId && status === "inProgress",
        ),
      );
    }
    const turn = this.#nativeThread.turns.find(
      ({ id }) => id === route.nativeTurnId,
    );
    if (
      !turn ||
      turn.status !== "inProgress" ||
      activeNativeTurnId(this.#nativeThread) !== turn.id
    ) {
      return false;
    }
    // Permission requests may arrive before the corresponding item-started
    // notification, and requests raised by a nested custom tool can reference
    // an item that is not represented in the stable thread projection. The
    // generation-qualified exclusive thread lease plus the one current active
    // turn are the authorization boundary; an observed item is only eventual
    // presentation state and cannot be required for routing.
    return true;
  }

  #assertOpen(): void {
    if (this.#closing || this.#closed) throw conversationClosed();
  }

  #publishPendingMcpStartupNotices(): void {
    const lifecycle = this.#client.lifecycleSnapshot();
    const pending = [...this.#pendingMcpStartupNotices.values()];
    this.#pendingMcpStartupNotices.clear();
    if (this.#closing || this.#closed || lifecycle.state !== "ready" ||
        lifecycle.generation !== this.#establishedGeneration) return;
    for (const { generation, event } of pending) {
      if (generation === lifecycle.generation) this.#emit(event);
    }
  }

  #reportError(error: unknown): void {
    try {
      this.#onError(error);
    } catch {
      // Diagnostics never affect projection delivery.
    }
  }
}

function assertCompleteLegacyResume(response: CodexThreadResumeResponse): void {
  if (
    response.initialTurnsPage != null ||
    response.turnsBackwardsCursor != null ||
    response.itemsBackwardsCursor != null
  ) {
    throw codexError(
      "incompatible_protocol",
      "Codex returned paginated history that cannot be projected completely.",
      "codex_history_incomplete",
    );
  }
}

function historyPage(
  snapshot: BackendConversationSnapshot,
  turnIds: readonly string[],
  previousCursor: string | undefined,
): BackendHistoryPage {
  const turnsById = Object.fromEntries(
    turnIds.map((turnId) => [turnId, snapshot.turnsById[turnId]!]),
  );
  const itemIds = turnIds.flatMap(
    (turnId) => turnsById[turnId]!.orderedBackendItemIds,
  );
  return backendHistoryPageSchema.parse({
    orderedBackendTurnIds: turnIds,
    turnsById,
    itemsById: Object.fromEntries(
      itemIds.map((itemId) => [itemId, snapshot.itemsById[itemId]!]),
    ),
    ...(previousCursor ? { previousCursor } : {}),
  });
}

export function projectCodexThreadHistory(
  thread: CodexThread,
  correlationScope: CodexSubmissionCorrelationScope,
  streamingNativeItems: CodexStreamingNativeItems,
  generatedImages: import("./codex-history-projector.js").CodexGeneratedImageProjectionContext,
  itemTimestamps: CodexHistoryItemTimestamps = new Map(),
  subagentCreationSettings: CodexSubagentCreationSettings = new Map(),
) {
  try {
    return projectCodexHistory(
      thread,
      correlationScope,
      streamingNativeItems,
      generatedImages,
      itemTimestamps,
      subagentCreationSettings,
    );
  } catch (error) {
    throw mapCodexHistoryProjectionError(error);
  }
}

export function mapCodexHistoryProjectionError(error: unknown): unknown {
  if (!(error instanceof CodexHistoryProjectionError)) return error;
  if (error.code === "codex_message_payload_too_large") {
    return codexError(
      "incompatible_protocol",
      "Codex returned conversation content that exceeds the supported message size.",
      error.code,
      false,
      error,
    );
  }
  if (error.code === "history_too_large") {
    return codexError(
      "unavailable",
      "This Codex thread is too large to display safely.",
      "history_too_large",
      false,
      error,
    );
  }
  return codexError(
    "incompatible_protocol",
    "Codex returned incomplete or invalid thread history.",
    error.code,
    false,
    error,
  );
}

function copyStreamingNativeItems(
  source: CodexStreamingNativeItems,
): Map<string, Set<string>> {
  return new Map(
    [...source].map(([turnId, itemIds]) => [turnId, new Set(itemIds)]),
  );
}

function inferStreamingNativeItems(
  thread: CodexThread,
): Map<string, Set<string>> {
  const activeTurn = thread.turns.at(-1);
  if (activeTurn?.status !== "inProgress") return new Map();
  const lastItem = activeTurn.items.at(-1);
  if (
    lastItem?.type !== "agentMessage" &&
    lastItem?.type !== "plan" &&
    lastItem?.type !== "reasoning"
  ) {
    return new Map();
  }
  // Native history has no lifecycle field for delta-bearing text items. On
  // attach, the last such item of an active turn is the only truthful live
  // candidate until item/completed supplies the terminal boundary. Persist
  // this inference when the projection installs so unrelated notifications
  // cannot prematurely make the item terminal.
  return new Map([[activeTurn.id, new Set([lastItem.id])]]);
}

function inferLiveProjectionItems(
  thread: CodexThread,
): Map<string, Set<string>> {
  const inferred = inferStreamingNativeItems(thread);
  const activeTurn = thread.turns.at(-1);
  if (activeTurn?.status !== "inProgress") return inferred;
  for (const item of activeTurn.items) {
    if (
      supportsLiveProjection(item) &&
      "status" in item &&
      item.status === "inProgress"
    ) {
      const items = inferred.get(activeTurn.id) ?? new Set<string>();
      items.add(item.id);
      inferred.set(activeTurn.id, items);
    }
  }
  return inferred;
}

function liveProjectionSeeds(
  thread: CodexThread,
  projection: CodexHistoryProjection,
  streamingNativeItems: CodexStreamingNativeItems,
): readonly CodexLiveProjectionSeed[] {
  const seeds: CodexLiveProjectionSeed[] = [];
  for (const turn of thread.turns) {
    const liveIds = streamingNativeItems.get(turn.id);
    if (!liveIds) continue;
    for (const item of turn.items) {
      if (!liveIds.has(item.id) || !supportsLiveProjection(item)) continue;
      const coordinate = projection.projectedItemByNativeCoordinate.get(
        codexNativeItemCoordinate(turn.id, item.id),
      );
      if (!coordinate || coordinate.itemType !== item.type) continue;
      seeds.push({ item, coordinate });
    }
  }
  return seeds;
}

function supportsLiveProjection(item: CodexThreadItem): boolean {
  return (
    item.type === "agentMessage" ||
    item.type === "plan" ||
    item.type === "commandExecution" ||
    item.type === "reasoning" ||
    item.type === "fileChange" ||
    item.type === "mcpToolCall"
  );
}

function materializeLiveThread(
  settled: CodexThread,
  liveItems: readonly CodexLiveProjectionFlushItem[],
): CodexThread {
  if (liveItems.length === 0) return settled;
  const replacements = new Map(
    liveItems.map(({ nativeTurnId, nativeItemId, item }) => [
      codexNativeItemCoordinate(nativeTurnId, nativeItemId),
      item,
    ]),
  );
  return {
    ...settled,
    turns: settled.turns.map((turn) => ({
      ...turn,
      items: turn.items.map(
        (item) =>
          replacements.get(codexNativeItemCoordinate(turn.id, item.id)) ?? item,
      ),
    })),
  };
}

export function normalizeCodexTurnStatuses(thread: CodexThread): CodexThread {
  const inProgressIndexes = thread.turns.flatMap((turn, index) =>
    turn.status === "inProgress" ? [index] : [],
  );
  if (inProgressIndexes.length === 0) return thread;
  const staleIndexes =
    thread.status.type === "active" &&
    thread.turns.at(-1)?.status === "inProgress"
      ? inProgressIndexes.slice(0, -1)
      : inProgressIndexes;
  if (staleIndexes.length === 0) return thread;

  const stale = new Set(staleIndexes);
  return {
    ...thread,
    turns: thread.turns.map((turn, index) =>
      stale.has(index) ? { ...turn, status: "interrupted" as const } : turn,
    ),
  };
}

function activeNativeTurnId(thread: CodexThread): string | undefined {
  if (thread.status.type !== "active") return undefined;
  const active = thread.turns.filter(({ status }) => status === "inProgress");
  return active.length === 1 ? active[0]!.id : undefined;
}

function isFailureFencedTranscriptNotification(method: string): boolean {
  return (
    method === "thread/status/changed" ||
    method === "thread/compacted" ||
    method === "error" ||
    method.startsWith("turn/") ||
    method.startsWith("item/")
  );
}

function failInProgressNativeItem(item: CodexThreadItem): CodexThreadItem {
  switch (item.type) {
    case "commandExecution":
    case "fileChange":
    case "mcpToolCall":
    case "dynamicToolCall":
    case "collabAgentToolCall":
      return item.status === "inProgress"
        ? { ...item, status: "failed" }
        : item;
    case "imageGeneration":
      return item.status === "in_progress"
        ? { ...item, status: "failed" }
        : item;
    default:
      return item;
  }
}

function materializeAcceptedTurn(
  turn: CodexThread["turns"][number],
): CodexThread["turns"][number] {
  if (turn.itemsView === "full") return turn;
  if (
    turn.itemsView === "notLoaded" &&
    turn.status === "inProgress" &&
    turn.items.length === 0
  ) {
    // Stable 0.153.0 acknowledges turn/start with an identity-only turn.
    // Subsequent notifications supply its items; the acceptance receipt itself
    // is sufficient to install an empty live turn without inventing native
    // item identities or issuing another mutation.
    return { ...turn, itemsView: "full" };
  }
  throw codexError(
    "incompatible_protocol",
    "Codex acknowledged a turn with an unsupported partial item view.",
    "codex_started_turn_partial",
    false,
    undefined,
    true,
  );
}

function materializeNotificationTurn(
  current: CodexThread["turns"][number] | undefined,
  turn: CodexThread["turns"][number],
  method: "turn/started" | "turn/completed",
  streamingItemIds: ReadonlySet<string>,
): CodexThread["turns"][number] | undefined {
  if (method === "turn/completed" && current) {
    if (turn.itemsView !== "full") {
      // A terminal summary proves turn status but not retention of provisional
      // output. It is safe to close over the live cut only after every
      // streaming item received its own item/completed evidence.
      return streamingItemIds.size === 0
        ? { ...turn, items: current.items, itemsView: "full" }
        : undefined;
    }
    const terminalItems = turn.items;
    const terminalById = new Map(terminalItems.map((item) => [item.id, item]));
    if (
      current.items.some((item) => {
        const terminal = terminalById.get(item.id);
        return !terminal || terminal.type !== item.type;
      })
    ) {
      // A full terminal view explicitly omitted a live item. Incremental
      // projection has no item-removal event, so require a true authoritative
      // replacement rather than fabricating retention.
      return undefined;
    }
    const liveIds = new Set(current.items.map((item) => item.id));
    let sawNewItem = false;
    for (const terminalItem of terminalItems) {
      if (!liveIds.has(terminalItem.id)) {
        sawNewItem = true;
      } else if (sawNewItem) {
        // Unknown terminal items are representable only as a pure tail
        // extension. An interleaved item would either reorder existing
        // normalized identities or guess at a provider ID rewrite.
        return undefined;
      }
    }
    // Item order is established by the live lifecycle. Completion may rewrite
    // payloads, reorder its full view, or omit provisional items; none of those
    // may renumber already-published normalized identities. Apply terminal
    // payloads in-place and append only genuinely new terminal items.
    const items = [
      ...current.items.map((item) => terminalById.get(item.id) ?? item),
      ...terminalItems.filter((item) => !liveIds.has(item.id)),
    ];
    return { ...turn, items, itemsView: "full" };
  }
  if (turn.itemsView === "full") return turn;
  if (
    method === "turn/started" &&
    turn.itemsView === "notLoaded" &&
    turn.status === "inProgress" &&
    turn.items.length === 0
  ) {
    return current
      ? {
          ...turn,
          items: current.items,
          itemsView: "full",
        }
      : { ...turn, itemsView: "full" };
  }
  return undefined;
}

function replaceById<Item extends { readonly id: string }>(
  items: readonly Item[],
  replacement: Item,
): Item[] {
  const index = items.findIndex(({ id }) => id === replacement.id);
  if (index < 0) return [...items, replacement];
  return items.map((item, itemIndex) =>
    itemIndex === index ? replacement : item,
  );
}

function replaceNativeTurnItem(
  thread: CodexThread,
  turnId: string,
  item: CodexThread["turns"][number]["items"][number],
): CodexThread | undefined {
  const turn = thread.turns.find(({ id }) => id === turnId);
  if (!turn) return undefined;
  return {
    ...thread,
    turns: replaceById(thread.turns, {
      ...turn,
      items: replaceById(turn.items, item),
    }),
  };
}

function notificationThreadId(params: unknown): string | undefined {
  if (typeof params !== "object" || params === null) {
    return undefined;
  }
  if ("threadId" in params && typeof params.threadId === "string") {
    return params.threadId;
  }
  if (
    "thread" in params &&
    typeof params.thread === "object" &&
    params.thread !== null &&
    "id" in params.thread &&
    typeof params.thread.id === "string"
  ) {
    return params.thread.id;
  }
  return undefined;
}

function isPaginatedTranscriptNotification(method: string): boolean {
  switch (method) {
    case "thread/tokenUsage/updated":
    case "thread/settings/updated":
    case "thread/goal/updated":
    case "thread/goal/cleared":
    case "mcpServer/startupStatus/updated":
    case "warning":
      return false;
    default:
      return true;
  }
}

function isCodexConversationAdvisoryNotification(method: string): method is
  "turn/moderationMetadata" | "model/verification" | "model/safetyBuffering/updated" | "thread/prediction/updated" | "thread/readState/changed" | "thread/section/changed" {
  // Exact ignored_informational dispositions in the Codex adoption inventory.
  return method === "turn/moderationMetadata" ||
    method === "model/verification" ||
    method === "model/safetyBuffering/updated" ||
    method === "thread/prediction/updated" ||
    method === "thread/readState/changed" ||
    method === "thread/section/changed";
}

function mayCompleteGeneratedImage(
  notification: Parameters<CodexNotificationListener>[0],
): boolean {
  if (isCodexRpcUndecodableNotification(notification)) return false;
  if (notification.method === "item/completed") {
    const params = notification.params as {
      readonly item?: { readonly type?: unknown };
    };
    return params.item?.type === "imageGeneration";
  }
  if (notification.method === "turn/completed") {
    const params = notification.params as {
      readonly turn?: {
        readonly items?: readonly { readonly type?: unknown }[];
      };
    };
    return (
      params.turn?.items?.some(({ type }) => type === "imageGeneration") ===
      true
    );
  }
  return false;
}

export function verifiedCodexProjectionBytes(
  projection: Pick<
    CodexHistoryProjection,
    "snapshot" | "serializedSnapshotBytes"
  >,
): number {
  const actualBytes = serializedUtf8Bytes(projection.snapshot);
  if (actualBytes !== projection.serializedSnapshotBytes) {
    throw codexError(
      "incompatible_protocol",
      "The Codex projection byte receipt did not match its snapshot.",
      "codex_projection_byte_ledger_drift",
      false,
      undefined,
      true,
    );
  }
  return actualBytes;
}

function serializedRecordAdditionBytes(
  key: string,
  value: unknown,
  recordAlreadyHasEntries: boolean,
): number {
  return (
    serializedUtf8Bytes({ [key]: value }) -
    serializedUtf8Bytes({}) +
    (recordAlreadyHasEntries ? 1 : 0)
  );
}

function endsWithExactIds(
  complete: readonly string[],
  suffix: readonly string[],
): boolean {
  if (suffix.length > complete.length) return false;
  const offset = complete.length - suffix.length;
  return suffix.every((value, index) => complete[offset + index] === value);
}

function sameLiveSliceIdentity(
  previous: BackendConversationSnapshot["itemsById"][string],
  next: BackendConversationSnapshot["itemsById"][string],
  itemType: CodexThreadItem["type"],
): boolean {
  if (
    previous.backendItemId !== next.backendItemId ||
    previous.backendTurnId !== next.backendTurnId ||
    previous.semanticKind !== next.semanticKind ||
    previous.sourceOrder !== next.sourceOrder ||
    previous.startedAt !== next.startedAt
  ) {
    return false;
  }
  if (itemType !== "fileChange") return true;
  if (
    previous.semanticKind !== "file_change" ||
    next.semanticKind !== "file_change"
  ) {
    return previous.semanticKind === next.semanticKind;
  }
  return (
    previous.operation === next.operation &&
    JSON.stringify(previous.path) === JSON.stringify(next.path) &&
    JSON.stringify(previous.destinationPath) ===
      JSON.stringify(next.destinationPath)
  );
}

function lifecycleRunState(
  lifecycle: CodexClientLifecycleSnapshot,
): "disconnected" | "reconciling" | undefined {
  switch (lifecycle.state) {
    case "starting":
    case "reconciling":
      return "reconciling";
    case "unavailable":
    case "circuit_open":
    case "closing":
    case "closed":
      return "disconnected";
    case "ready":
      return undefined;
  }
}

function isUnmaterializedThreadError(
  error: unknown,
): error is CodexRpcRemoteError {
  return (
    error instanceof CodexRpcRemoteError &&
    /(?:not materialized yet|no rollout found)/iu.test(error.message)
  );
}

function isMissingPaginatedSourceRolloutError(
  error: unknown,
  thread: CodexThread,
): error is CodexRpcRemoteError {
  return (
    error instanceof CodexRpcRemoteError &&
    error.code === -32600 &&
    error.message ===
      `invalid paginated history lineage for ${thread.id}: missing source rollout` &&
    isEmptyPaginatedRoot(thread)
  );
}

function isExecutionPolicyRejected(error: unknown): error is BackendError {
  return error instanceof BackendError &&
    (error.backendCode === "codex_execution_policy_rejected" || error.backendCode === "model_policy_rejected");
}

/**
 * Resident replay receipts are bounded. Only a settled acceptance may leave
 * the cache; an unknown outcome or a Steer awaiting materialization stays.
 */
function settledCodexSubmission(receipt: {
  readonly state: "accepted" | "outcome_unknown";
}): boolean {
  return receipt.state === "accepted";
}

/**
 * A Steer receipt is settled once it is accepted, or once it is pending
 * materialization on a turn that is no longer the active one. Codex usually
 * answers pending, and the dispatcher reconciles through the driver rather
 * than replaying here, so waiting for acceptance alone would keep most Steer
 * receipts forever. A replay after eviction fails closed with
 * `codex_steer_target_changed` before sending. An unknown outcome, or a Steer
 * pending on the running turn, stays.
 */
function settledCodexSteer(
  receipt:
    | { readonly state: "outcome_unknown" }
    | { readonly state: "accepted"; readonly result: SteerTurnResult },
  thread: CodexThread | undefined,
): boolean {
  if (receipt.state !== "accepted") return false;
  if (receipt.result.status === "accepted") return true;
  if (!thread) return false;
  if (thread.status.type !== "active") return true;
  const activeTurnId = activeNativeTurnId(thread);
  return (
    activeTurnId !== undefined &&
    codexBackendTurnId(thread.id, activeTurnId) !== receipt.result.backendTurnId
  );
}

function sameSubmissionSource(
  left: SubmitTurnInput["source"],
  right: SubmitTurnInput["source"],
): boolean {
  return (
    left.kind === right.kind &&
    (left.kind === "user" ||
      (right.kind === "automation" &&
        left.automationId === right.automationId &&
        left.automationRunId === right.automationRunId))
  );
}

function collectCompactionMarkerKeys(thread: CodexThread): ReadonlySet<string> {
  const markers = new Set<string>();
  for (const turn of thread.turns) {
    for (const item of turn.items) {
      if (item.type === "contextCompaction") {
        markers.add(`${turn.id}:${item.id}`);
      }
    }
  }
  return markers;
}

function hasPositiveCompactionSettlement(
  thread: CodexThread,
  pending: {
    readonly existingCompactionMarkers: ReadonlySet<string>;
    readonly existingTurnIds: ReadonlySet<string>;
    readonly disqualifiedTurnIds: Set<string>;
    observedCompactionTurnId: string | undefined;
    ambiguousSettlement: boolean;
  },
): boolean {
  for (const turn of thread.turns) {
    if (pending.existingTurnIds.has(turn.id)) {
      continue;
    }
    if (turn.items.some((item) => item.type !== "contextCompaction")) {
      pending.disqualifiedTurnIds.add(turn.id);
      if (pending.observedCompactionTurnId === turn.id) {
        pending.observedCompactionTurnId = undefined;
      }
      continue;
    }
    if (pending.disqualifiedTurnIds.has(turn.id)) {
      continue;
    }
    const hasNewCompactionMarker = turn.items.some(
      (item) =>
        item.type === "contextCompaction" &&
        !pending.existingCompactionMarkers.has(`${turn.id}:${item.id}`),
    );
    if (turn.status === "inProgress") {
      // Pre-sampling auto-compaction can emit contextCompaction before the
      // incoming userMessage is recorded; keep as candidate evidence until
      // the turn terminates and its full items can be attributed.
      if (hasNewCompactionMarker) {
        pending.observedCompactionTurnId = turn.id;
      }
      continue;
    }
    if (hasNewCompactionMarker) {
      return true;
    }
    if (
      turn.items.length === 0 &&
      (thread.status.type === "idle" ||
        thread.status.type === "systemError") &&
      (turn.status === "interrupted" || turn.status === "failed")
    ) {
      pending.ambiguousSettlement = true;
    }
  }
  return false;
}
