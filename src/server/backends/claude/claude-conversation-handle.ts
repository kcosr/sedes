import type { ClaudeAccountUsageSource } from "./claude-account-usage-source.js";
import { ClaudeUsageAccounting } from "./claude-usage-accounting.js";
import { assertClaudeCompactReceiptScope, ClaudeRuntimeCompactError, type ClaudeCompactUsageReceipt, type ClaudeRuntimeCompactDisposition,
  type ClaudeRuntimeCompactResult } from "./claude-compact-operation.js";
import { ClaudeContextUsageTracker } from "./claude-context-usage.js";
import type { UsageSink } from "../../usage/contracts.js";
import { turnFailure } from "../turn-failure.js";
import type { ResolvedEnvironmentVariables } from "../../environment-variables/runtime-environment.js";
import { claudeMessageHasVisibleExternalOrigin, claudeMessageIsChildOwned, usesClaudeProgressUpdates } from "./claude-message-scope.js";
import { ClaudeBackgroundReplies, type ClaudeConsumedBackgroundRun } from "./claude-background-replies.js";
import { ClaudeBackgroundActivity } from "./claude-background-activity.js";
import {
  claudeCommandLifecycle,
  claudeResultIsNotificationDrain,
  claudeResultIsUnrelated,
  claudeResultUserMessageIds,
} from "./claude-result-lifecycle.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type {
  EffortLevel,
  PermissionMode,
  SDKMessage,
  SDKResultMessage,
  SDKStartupFailureReason,
  SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  BackendCapabilityDocument,
  BackendConversationEvent,
  BackendConversationSnapshot,
  BackendProviderStartedReply,
  BackendItem,
  BackendTurn,
  SequencedBackendEvent,
} from "../../../shared/protocol/backend.js";
import {
  hasDeliverableComposerInput,
  usageSnapshotSchema,
  type UsageSnapshot,
} from "../../../shared/protocol/conversation.js";
import { MAXIMUM_MESSAGE_ITEM_BYTES } from "../../../shared/protocol/payload.js";
import type { RequestScope } from "../../identity/identity-provider.js";
import {
  boundDisplayText,
  boundText,
} from "../../conversations/payload-policy.js";
import type {
  BackendActionResult,
  BackendEventListener,
  BackendHistoryPage,
  BackendMutationReconciliation,
  ConversationBinding,
  ConversationHandle,
  EstablishedBackendProjection,
  EstablishProjectionInput,
  HistoryPageInput,
  InteractionResponseInput,
  InterruptConversationInput,
  ConversationControl,
  RegisteredBackendActionInput,
  SteerTurnInput,
  SteerTurnResult,
  SubmitTurnInput,
  SubmitTurnResult,
  Unsubscribe,
} from "../contracts.js";
import { BackendError } from "../contracts.js";
import { ClaudeInterruptOperations, assertClaudeInterruptTime } from "./claude-interrupt-operation.js";
import { claudeContextExcerptEnvelope } from "./claude-context-excerpts.js";
import {
  assertClaudeHistorySession,
  assertClaudeMessageItemPayload,
  CLAUDE_PROCESS_LOST_REASON,
  ClaudeHistoryProjectionError,
  projectClaudeHistoryPageAtIndex,
  locateClaudeHistoryTurn,
  projectClaudeLatestSnapshot,
  projectClaudeArchiveCompletions,
  type ClaudeHistoryAuthentication,
  type ClaudeHistoryProjection,
} from "./claude-history-projector.js";
import { ClaudeInteractionBridge } from "./claude-interaction-bridge.js";
import type {
  ClaudeRuntimeClient,
  ClaudeRuntimeSession,
} from "./claude-runtime-client.js";
import type { ClaudeRuntimeVersionAssessment } from "./claude-release-guard.js";
import type { ClaudeForkBoundaryAuthentication } from "./claude-fork-context-boundary.js";
import { claudeAttachmentEnvelope } from "./claude-attachment-manifest.js";
import { claudeSubmissionContent } from "./claude-native-images.js";
import type {
  ClaudeExecutionSettingsTuple,
  ClaudeTerminalStatus,
  ClaudeThreadRepository,
} from "./claude-thread-repository.js";
import type { AgentToolCliAvailability } from "../module.js";
import type { AgentToolPresentationMode } from "../../../shared/protocol/conversation.js";
import type { CompiledBackendModelPolicy } from "../model-policy.js";
import {
  claudeAgentToolCliEnvironment,
  claudeAgentToolMcpServer,
} from "./claude-agent-tool-cli-environment.js";
import {
  claudePermissionPolicyDefault,
  isClaudePermissionMode,
  isClaudePermissionModeAllowed,
  type ClaudePermissionMode,
  type ClaudePermissionPolicy,
} from "./claude-permission-policy.js";
import { findClaudeSafeSkill } from "./claude-skills.js";
import { ClaudeOperationalNoticeProjector } from "./claude-operational-notices.js";
import type { OutputArtifactPublisher } from "../../output-artifacts/contracts.js";
import {
  CLAUDE_VIEWED_IMAGE_INLINE_BUDGET,
  ClaudeViewedImagePublications,
  type ClaudeViewedImageCandidate,
} from "./claude-viewed-images.js";
import { isRecord } from "../../../shared/json-guards.js";

const MAXIMUM_EVENT_JOURNAL = 256;
const MAXIMUM_ACKNOWLEDGEMENT_WAIT_MS = 30_000;
const MAXIMUM_SUBMISSION_HISTORY_READ_MS = 5_000;
const MAXIMUM_REPLAY_RECORDS = 1_024;
const MAXIMUM_COMPACT_RECOVERY_WAIT_MS = 10 * 60_000;
/** A Stop Claude acknowledged but never settled with a result ends after this. */
/** Once Claude reports idle, a result it already emitted has this long to land. */
const CLAUDE_HANDLE_HISTORY_CURSOR_PREFIX = "claude-handle-history:v1:";
const EFFORTS = new Set<EffortLevel>(["low", "medium", "high", "xhigh", "max"]);

type SequencedSubscriber = {
  readonly after: number;
  readonly listener: BackendEventListener;
};

/** A live turn Claude started itself (task notification, peer hand-back). */
type ProviderTurn = {
  /** Position in native messages where the live turn began, when observed. */
  startIndex?: number;
  /** Anthropic ID of its first response, known from the first frame. */
  messageId?: string;
  /** Private live boundary marker opening its own normalized turn. */
  boundaryUuid?: string;
  /** An external meta input already supplies this turn's visible boundary. */
  inputUuids?: ReadonlyMap<string, true>;
  /** False while its output extends the settled previous turn. */
  ownsTurn: boolean;
  /** A complete response was appended to native messages. */
  responded?: true;
  /** A gap, non-parent frame or input stamp invalidated native wake provenance. */
  replyEvidenceLost?: true;
};

/**
 * A compaction observed live. Provider history places the rows it preserved
 * after its summary, where the model sees them (`anchor` is the summary).
 */
type LiveCompaction = {
  readonly anchorUuid?: string;
  readonly preservedUuids?: ReadonlySet<string>;
  readonly preservedHeadUuid?: string;
};

type PendingSubmission = {
  readonly steering: boolean;
  readonly reconciliationToken: string;
  readonly fingerprint: string;
  readonly nativeText: string;
  readonly result: SubmitTurnResult;
  readonly promise: Promise<void>;
  readonly accept: () => void;
  readonly reject: (error: unknown) => void;
  accepted: boolean;
  /** The owner acknowledged enqueue. A registered observer alone is not proof. */
  admitted?: true;
  /** Claude dequeued it into a turn; a later `cancelled` ends that turn. */
  started?: true;
  admissionError?: BackendError;
  observationEnded?: boolean;
};

type ManualCompaction = {
  readonly instructions: string | undefined;
  readonly promise: Promise<BackendActionResult>;
  accepted: boolean;
  notApplied?: true;
  result?: ClaudeRuntimeCompactResult;
  failureNativeResult?: ClaudeCompactUsageReceipt;
  observation?: Promise<BackendMutationReconciliation>;
  historyReload?: Promise<void>;
  noticePublished?: true;
  submitted?: true;
  stopRequested?: true;
};

export interface ClaudePermissionModeEvidence {
  readonly generation: number;
  readonly mode: PermissionMode;
  readonly source: "init" | "setter" | "status";
}

export interface ClaudeModelEvidence {
  readonly generation: number;
  readonly model: string;
  readonly source: "init" | "setter";
}

export interface ClaudeEffortEvidence {
  readonly generation: number;
  readonly effort: EffortLevel | null;
  readonly source: "setter";
}

export interface ClaudeConversationHandleInput {
  readonly usage: UsageSink;
  readonly accountUsage?: Pick<ClaudeAccountUsageSource, "retain">;
  readonly nativeNamespace: string;
  readonly binding: ConversationBinding;
  readonly canonicalWorkspacePath: string;
  readonly workspaceId: string;
  readonly opaqueBindingDetail: string;
  readonly runtimeClient: ClaudeRuntimeClient;
  readonly archiveRecovery?: import("./claude-runtime-client.js").ClaudeArchiveRecoveryCut;
  readonly executablePath: string;
  readonly initializationTimeoutMs: number;
  readonly settings: ClaudeThreadRepository;
  readonly permissionPolicy: ClaudePermissionPolicy;
  readonly modelPolicy: CompiledBackendModelPolicy;
  readonly attachmentProvenanceKey: Uint8Array;
  /** Publishes the in-band images Claude's reads return. */
  readonly outputArtifacts: OutputArtifactPublisher;
  readonly agentToolCli?: AgentToolCliAvailability;
  readonly agentToolCliMode?: AgentToolPresentationMode;
  /** Native presentation: `sourceCapability` is then bound to MCP. */
  readonly agentToolMcpMode?: AgentToolPresentationMode;
  readonly sourceCapability?: string;
  readonly executionEnvironment?: ResolvedEnvironmentVariables;
  readonly childEnvironment: Readonly<Record<string, string | undefined>>;
  readonly onVersionAssessment?: (
    assessment: ClaudeRuntimeVersionAssessment,
  ) => void;
  readonly onVersionAssessmentFailed?: () => void;
  readonly forkBoundaryAuthentication: ClaudeForkBoundaryAuthentication;
  readonly loadInitialMessages: () => Promise<readonly SessionMessage[]>;
  readonly onControlReady?: (control: ConversationControl) => void;
  readonly launch?: "new" | "resume";
  readonly resumeSession?: boolean;
  readonly title?: string;
  readonly queryGeneration: number;
  /** Omit only for a fenced no-input import or policy-recovery attach. */
  readonly permissionMode?: ClaudePermissionMode;
  /** Enables, but does not select, bypassPermissions for this query. */
  readonly allowDangerouslySkipPermissions?: true;
  readonly onPermissionModeEvidence?: (
    evidence: ClaudePermissionModeEvidence,
  ) => void;
  readonly onModelEvidence?: (evidence: ClaudeModelEvidence) => void;
  readonly onEffortEvidence?: (evidence: ClaudeEffortEvidence) => void;
  readonly onEffectiveAxisUnknown?: (
    generation: number,
    axis: "model" | "effort" | "permission",
  ) => void;
  readonly onQueryGenerationLost?: (generation: number) => void;
  readonly releaseSession: () => void;
  /** Exact managed endpoint lifecycle hold, when the query runs remotely. */
  readonly releaseAgentToolCli?: () => void;
  readonly agentToolCliClosed?: Promise<unknown>;
  readonly now?: () => number;
  readonly onError?: (error: unknown) => void;
}

/** One attached Sedes conversation over one warm official Agent SDK query. */
export class ClaudeConversationHandle implements ConversationHandle {
  readonly supportsSettledConversationSteer = true;
  readonly supportsProviderStartedReplies = true;
  readonly #backgroundReplies: ClaudeBackgroundReplies;
  #replyObservationGeneration = 0;
  readonly automaticEviction = "requires_quiescence" as const;
  readonly #usageAccounting: ClaudeUsageAccounting | undefined;
  readonly #usageTurnByMessageUuid = new Map<string, string>();
  readonly #usageTurnByInputUuid = new Map<string, string>();
  #inheritedUsage: ClaudeHistoryProjection["inheritedUsage"];
  readonly #forkOmittedTaskNotifications: ReadonlySet<string>;
  readonly binding: ConversationBinding;
  readonly #canonicalWorkspacePath: string;
  readonly #workspaceId: string;
  readonly #opaqueBindingDetail: string;
  readonly #runtimeClient: ClaudeRuntimeClient;
  readonly #settings: ClaudeThreadRepository;
  readonly #permissionPolicy: ClaudePermissionPolicy;
  readonly #modelPolicy: CompiledBackendModelPolicy;
  readonly #attachmentProvenanceKey: Uint8Array;
  readonly #childEnvironment: Readonly<Record<string, string | undefined>>;
  readonly #forkBoundaryAuthentication: ClaudeForkBoundaryAuthentication;
  readonly #scope: RequestScope;
  readonly #session: ClaudeRuntimeSession;
  readonly #archiveMaintenance: boolean;
  readonly #archiveResultTurns = new Set<string>();
  #settlingArchiveEvent = false;
  readonly #interactions: ClaudeInteractionBridge;
  readonly #operationalNotices: ClaudeOperationalNoticeProjector;
  /** This attachment's published and failed read images, by publication key. */
  readonly #viewedImages: ClaudeViewedImagePublications;
  #viewedImagesPublished = false;
  readonly #backgroundActivity = new ClaudeBackgroundActivity();
  readonly #releaseSession: () => void;
  readonly #releaseAgentToolCli: () => void;
  readonly #now: () => number;
  readonly #onError: (error: unknown) => void;
  #terminalResultRevision = 0;
  readonly #onPermissionModeEvidence: (
    evidence: ClaudePermissionModeEvidence,
  ) => void;
  readonly #onModelEvidence: (evidence: ClaudeModelEvidence) => void;
  readonly #onEffortEvidence: (evidence: ClaudeEffortEvidence) => void;
  readonly #onEffectiveAxisUnknown: (
    generation: number,
    axis: "model" | "effort" | "permission",
  ) => void;
  readonly #onQueryGenerationLost: (generation: number) => void;
  readonly #listeners = new Set<(event: BackendConversationEvent) => void>();
  readonly #sequencedSubscribers = new Set<SequencedSubscriber>();
  readonly #journal: SequencedBackendEvent[] = [];
  #recoveryBaseline: ReadonlyMap<string, BackendTurn["status"]> | undefined;
  readonly #recoveredCompletionTurnIds = new Map<string, true>();
  readonly #messages: SessionMessage[];
  readonly #projectionMessages: SessionMessage[];
  readonly #submissions = new Map<string, PendingSubmission>();
  /** Inputs Claude withdrew with `cancelled` before starting them; they never ran. */
  readonly #withdrawnSubmissions = new Map<string, true>();
  /**
   * The native root of the turn Claude is running, in stream order: set when
   * an input starts a turn, cleared by the result that ends it. A steer Claude
   * starts meanwhile joins this turn; otherwise it starts one, or takes over a
   * turn Claude started itself. The persistent owner keeps its own.
   */
  #nativeTurnRoot: string | undefined;
  /** Steers Claude started since the last result, by the native turn root each joined. */
  readonly #steerStartsAwaitingResult = new Map<string, string>();
  readonly #interrupts = new ClaudeInterruptOperations<void>();
  #controlLifetime = new AbortController();
  #controlOwnerIdentity: string | undefined;
  readonly #renames = new Map<string, string>();
  readonly #compactions = new Map<string, ManualCompaction>();
  /** No-spend rejections retain identity without a promise or input text. */
  readonly #compactRejections = new Map<string, string>();
  #activeCompaction: string | undefined;
  readonly #partialItems = new Map<
    string,
    {
      readonly backendItemId: string;
      readonly backendTurnId: string;
      readonly messageId: string;
      readonly blockIndex: number;
      readonly semanticKind: "assistant_message" | "reasoning";
      readonly blockType: "text" | "thinking";
      readonly sourceOrder: number;
      waitingForUpdateText: boolean;
      text: string;
      dirty: boolean;
      lastEmittedAt: number | undefined;
    }
  >();
  #partialFlushTimer: ReturnType<typeof setTimeout> | undefined;
  #partialMessage: { id: string; nextSourceOrder: number } | undefined;
  readonly #startupSupersededMessageUuids = new Set<string>();
  /** Claude Code's reported session state, including work it started itself. */
  #providerState: "idle" | "running" | "requires_action" = "idle";
  /** Fork blocker code of the last capability document ("" for none). */
  #announcedForkBlocker: string | undefined;
  /** A reattached query's state is unknown until Claude reports it. */
  #providerStateReported = false;
  /**
   * Claude reports running while it handles this launch's startup message,
   * answers it with a result naming only that message, then reports idle.
   * Until then a running edge is not a turn Claude started. A reattached
   * query's startup message belongs to an earlier attachment.
   */
  #startupSettled = false;
  /** A live compact boundary; its summary is the next main-thread synthetic user row. */
  #liveCompaction: LiveCompaction | undefined;
  /** A live turn Claude started itself; it carries no Sedes input identity. */
  #providerTurn: ProviderTurn | undefined;
  /** A non-ambient task finished; its notification can start the next turn. */
  #taskNotificationPending = false;
  /** Tasks this query itself started; bounded, oldest first. */
  readonly #tasksStartedThisQuery = new Set<string>();
  /** Live boundary marker UUID to the provider turn's first message ID. */
  readonly #providerTurnBoundaries = new Map<string, string>();
  #projection: ClaudeHistoryProjection;
  #projectionTurnOffset = 0;
  #projectionUserMessageOrdinalBase = 0;
  #historyCursorNonce = randomBytes(16).toString("base64url");
  #usage: UsageSnapshot;
  readonly #contextUsage: ClaudeContextUsageTracker;
  #runState: BackendConversationSnapshot["runState"];
  #effectiveModel: string | undefined;
  #effectiveEffort: EffortLevel | null | undefined;
  #effectivePermissionMode: PermissionMode | undefined;
  readonly #sessionGeneration: number;
  #lastModelEvidence: string | undefined;
  #lastEffortEvidence: EffortLevel | null | undefined;
  readonly #ready: Promise<void>;
  readonly #hydrateInitial: () => Promise<void>;
  #hydration: Promise<void> | undefined;
  #initialProjectionReady = false;
  #nextSequence = 0;
  #projectionEpoch = 0;
  #projectionClaimed = false;
  #projectionInvalidated = false;
  #submissionReserved = false;
  #closed = false;
  #sessionReleased = false;
  #initialHistoryLoaded = false;
  #resolveInitialHistory!: () => void;
  readonly #initialHistory = new Promise<void>((resolve) => {
    this.#resolveInitialHistory = resolve;
  });
  #closePromise: Promise<void> | undefined;

  constructor(input: ClaudeConversationHandleInput) {
    this.#archiveMaintenance = input.archiveRecovery !== undefined;
    this.binding = input.binding;
    this.#usageAccounting = input.usage.enabled ? new ClaudeUsageAccounting({sink: input.usage, binding: input.binding, nativeNamespace: input.nativeNamespace,
      launch: input.launch ?? (input.resumeSession === true ? "resume" : "new")}) : undefined;
    this.#canonicalWorkspacePath = input.canonicalWorkspacePath;
    this.#workspaceId = input.workspaceId;
    this.#opaqueBindingDetail = input.opaqueBindingDetail;
    this.#runtimeClient = input.runtimeClient;
    this.#settings = input.settings;
    this.#permissionPolicy = input.permissionPolicy;
    this.#modelPolicy = input.modelPolicy;
    this.#attachmentProvenanceKey = new Uint8Array(
      input.attachmentProvenanceKey,
    );
    if (this.#attachmentProvenanceKey.byteLength !== 32) {
      throw new Error("claude_attachment_provenance_key_invalid");
    }
    this.#childEnvironment = input.childEnvironment;
    this.#forkBoundaryAuthentication = input.forkBoundaryAuthentication;
    this.#scope = {
      tenantId: input.binding.tenantId,
      principalId: input.binding.ownerPrincipalId,
    };
    this.#viewedImages = new ClaudeViewedImagePublications({
      outputArtifacts: input.outputArtifacts,
      scope: this.#scope,
      applicationThreadId: input.binding.applicationThreadId,
      onPublished: () => this.#showPublishedViewedImages(),
    });
    // A verified fork child's copied turns are inherited, not its own work.
    const forkChild = this.#settings.findForkChild(this.#scope, input.binding.applicationThreadId);
    if (forkChild && forkChild.nativeSessionId !== input.binding.backendConversationId) {
      throw new Error("claude_fork_child_session_mismatch");
    }
    this.#inheritedUsage = forkChild?.inheritedTurns.length
      ? { forkOperationId: forkChild.forkOperationId, turns: forkChild.inheritedTurns }
      : undefined;
    this.#forkOmittedTaskNotifications = forkChild?.omittedTaskNotificationUuids ?? new Set();
    this.#releaseSession = input.releaseSession;
    this.#releaseAgentToolCli = input.releaseAgentToolCli ?? (() => undefined);
    this.#now = input.now ?? Date.now;
    this.#backgroundReplies = new ClaudeBackgroundReplies(this.#now);
    this.#onError = input.onError ?? (() => undefined);
    this.#onPermissionModeEvidence =
      input.onPermissionModeEvidence ?? (() => undefined);
    this.#onModelEvidence = input.onModelEvidence ?? (() => undefined);
    this.#onEffortEvidence = input.onEffortEvidence ?? (() => undefined);
    this.#onEffectiveAxisUnknown =
      input.onEffectiveAxisUnknown ?? (() => undefined);
    this.#onQueryGenerationLost =
      input.onQueryGenerationLost ?? (() => undefined);
    if (
      !Number.isSafeInteger(input.queryGeneration) ||
      input.queryGeneration < 1
    ) {
      throw new Error("claude_query_generation_invalid");
    }
    this.#sessionGeneration = input.queryGeneration;
    this.#messages = [];
    this.#projectionMessages = [];
    this.#projection = this.#projectLatest(this.#messages);
    this.#usage = this.#projection.usage ?? {};
    this.#contextUsage = new ClaudeContextUsageTracker({
      read: signal => this.#session.contextUsage(signal),
      publish: context => {
        const { context: _previous, ...usage } = this.#usage;
        this.#usage = context ? { ...usage, context } : usage;
        this.#emit({ type: "usage_changed", usage: this.#usage });
      },
    });
    this.#runState = this.#projection.snapshot.runState;
    this.#operationalNotices = new ClaudeOperationalNoticeProjector(
      input.binding.backendConversationId,
    );
    this.#interactions = new ClaudeInteractionBridge({
      now: this.#now,
      emit: (event) => this.#emit(event),
    });
    const desired = this.#desiredSettings();
    const desiredModelSelectionAllowed =
      desired.model !== null &&
      modelEffortAllowed(this.#modelPolicy, desired.model, desired.effort);
    const desiredMode = desiredPermissionMode(desired);
    const suppliedMode = input.permissionMode;
    const initialPermissionMode =
      desiredMode &&
      isClaudePermissionModeAllowed(desiredMode, this.#permissionPolicy)
        ? desiredMode
        : suppliedMode &&
            isClaudePermissionModeAllowed(suppliedMode, this.#permissionPolicy)
          ? suppliedMode
          : claudePermissionPolicyDefault(this.#permissionPolicy);
    if (!initialPermissionMode) {
      throw unavailable(
        "Select an allowed Claude permission mode before attaching.",
        "claude_permission_mode_selection_required",
      );
    }
    if (input.agentToolMcpMode && input.agentToolCliMode) {
      throw new Error("claude_agent_tool_presentation_ambiguous");
    }
    const agentToolMcp = input.agentToolMcpMode
      ? claudeAgentToolMcpServer({
          availability: input.agentToolCli,
          applicationThreadId: input.binding.applicationThreadId,
          sourceCapability: input.sourceCapability,
          mode: input.agentToolMcpMode,
        })
      : undefined;
    // Native presentation still strips ambient Sedes variables from the query.
    const environment = claudeAgentToolCliEnvironment({
      availability: input.agentToolMcpMode ? undefined : input.agentToolCli,
      applicationThreadId: input.binding.applicationThreadId,
      sourceCapability: input.sourceCapability,
      mode: input.agentToolCliMode,
      parentEnvironment: input.childEnvironment,
    });
    const publishControl = () => {
      if (this.#closed || this.#projectionInvalidated) return;
      const generation = `claude:${this.binding.backendConversationId}:${this.#session.startupProbeUuid ?? this.#sessionGeneration}`;
      if (this.#controlOwnerIdentity === generation && !this.#controlLifetime.signal.aborted) return;
      this.#controlLifetime.abort();
      this.#controlLifetime = new AbortController();
      this.#controlOwnerIdentity = generation;
      const lifetime = this.#controlLifetime.signal;
      const startupProbeUuid = this.#session.startupProbeUuid;
      if (startupProbeUuid && input.accountUsage) {
        const release = input.accountUsage.retain({
          applicationThreadId: this.binding.applicationThreadId,
          sessionId: this.binding.backendConversationId,
          startupProbeUuid,
        });
        lifetime.addEventListener("abort", release, { once: true });
      }
      input.onControlReady?.({ generation, lifetime,
        interrupt: async value => {
          if (lifetime.aborted) throw unavailable("Claude control authority has ended.", "claude_control_closed");
          return this.interrupt(value);
        },
        reconcileInterrupt: value => this.reconcileInterrupt(value),
      });
    };
    this.#session = (input.archiveRecovery ?? input.runtimeClient).createSession({
      applicationThreadId: input.binding.applicationThreadId,
      executionEnvironment: input.executionEnvironment,
      executablePath: input.executablePath,
      initializationTimeoutMs: input.initializationTimeoutMs,
      sessionId: input.binding.backendConversationId,
      cwd: input.canonicalWorkspacePath,
      launch: input.launch ?? (input.resumeSession === true ? "resume" : "new"),
      ...(input.title ? { title: input.title } : {}),
      ...(desiredModelSelectionAllowed && desired.model
        ? { model: desired.model }
        : {}),
      ...(desiredModelSelectionAllowed && asEffort(desired.effort)
        ? { effort: asEffort(desired.effort) }
        : {}),
      permissionMode: initialPermissionMode,
      ...(input.allowDangerouslySkipPermissions
        ? { allowDangerouslySkipPermissions: true }
        : {}),
      canUseTool: this.#interactions.canUseTool,
      onPermissionResponseDelivered: (response) =>
        this.#interactions.permissionResponseDelivered(response),
      onPermissionResponseDeliveryFailed: (response) =>
        this.#interactions.permissionResponseDeliveryFailed(response),
      environment,
      ...(agentToolMcp ? { agentToolMcp } : {}),
      ...(input.onVersionAssessment
        ? { onVersionAssessment: input.onVersionAssessment }
        : {}),
      ...(input.onVersionAssessmentFailed
        ? { onVersionAssessmentFailed: input.onVersionAssessmentFailed }
        : {}),
      onMessage: async (message, evidence) => {
        if (evidence?.completionProvenance === "recovered") this.#loseReplyObservation();
        const generation = this.#replyObservationGeneration;
        // Retained remote output must follow native history hydration. Keep
        // delivery pending so the runtime only acknowledges applied output.
        if (this.#session.flushMessages) await this.#initialHistory;
        // Close unblocks the history gate so receivers can unwind. It never
        // proves a provider message was applied, before or during consumption.
        if (this.#closed || this.#projectionInvalidated) return false;
        this.#settlingArchiveEvent = evidence?.archiveOwnerEvent === true;
        this.#recoveryBaseline = evidence?.completionProvenance === "recovered" && (!this.#archiveMaintenance || this.#settlingArchiveEvent) ? this.#captureTurnStatuses() : undefined;
        try {
          if (evidence?.consumedTurnRootUuid && message.type === "user" && message.uuid) {
            // The persistent owner places a steer where Claude started it.
            const associated = this.#settings.associateSteerOperation(this.#scope, this.binding.applicationThreadId, message.uuid, evidence.consumedTurnRootUuid);
            const recorded = this.#settings.listSteerOperations(this.#scope, this.binding.applicationThreadId).get(message.uuid);
            if (typeof recorded === "string" && recorded !== evidence.consumedTurnRootUuid) {
              steerPlacementConflict({ misplaced: [message.uuid] });
            }
            rememberBounded(this.#steerStartsAwaitingResult, message.uuid, evidence.consumedTurnRootUuid);
            if (associated && this.#messages.some(({ uuid }) => uuid === message.uuid)) {
              const previous = this.#projection.snapshot;
              this.#refreshProjection(true);
              this.#emitProjectionDelta(previous, this.#projection.snapshot);
            }
          }
          this.#usageAccounting?.beginDelivery();
          const liveReplyEvidence = generation === this.#replyObservationGeneration && this.#initialHistoryLoaded &&
            evidence?.completionProvenance !== "recovered" && !evidence?.incompleteReplyObservation && !this.#archiveMaintenance &&
            "session_id" in message && message.session_id === this.binding.backendConversationId &&
            !("parent_tool_use_id" in message && message.parent_tool_use_id) &&
            !("parent_agent_id" in message && message.parent_agent_id) && !("agent_id" in message && message.agent_id);
          await this.#consume(message, liveReplyEvidence);
          this.#rememberRecoveredSnapshotCompletions();
        } finally {
          this.#recoveryBaseline = undefined;
          this.#settlingArchiveEvent = false;
        }
        // A message can move the window over a read whose image is not yet
        // published, for example a retraction or a relinked compaction.
        if (this.#closed || this.#projectionInvalidated) return false;
        if (!this.#archiveMaintenance) {
          this.#viewedImages.schedule(this.#projection.pendingViewedImages);
        }
        return this.#usageAccounting?.deliveryCommitted === false ? false : undefined;
      },
      onObservationLost: () => this.#loseReplyObservation(),
      onControlAuthorityChanged: () => {
        this.#loseReplyObservation();
        this.#contextUsage.invalidate();
        this.#controlLifetime.abort();
        void this.#ready.then(() => { publishControl(); this.#refreshContextUsage(); }).catch(() => undefined);
      },
      onFailure: (error) => {
        if (
          error instanceof Error &&
          error.message === "claude_session_identity_mismatch"
        ) {
          this.#invalidateProjection("claude_session_identity_mismatch");
          return;
        }
        this.#fail(error);
      },
    });
    this.#ready = this.#session.start().then(async (initialization) => {
      if (this.#session.reattached === true) this.#startupSettled = true;
      this.#usageAccounting?.admitQuery(this.#session.startupProbeUuid, this.#session.reattached === true);
      if (this.#session.backgroundActivity) {
        if (this.#session.pendingBackgroundTaskIds === undefined) throw new Error("claude_background_attachment_state_incomplete");
        this.#backgroundActivity.restore(this.#session.backgroundActivity, this.#session.pendingBackgroundTaskIds);
      } else if (!this.#session.reattached && this.#backgroundActivity.snapshot().state === "unknown" && !this.#backgroundActivity.retirementBlocked) this.#backgroundActivity.reset();
      this.#effectiveModel =
        initialization.actualModel ?? desired.model ?? undefined;
      if (this.#effectiveModel) {
        this.#recordModelEvidence(this.#effectiveModel, "init");
      }
      if (this.#effectivePermissionMode === undefined) {
        this.#recordPermissionModeEvidence(
          initialization.actualPermissionMode,
          "init",
        );
      }
      if (
        this.#session.reattached &&
        this.#session.confirmedEffort !== undefined
      ) {
        this.#effectiveEffort = this.#session.confirmedEffort;
        this.#recordEffortEvidence(this.#session.confirmedEffort ?? undefined);
      } else if (desiredModelSelectionAllowed && !this.#session.reattached) {
        const effort = asEffort(desired.effort);
        await this.#session.setEffort(effort);
        if (!this.#closed) {
          this.#effectiveEffort = effort ?? null;
          this.#recordEffortEvidence(effort);
        }
      }
    });
    this.#hydrateInitial = async () => {
      await this.#ready;
      this.#assertOpen();
      const initialMessages = await input.loadInitialMessages();
      this.#assertOpen();
      this.#installInitialMessages(initialMessages);
      // Retained startup output from this fresh query may open another turn.
      // Only the unfinished historical turn is evidence of the lost process.
      const processLostTurnId = this.#session.reattached !== true && (input.launch === "resume" || input.resumeSession === true)
        ? this.#projection.snapshot.activeBackendTurnId : undefined;
      await this.#publishWindowViewedImages();
      this.#resolveInitialHistory();
      await this.#session.flushMessages?.();
      this.#assertOpen();
      this.#closeProcessLostTurn(processLostTurnId);
      this.#initialProjectionReady = true;
      this.#refreshContextUsage();
    };
    void this.#ready.then(publishControl).catch(() => undefined);
    // A persistent runtime owns the stable CLI ingress as well as the query.
    // Its failure callback fences service loss; an old SSH lease closing only
    // makes the ingress temporarily unavailable while that runtime reconnects.
    if (input.agentToolCliClosed) {
      const lostAgentToolCli = (error: unknown) => {
        if (!this.#closed && this.#session.lifetime !== "persistent_service") {
          this.#fail(error);
        }
      };
      void input.agentToolCliClosed.then(
        () =>
          lostAgentToolCli(
            new Error("claude_agent_tool_cli_generation_closed"),
          ),
        lostAgentToolCli,
      );
    }
  }

  static async create(
    input: ClaudeConversationHandleInput,
  ): Promise<ClaudeConversationHandle> {
    const resolvedAgentToolCli = await resolveClaudeAgentToolCli(
      input.agentToolCli,
    );
    const { agentToolCli: _unresolvedAgentToolCli, ...baseInput } = input;
    let handle: ClaudeConversationHandle;
    try {
      handle = new ClaudeConversationHandle({
        ...baseInput,
        ...(resolvedAgentToolCli.availability
          ? { agentToolCli: resolvedAgentToolCli.availability }
          : {}),
        ...(resolvedAgentToolCli.release
          ? { releaseAgentToolCli: resolvedAgentToolCli.release }
          : {}),
        ...(resolvedAgentToolCli.closed
          ? { agentToolCliClosed: resolvedAgentToolCli.closed }
          : {}),
      });
    } catch (error) {
      resolvedAgentToolCli.release?.();
      throw error;
    }
    try {
      await handle.#ready;
      return handle;
    } catch (error) {
      await handle.close();
      throw mapClaudeError(error, "Claude could not attach to the session.");
    }
  }

  async #ensureInitialProjection(): Promise<void> {
    if (this.#initialProjectionReady) return;
    await this.#ready;
    const hydration = this.#hydration ??= this.#hydrateInitial();
    try { await hydration; }
    catch (error) {
      if (this.#hydration === hydration) this.#hydration = undefined;
      throw mapClaudeHistoryRequestError(error);
    }
  }

  get retirementBlocked(): boolean {
    if (this.#closed || this.#projectionInvalidated) return false;
    return this.#activeCompaction !== undefined || this.#backgroundActivity.retirementBlocked ||
      (!this.#closed && !this.#projectionInvalidated &&
        (this.#providerState !== "idle" ||
          [...this.#submissions.values()].some(submission => !submission.accepted && !submission.observationEnded)));
  }

  async establishProjection(
    input: EstablishProjectionInput,
  ): Promise<EstablishedBackendProjection> {
    this.#assertOpen();
    await this.#ensureInitialProjection();
    this.#assertOpen();
    if (input.signal.aborted) throw cancelled(input.signal.reason);
    this.#projectionEpoch += 1;
    this.#projectionClaimed = false;
    const epoch = this.#projectionEpoch;
    const after = this.#nextSequence - 1;
    const projection = this.#projection;
    return {
      handleSequence: after,
      snapshot: this.#snapshot(projection.snapshot),
      history: this.#historyWindow(projection),
      recoveredCompletionTurnIds: projection.snapshot.orderedBackendTurnIds.filter(id => this.#recoveredCompletionTurnIds.has(id)),
      subscribeFromNext: (listener) =>
        this.#subscribeFrom(epoch, after, listener),
    };
  }

  *archiveSettlement(): Generator<{ snapshot: BackendConversationSnapshot; completed: readonly string[] }> {
    this.#assertOpen();
    if (!this.#initialHistoryLoaded) throw new Error("claude_archive_history_unavailable");
    const completed = new Set([...this.#archiveResultTurns, ...this.#recoveredCompletionTurnIds.keys()]);
    if (completed.size === 0) {
      yield { snapshot: this.#projection.snapshot, completed: [] };
      return;
    }
    for (const snapshot of projectClaudeArchiveCompletions(this.#messages, completed,
      this.#terminalReceipts([...completed]), this.#historyAuthentication())) {
      yield { snapshot, completed: snapshot.orderedBackendTurnIds };
    }
  }

  async history(input: HistoryPageInput): Promise<BackendHistoryPage> {
    this.#assertOpen();
    await this.#ensureInitialProjection();
    input.signal?.throwIfAborted();
    try {
      const before =
        input.cursor === undefined
          ? undefined
          : parseClaudeHandleHistoryCursor(
              input.cursor,
              this.#historyCursorNonce,
            );
      const select = () => {
        const selectionInput = {
          before,
          limit: input.limit,
          authentication: this.#historyAuthentication(),
        } as const;
        const preliminary = projectClaudeHistoryPageAtIndex(
          this.#messages,
          selectionInput,
        );
        const terminalReceipts = this.#terminalReceipts(
          preliminary.page.orderedBackendTurnIds,
        );
        return terminalReceipts.length === 0
          ? preliminary
          : projectClaudeHistoryPageAtIndex(this.#messages, {
              ...selectionInput,
              terminalReceipts,
            });
      };
      let selected = select();
      if (await this.#viewedImages.publish(selected.pendingViewedImages, CLAUDE_VIEWED_IMAGE_INLINE_BUDGET, input.signal)) {
        input.signal?.throwIfAborted();
        this.#assertOpen();
        try {
          selected = select();
        } catch {
          // History changed while images were published; the page read
          // before stays exact, only without them.
        }
      }
      input.signal?.throwIfAborted();
      this.#usageAccounting?.registerTurns(Object.values(selected.page.turnsById));
      return {
        ...selected.page,
        ...(selected.previousTurnIndex !== undefined
          ? {
              previousCursor: claudeHandleHistoryCursor(
                this.#historyCursorNonce,
                selected.previousTurnIndex,
              ),
            }
          : {}),
      };
    } catch (error) {
      throw mapClaudeHistoryRequestError(error);
    }
  }

  async locateTurn(
    input: Parameters<ConversationHandle["locateTurn"]>[0],
  ): ReturnType<ConversationHandle["locateTurn"]> {
    this.#assertOpen();
    await this.#ensureInitialProjection();
    input.signal?.throwIfAborted();
    try {
      const selectionInput = {
        matchesBackendTurnId: input.matchesBackendTurnId,
        maximumTurnCandidates: input.maximumTurnCandidates,
      } as const;
      const preliminary = locateClaudeHistoryTurn(this.#messages, {
        ...selectionInput,
        authentication: this.#historyAuthentication(),
      });
      input.signal?.throwIfAborted();
      if (preliminary.status !== "found") return preliminary;
      const backendTurnId = preliminary.page.orderedBackendTurnIds[0]!;
      const select = () => {
        const terminalReceipts = this.#terminalReceipts([backendTurnId]);
        const selected = locateClaudeHistoryTurn(this.#messages, {
          ...selectionInput,
          matchesBackendTurnId: (candidate) => candidate === backendTurnId,
          authentication: this.#historyAuthentication(),
          ...(terminalReceipts.length === 0 ? {} : { terminalReceipts }),
        });
        input.signal?.throwIfAborted();
        return selected;
      };
      let selected = this.#terminalReceipts([backendTurnId]).length === 0 ? preliminary : select();
      if (selected.status !== "found") {
        throw new ClaudeHistoryProjectionError("claude_history_invalid");
      }
      if (await this.#viewedImages.publish(selected.pendingViewedImages, CLAUDE_VIEWED_IMAGE_INLINE_BUDGET, input.signal)) {
        this.#assertOpen();
        selected = select();
        // History changed while images were published.
        if (selected.status !== "found") return { status: "not_found" };
      }
      input.signal?.throwIfAborted();
      return { status: "found", page: selected.page };
    } catch (error) {
      throw mapClaudeHistoryRequestError(error);
    }
  }

  async backendCapabilities(): Promise<BackendCapabilityDocument> {
    this.#assertOpen();
    await this.#ensureInitialProjection();
    return this.#capabilities();
  }

  #historyAuthentication(): ClaudeHistoryAuthentication {
    const permittedByOperationId = new Map<string, boolean>();
    const skillByNativeUserUuid = new Map<string, string | null>();
    return {
      providerTurnBoundaries: this.#providerTurnBoundaries,
      forkOmittedTaskNotifications: this.#forkOmittedTaskNotifications,
      steerOperations: this.#settings.listSteerOperations(this.#scope, this.binding.applicationThreadId),
      taskLifecycleReceipts: this.#settings.listTaskLifecycleReceipts(this.#scope, this.binding.applicationThreadId, this.binding.backendConversationId),
      attachmentProvenanceKey: this.#attachmentProvenanceKey,
      forkBoundaryAuthentication: this.#forkBoundaryAuthentication,
      isApplicationInputOperation: (applicationOperationId) => {
        const cached = permittedByOperationId.get(applicationOperationId);
        if (cached !== undefined) return cached;
        const permitted = this.#settings.hasOperationSnapshot(this.#scope, {
          applicationThreadId: this.binding.applicationThreadId,
          applicationOperationId,
        });
        permittedByOperationId.set(applicationOperationId, permitted);
        return permitted;
      },
      viewedImages: this.#viewedImages,
      resolveSkillName: (nativeUserMessageUuid) => {
        if (skillByNativeUserUuid.has(nativeUserMessageUuid)) {
          return skillByNativeUserUuid.get(nativeUserMessageUuid) ?? undefined;
        }
        const skillName = this.#settings.findSkillInvocation(
          this.#scope,
          this.binding.applicationThreadId,
          nativeUserMessageUuid,
        )?.skillName;
        skillByNativeUserUuid.set(nativeUserMessageUuid, skillName ?? null);
        return skillName;
      },
    };
  }

  #capabilities(): BackendCapabilityDocument {
    const desired = this.#desiredSettings();
    const submissionReadiness = this.#submissionReadiness(desired);
    const branchingReadiness = this.#confirmedSettingsReadiness(desired);
    const forkBlocker = this.#forkBlocker();
    this.#announcedForkBlocker = forkBlocker?.code ?? "";
    return {
      revision: `claude-c4:${desired.revision}:${this.#effectiveModel ?? ""}:${this.#effectiveEffort ?? ""}:${this.#effectivePermissionMode ?? ""}:${forkBlocker?.code ?? ""}`,
      actions: ["rename", "set_model", "set_thinking_level", ...(submissionReadiness.available ? ["compact" as const] : [])],
      deliveryModes: submissionReadiness.available ? ["submit", ...(branchingReadiness.available ? ["steer" as const] : [])] : [],
      steerTarget: "conversation",
      composerAttachments: { fileStaging: true, nativeImage: true },
      nonblockingQuestions: false,
      providerOutputArtifacts: { nativeImage: false },
      supportsHistory: true,
      branching: branchingReadiness.available && !forkBlocker
        ? {
            availability: "available",
            boundaries: ["latest_completed", "selected_completed_turn"],
            method: "provider_native",
            sourceMustBeIdle: true,
            settingsInheritance: "application_applied",
            fidelity: {
              instructions: false,
              messages: true,
              toolCalls: true,
              toolResults: true,
              // The child resumes the same compacted context: boundary, summary, and kept rows.
              compaction: true,
              attachments: false,
              settings: true,
              limitations: [
                {
                  text: "Claude reloads environment instructions for the child and does not copy file-history snapshots. Attachment-ended structured-output turns are not forkable.",
                },
                {
                  text: "After Claude compacts a conversation, a fork copies only the compaction summary and the turns after it; earlier turns are not forkable.",
                },
              ],
            },
            childIdentity: "application_reserved",
            creationRecovery: "idempotent",
          }
        : {
            availability: "unavailable",
            reason: boundDisplayText(branchingReadiness.available ? forkBlocker!.reason : branchingReadiness.reason),
          },
      interactionKinds: ["confirmation", "decision", "questionnaire"],
      usageSections: ["context", "counters"],
      usageAccounting: "supported",
      turnThroughput: "unsupported",
      liveSpeechStarts: { final: false, provisional: false },
      effectiveSettings: {
        ...(this.#effectiveModel
          ? {
              model: {
                provider: this.binding.connectionProfileId,
                id: this.#effectiveModel,
              },
            }
          : {}),
        ...(this.#effectiveEffort
          ? { thinkingLevel: this.#effectiveEffort }
          : {}),
      },
    };
  }

  async usage(): Promise<UsageSnapshot> {
    this.#assertOpen();
    return structuredClone(this.#usage);
  }

  async captureSubmissionRetryAnchor(): Promise<string> {
    this.#assertOpen();
    if (this.#runState !== "idle" && this.#runState !== "failed") {
      throw claudeError(
        "invalid_state",
        "Claude must be settled before a submission retry anchor is captured.",
        "claude_retry_anchor_requires_settled",
      );
    }
    // Live boundary markers never exist in provider history.
    const native = this.#messages.filter(({ uuid }) => !this.#providerTurnBoundaries.has(uuid));
    return JSON.stringify({
      version: 1,
      messageCount: native.length,
      lastMessageUuid: native.at(-1)?.uuid ?? null,
      transcriptFingerprint: transcriptFingerprint(native),
    });
  }

  hasPendingSubmissionObservation(operationId: string): boolean {
    const pending = this.#submissions.get(operationId);
    return !this.#closed && !this.#projectionInvalidated && !this.#session.closed &&
      pending !== undefined && !pending.accepted && !pending.observationEnded;
  }

  hasAdmittedSteer(operationId: string): boolean {
    const pending = this.#submissions.get(operationId);
    return pending?.steering === true && pending.admitted === true && this.hasPendingSubmissionObservation(operationId);
  }

  hasUnconfirmedSubmission(operationId: string): boolean {
    const pending = this.#submissions.get(operationId);
    return pending !== undefined && !pending.accepted;
  }

  /**
   * Claude withdrew this input with a `cancelled` lifecycle frame before
   * starting it, as Stop does for queued input: exact proof it never ran.
   */
  withdrewSubmission(operationId: string): boolean {
    return this.#withdrawnSubmissions.has(operationId);
  }

  /** Stop waiting after the owning runtime ended; consumption remains unknown. */
  endSubmissionObservation(operationId: string): boolean {
    const pending = this.#submissions.get(operationId);
    if (pending?.accepted) return false;
    if (pending) {
      pending.observationEnded = true;
      pending.admissionError = claudeError("submission_unknown", "Claude delivery tracking ended before consumption could be confirmed.", "claude_submission_tracking_ended", false, true);
      pending.reject(pending.admissionError);
    }
    return true;
  }

  /** Called only after the driver obtains exact runtime non-admission proof. */
  forgetProvenUnsentSubmission(operationId: string): boolean {
    const pending = this.#submissions.get(operationId);
    if (pending?.accepted) return false;
    this.#settings.forgetUnconsumedSteerOperation(this.#scope, this.binding.applicationThreadId, operationId);
    if (pending) {
      this.#submissions.delete(operationId);
      pending.reject(claudeError("invalid_state", "Claude did not receive this input.", "claude_submission_not_sent"));
    }
    return true;
  }

  async submit(input: SubmitTurnInput): Promise<SubmitTurnResult> {
    return this.#sendInput(input, false);
  }

  async #sendInput(input: SubmitTurnInput, steering: boolean): Promise<SubmitTurnResult> {
    this.#assertOpen();
    if (this.#activeCompaction !== undefined) {
      throw claudeError("invalid_state", "Claude is compacting this conversation.", "claude_compaction_active");
    }
    if (!hasDeliverableComposerInput(input)) {
      throw claudeError(
        "rejected",
        "The Claude submission input is empty.",
        "claude_submission_empty",
      );
    }
    const nativePrompt = this.#resolveNativePrompt(input);
    const readiness = this.#submissionReadiness(this.#desiredSettings());
    if (!readiness.available) {
      throw claudeError(
        readiness.code === "claude_permission_mode_rejected"
          ? "rejected"
          : "unavailable",
        readiness.reason,
        readiness.code,
      );
    }
    const fingerprint = `${steering ? "steer" : "submit"}:${submissionFingerprint(input)}`;
    const prior = this.#submissions.get(input.applicationOperationId);
    if (prior) {
      if (
        prior.reconciliationToken !== input.reconciliationToken ||
        prior.fingerprint !== fingerprint
      ) {
        throw claudeError(
          "rejected",
          "The Claude submission operation was replayed with different input.",
          "claude_submission_replay_mismatch",
        );
      }
      if (prior.admissionError && !prior.accepted) throw prior.admissionError;
      if (!steering) await prior.promise;
      return prior.result;
    }
    // Claude already received and withdrew this identity; it would skip a
    // resend as a duplicate. A new send needs a new operation.
    if (this.#withdrawnSubmissions.has(input.applicationOperationId)) throw claudeWithdrawnError();
    if (
      this.#submissionReserved ||
      (!steering && (
        (this.#runState !== "idle" && this.#runState !== "failed") ||
        // Claude merges inputs queued together into one turn; admit the next
        // ordinary input only after the previous one has started its turn.
        this.#hasSubmissionAwaitingStart(false)
      ))
    ) {
      throw claudeError(
        "invalid_state",
        "A Claude turn is already active.",
        "claude_turn_already_active",
      );
    }
    this.#submissionReserved = true;
    try {
      const desired = this.#settings.freezeOperationSnapshot(this.#scope, {
        applicationThreadId: this.binding.applicationThreadId,
        applicationOperationId: input.applicationOperationId,
        now: this.#now(),
      });
      const permissionMode = desired.permissionMode;
      this.#assertModelPolicyAllowed(desired.model, desired.effort);
      if (
        !isClaudePermissionModeAllowed(permissionMode, this.#permissionPolicy)
      ) {
        throw claudeError(
          "rejected",
          "The selected Claude permission mode is no longer allowed.",
          "claude_permission_mode_rejected",
        );
      }
      if (!steering) await this.#applyDesiredSettings(desired);
      const liveSettings = this.#desiredSettings();
      const confirmed = this.#confirmedSettingsReadiness({
        ...liveSettings,
        model: desired.model,
        effort: desired.effort,
        permissionMode: desired.permissionMode,
      });
      if (!confirmed.available) {
        throw claudeError(
          confirmed.code === "claude_permission_mode_rejected"
            ? "rejected"
            : "unavailable",
          confirmed.reason,
          confirmed.code,
        );
      }
      const result: SubmitTurnResult = {
        accepted: true,
        reconciliationToken: input.reconciliationToken,
        completionCorrelation: input.applicationOperationId,
      };
      let accept!: () => void;
      let reject!: (error: unknown) => void;
      const acknowledgement = new Promise<void>((resolve, rejectPromise) => {
        accept = resolve;
        reject = rejectPromise;
      });
      // A transport failure can reject this while send itself is still pending.
      void acknowledgement.catch(() => undefined);
      const envelopedPrompt = claudeAttachmentEnvelope({
        key: this.#attachmentProvenanceKey,
        operationId: input.applicationOperationId,
        attachments: input.attachments,
        prompt: claudeContextExcerptEnvelope(
          {
            operationId: input.applicationOperationId,
            contextExcerpts: input.contextExcerpts,
            prompt: nativePrompt.prompt,
          },
          this.#forkBoundaryAuthentication,
        ),
      });
      const providerPrompt = nativePrompt.skillName
        ? `/${nativePrompt.skillName}${envelopedPrompt.length > 0 ? ` ${envelopedPrompt}` : ""}`
        : envelopedPrompt;
      const pending: PendingSubmission = {
        steering,
        reconciliationToken: input.reconciliationToken,
        fingerprint,
        nativeText: providerPrompt,
        result,
        promise: acknowledgement,
        accept,
        reject,
        accepted: false,
      };
      const nativeContent = await claudeSubmissionContent(
        input,
        pending.nativeText,
      );
      if (nativePrompt.skillName) {
        if (
          !this.#session.safeSkills.some(
            ({ commandName }) => commandName === nativePrompt.skillName,
          )
        ) {
          throw claudeError(
            "rejected",
            "The selected Claude skill is no longer available.",
            "claude_skill_unavailable",
          );
        }
        try {
          this.#settings.recordSkillInvocation(
            this.#scope,
            this.binding.applicationThreadId,
            {
              nativeUserMessageUuid: input.applicationOperationId,
              skillName: nativePrompt.skillName,
              now: this.#now(),
            },
          );
        } catch (error) {
          throw mapClaudePreSubmissionError(error, "skill");
        }
      }
      this.#makeSubmissionRoom(steering);
      if (steering) {
        try { this.#settings.recordSteerOperation(this.#scope, this.binding.applicationThreadId, input.applicationOperationId); }
        catch (error) { throw mapClaudePreSubmissionError(error, "steer"); }
      }
      this.#submissions.set(input.applicationOperationId, pending);
      const terminalResultRevision = this.#terminalResultRevision;
      try {
        this.#assertModelPolicyAllowed(desired.model, desired.effort);
        await withTimeout(
          (async () => {
            await this.#session.send({
              operationId: input.applicationOperationId,
              content: nativeContent,
              ...(steering ? { priority: "next" as const } : {}),
            });
            pending.admitted = true;
            if (!steering) await acknowledgement;
          })(),
          MAXIMUM_ACKNOWLEDGEMENT_WAIT_MS,
          "claude_submission_acknowledgement_timeout",
        );
        return result;
      } catch (error) {
        const failure = mapClaudeMutationError(error, steering ? "steer" : "submit", true);
        if (!steering && failure.crossedSubmissionBoundary) {
          if (failure.backendCode === "claude_submission_acknowledgement_timeout") {
            await this.#recoverPersistedSubmission(input.applicationOperationId);
          }
          if (pending.accepted) return result;
        }
        if (this.#submissions.get(input.applicationOperationId) === pending) {
          if (failure.crossedSubmissionBoundary) pending.admissionError = failure;
          else {
            this.#submissions.delete(input.applicationOperationId);
            if (steering) this.#settings.forgetUnconsumedSteerOperation(this.#scope, this.binding.applicationThreadId, input.applicationOperationId);
          }
        }
        if (error instanceof BackendError &&
            error.backendCode === "claude_persistent_query_busy" &&
            !error.crossedSubmissionBoundary &&
            terminalResultRevision === this.#terminalResultRevision) {
          this.#setRunState("running");
        }
        throw failure;
      }
    } finally {
      this.#submissionReserved = false;
    }
  }

  /** Apply one admitted tuple at an idle provider boundary, without user input. */
  async #applyDesiredSettings(desired: ClaudeExecutionSettingsTuple): Promise<void> {
    this.#assertOpen();
    const effort = asEffort(desired.effort);
    const permissionMode = desired.permissionMode;
    this.#assertModelPolicyAllowed(desired.model, desired.effort);
    if (!isClaudePermissionModeAllowed(permissionMode, this.#permissionPolicy)) {
      throw claudeError("rejected", "The selected Claude permission mode is no longer allowed.", "claude_permission_mode_rejected");
    }
    // Each setter is a sidecar and CLI control round trip. Skip an axis
    // this query already applied and confirmed; a new query generation or
    // any contrary evidence (fallback, status, failure) re-applies it.
    const applied = this.#desiredSettings();
    const generation = this.#sessionGeneration;
    if (!(this.#effectiveModel === desired.model && applied.effectiveModelState === "confirmed" &&
        applied.effectiveModel === desired.model && applied.effectiveModelGeneration === generation)) {
      try {
        this.#contextUsage.invalidate();
        await this.#session.setModel(desired.model);
        this.#effectiveModel = desired.model;
        if (this.#effectiveModel && !this.#closed) {
          this.#recordModelEvidence(this.#effectiveModel, "setter");
        }
        this.#refreshContextUsage();
        this.#emit({
          type: "capabilities_changed",
          capabilities: this.#capabilities(),
        });
      } catch (error) {
        this.#markEffectiveAxisUnknown("model");
        throw mapClaudePreSubmissionError(error, "settings");
      }
    }
    if (!(this.#effectivePermissionMode === permissionMode && applied.effectivePermissionState === "confirmed" &&
        applied.effectivePermissionClassification === "recognized" &&
        applied.effectivePermissionMode === permissionMode && applied.effectivePermissionGeneration === generation)) {
      try {
        await this.#session.setPermissionMode(permissionMode);
        if (generation === this.#sessionGeneration && !this.#closed) {
          this.#recordPermissionModeEvidence(permissionMode, "setter");
        }
      } catch (error) {
        this.#markEffectiveAxisUnknown("permission");
        throw mapClaudePreSubmissionError(error, "settings");
      }
    }
    if (!(this.#effectiveEffort === (effort ?? null) && applied.effectiveEffortState === "confirmed" &&
        applied.effectiveEffort === (effort ?? null) && applied.effectiveEffortGeneration === generation)) {
      try {
        await this.#session.setEffort(effort);
        this.#effectiveEffort = effort ?? null;
        if (!this.#closed) this.#recordEffortEvidence(effort);
        this.#emit({
          type: "capabilities_changed",
          capabilities: this.#capabilities(),
        });
      } catch (error) {
        this.#markEffectiveAxisUnknown("effort");
        throw mapClaudePreSubmissionError(error, "settings");
      }
    }
  }

  async #recoverPersistedSubmission(operationId: string): Promise<void> {
    if (this.#closed || this.#projectionInvalidated) return;
    try {
      // First model output can legitimately take longer than the acknowledgment
      // budget. Exact canonical input identity proves an ordinary send without
      // resending it or pretending that a queued Steer has been consumed.
      const messages = await withTimeout(this.#runtimeClient.getSessionMessages(
        this.binding.backendConversationId, { dir: this.#canonicalWorkspacePath }, this.#childEnvironment,
      ), MAXIMUM_SUBMISSION_HISTORY_READ_MS, "claude_submission_history_timeout");
      if (this.#closed || this.#projectionInvalidated) return;
      assertClaudeHistorySession(messages, this.binding.backendConversationId);
      const projection = this.#projectLatest(messages);
      if (![...projection.nativeUserMessageUuidByBackendTurnId.values()].includes(operationId)) return;
      const native = messages.find(message => message.type === "user" && message.uuid === operationId);
      if (native) await this.#consume(native as SDKMessage, false);
    } catch {
      // Missing, delayed, malformed or unavailable history proves nothing.
      // Preserve uncertainty and the waiter for later exact native evidence.
    }
  }

  #resolveNativePrompt(input: SubmitTurnInput): {
    readonly prompt: string;
    readonly skillName?: string;
  } {
    if (input.selectedSkillId) {
      let skill;
      try {
        skill = findClaudeSafeSkill(
          this.#session.safeSkills,
          input.selectedSkillId,
        );
      } catch {
        throw claudeError(
          "rejected",
          "The selected Claude skill is no longer available.",
          "claude_skill_unavailable",
        );
      }
      return { prompt: input.text, skillName: skill.commandName };
    }
    const trimmed = input.text.trimStart();
    const slash = /^\/([A-Za-z][A-Za-z0-9_-]*)(?:\s|$)/u.exec(trimmed);
    if (!slash) return { prompt: input.text };
    if (
      !this.#session.safeSkills.some(
        ({ commandName }) => commandName === slash[1],
      )
    ) {
      throw unavailable(
        "This Claude slash command is not supported through Sedes.",
        "claude_slash_commands_unavailable",
      );
    }
    const commandName = slash[1]!;
    const userText = trimmed.slice(slash[0].length);
    return { prompt: userText, skillName: commandName };
  }

  async steer(input: SteerTurnInput): Promise<SteerTurnResult> {
    this.#assertOpen();
    if (input.target.kind !== "conversation") {
      throw claudeError("rejected", "Claude steering targets the conversation.", "claude_steer_target_invalid");
    }
    const readiness = this.#confirmedSettingsReadiness(this.#desiredSettings());
    if (!readiness.available) throw unavailable(readiness.reason, readiness.code);
    const result = await this.#sendInput({ ...input, source: { kind: "user" } }, true);
    const turn = Object.values(this.#projection.snapshot.turnsById)
      .find(turn => turn.completionCorrelations?.includes(input.applicationOperationId));
    return {
      reconciliationToken: result.reconciliationToken,
      completionCorrelation: result.completionCorrelation,
      ...(turn ? { status: "accepted" as const, backendTurnId: turn.backendTurnId }
        : { status: "pending_materialization" as const }),
    };
  }

  async interrupt(input: InterruptConversationInput): Promise<void> {
    this.#assertOpen();
    if (this.#controlLifetime.signal.aborted) throw unavailable("Claude control authority has ended.", "claude_control_closed");
    const active = this.#activeBackendTurnId();
    const compact = this.#activeCompaction === undefined ? undefined : this.#compactions.get(this.#activeCompaction);
    // Applying next-turn settings may still be awaiting its control reply.
    // Stop must fence a compact command that has not reached the owner yet.
    if (compact && !compact.submitted && Date.now() < input.deadlineAt && !input.signal?.aborted) compact.stopRequested = true;
    await this.#interrupts.run({ ...input, signal: input.signal ? AbortSignal.any([input.signal, this.#controlLifetime.signal]) : this.#controlLifetime.signal }, async signal => {
      const bounded = { ...input, signal };
      const withdraw = this.#session.cancelQueuedInput?.bind(this.#session);
      if (withdraw) {
        for (const operationId of this.#submissionsAwaitingStart()) {
          assertClaudeInterruptTime(bounded);
          try { await withdraw(operationId, bounded); }
          catch { /* Only the exact cancelled lifecycle frame proves withdrawal. */ }
        }
      }
      assertClaudeInterruptTime(bounded);
      await this.#session.interrupt(bounded);
    });
    // Native results remain authoritative; never resurrect replaced/settled work.
    if (Date.now() < input.deadlineAt && !input.signal?.aborted && !this.#closed &&
        this.#initialProjectionReady && this.#runState === "running" &&
        ((this.#activeCompaction !== undefined) || (active !== undefined &&
          this.#activeBackendTurnId() === active))) this.#setRunState("stopping");
  }

  async reconcileInterrupt(input: InterruptConversationInput): Promise<BackendMutationReconciliation> {
    this.#assertOpen();
    if (this.#interrupts.outcome(input.applicationOperationId) === "accepted") return { outcome: "accepted" };
    if (Date.now() >= input.deadlineAt || input.signal?.aborted) return { outcome: "unknown" };
    return { outcome: await this.#session.reconcileInterrupt?.(input) ?? "unknown" };
  }

  async perform(
    input: RegisteredBackendActionInput,
  ): Promise<BackendActionResult> {
    this.#assertOpen();
    if (input.action === "compact") return this.#performCompact(input);
    if (input.action === "rename") {
      const previous = this.#renames.get(input.applicationOperationId);
      if (previous !== undefined) {
        if (previous !== input.title) {
          throw claudeError(
            "rejected",
            "The Claude rename was replayed with another title.",
            "claude_rename_replay_mismatch",
          );
        }
        return { accepted: true };
      }
      await this.#runtimeClient.renameSession(
        this.binding.backendConversationId,
        input.title,
        {
          dir: this.#canonicalWorkspacePath,
        },
        this.#childEnvironment,
      );
      rememberBounded(this.#renames, input.applicationOperationId, input.title);
      return { accepted: true };
    }
    throw unavailable(
      input.action === "set_tool_access"
          ? "Claude tool-access mutation is not supported."
          : "Claude settings are persisted locally and applied at the next turn boundary.",
      `claude_${input.action}_handle_unavailable`,
    );
  }

  #assertCompactReplay(input: Extract<RegisteredBackendActionInput, { action: "compact" }>): void {
    const previous = this.#compactions.get(input.applicationOperationId);
    const rejected = this.#compactRejections.get(input.applicationOperationId);
    if ((previous && previous.instructions !== input.instructions) ||
        (rejected !== undefined && rejected !== this.#compactFingerprint(input))) {
      throw claudeError("rejected", "The Claude compaction was replayed with different instructions.", "claude_compaction_replay_mismatch");
    }
  }

  #compactFingerprint(input: Extract<RegisteredBackendActionInput, { action: "compact" }>): string {
    return createHash("sha256").update(JSON.stringify([input.applicationOperationId, input.instructions ?? null])).digest("hex");
  }

  #makeCompactRoom(): void {
    if (this.#compactions.size < MAXIMUM_REPLAY_RECORDS) return;
    const negative = this.#compactRejections.size < MAXIMUM_REPLAY_RECORDS * 4
      ? [...this.#compactions].find(([, operation]) => operation.notApplied && !operation.result && !operation.failureNativeResult)
      : undefined;
    if (negative) {
      this.#compactRejections.set(negative[0], this.#compactFingerprint({ action: "compact", applicationOperationId: negative[0],
        ...(negative[1].instructions === undefined ? {} : { instructions: negative[1].instructions }) }));
      this.#compactions.delete(negative[0]);
      return;
    }
    const accepted = [...this.#compactions].find(([, operation]) => operation.accepted);
    if (accepted) { this.#compactions.delete(accepted[0]); return; }
    throw unavailable("Claude cannot retain another compaction operation.", "claude_compaction_capacity_exceeded");
  }

  async #performCompact(input: Extract<RegisteredBackendActionInput, { action: "compact" }>): Promise<BackendActionResult> {
    await this.#ensureInitialProjection();
    this.#assertOpen();
    this.#assertCompactReplay(input);
    const previous = this.#compactions.get(input.applicationOperationId);
    if (previous?.accepted) return { accepted: true };
    if (previous?.notApplied || this.#compactRejections.has(input.applicationOperationId)) throw this.#compactNotAppliedError();
    if (previous?.result) return this.#acceptCompactResult(input, previous, previous.result);
    if (previous) return previous.promise;
    const selected = this.#desiredSettings();
    const readiness = this.#submissionReadiness(selected);
    if (!readiness.available) throw unavailable(readiness.reason, readiness.code);
    if (this.#activeCompaction !== undefined || this.#submissionReserved || this.#hasSubmissionAwaitingStart(true) ||
        (this.#runState !== "idle" && this.#runState !== "failed") || this.#providerState !== "idle") {
      throw claudeError("invalid_state", "Claude must be idle before compacting this conversation.", "claude_compaction_requires_idle");
    }
    // A rejected application's receipt is deleted by the gateway. Keep known
    // rejection tombstones too: without an acknowledgement contract, dropping
    // one could permit another dispatch under the same identity.
    this.#makeCompactRoom();
    this.#activeCompaction = input.applicationOperationId;
    const desired: ClaudeExecutionSettingsTuple = {
      model: selected.model!, effort: selected.effort, permissionMode: selected.permissionMode!,
    };
    const operation: ManualCompaction = {
      instructions: input.instructions,
      accepted: false,
      promise: Promise.resolve().then(async () => {
        try {
          await this.#applyDesiredSettings(desired);
          this.#assertOpen();
          const current = this.#desiredSettings();
          if (current.model !== desired.model || current.effort !== desired.effort || current.permissionMode !== desired.permissionMode) {
            throw claudeError("invalid_state", "Claude execution settings changed before compaction started.", "claude_compaction_settings_changed");
          }
          const readiness = this.#confirmedSettingsReadiness(current);
          if (!readiness.available) throw unavailable(readiness.reason, readiness.code);
          if (this.#providerState !== "idle") {
            throw claudeError("invalid_state", "Claude started another turn before compaction could begin.", "claude_compaction_requires_idle");
          }
          if (operation.stopRequested) {
            throw claudeError("rejected", "Claude compaction was stopped before its command was sent.", "claude_compaction_cancelled_before_dispatch");
          }
          operation.submitted = true;
          const result = await this.#session.compact({
            operationId: input.applicationOperationId,
            ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
          });
          // Save native terminal proof before accounting. A failed capture
          // retries this result; it must never issue another /compact.
          operation.result = result;
          return this.#acceptCompactResult(input, operation, result);
        } catch (caught) {
          let error = caught;
          if (error instanceof ClaudeRuntimeCompactError && error.nativeResult) {
            try {
              assertClaudeCompactReceiptScope(error, { operationId: input.applicationOperationId }, this.binding.backendConversationId);
              operation.failureNativeResult = error.nativeResult;
              this.#captureCompactUsage(error.nativeResult);
            }
            catch (captureError) { error = captureError; }
          }
          if (error instanceof BackendError && !error.crossedSubmissionBoundary) {
            operation.notApplied = true;
            this.#settleCompact(input.applicationOperationId, "idle");
            throw error;
          }
          // Observation loss never authorizes another /compact. The owner may
          // still be running it and retains its exact terminal evidence.
          if (!this.#closed && !this.#projectionInvalidated) this.#setRunState("disconnected");
          const observation = operation.observation ??= this.#observeCompact(input, operation);
          throw new BackendError({ category: error instanceof BackendError ? error.category : "submission_unknown",
            retryable: error instanceof BackendError ? error.retryable : false, crossedSubmissionBoundary: true,
            backendCode: error instanceof BackendError ? error.backendCode : "claude_compaction_outcome_unknown",
            safeMessage: error instanceof BackendError ? error.safeMessage : "Claude compaction requires recovery." },
          { cause: error, lateMutationReconciliation: observation });
        }
      }),
    };
    this.#compactions.set(input.applicationOperationId, operation);
    this.#setRunState("running");
    return operation.promise;
  }

  #compactNotAppliedError(): BackendError {
    return claudeError("rejected", "Claude did not apply this compaction. Start a new compaction to try again.", "claude_compaction_not_applied");
  }

  #captureCompactUsage(nativeResult: ClaudeCompactUsageReceipt | undefined): void {
    if (!nativeResult || !this.#usageAccounting) return;
    this.#usageAccounting.beginDelivery();
    this.#usageAccounting.pipeline(nativeResult, this.#effectiveEffort ?? null, this.#effectiveModel ?? null);
    if (!this.#usageAccounting.deliveryCommitted) {
      throw claudeError("submission_unknown", "Claude compaction usage could not be saved. Recover its result before continuing.",
        "claude_compaction_usage_uncommitted", false, true);
    }
  }

  #acceptCompactResult(
    input: Extract<RegisteredBackendActionInput, { action: "compact" }>,
    operation: ManualCompaction,
    result: ClaudeRuntimeCompactResult,
  ): BackendActionResult {
    // The owner's terminal proof survives an attachment closing while its
    // response is in flight. Closure cannot make applied work unsent.
    assertClaudeCompactReceiptScope(result, { operationId: input.applicationOperationId }, this.binding.backendConversationId);
    this.#captureCompactUsage(result.nativeResult);
    operation.accepted = true;
    this.#settleCompact(input.applicationOperationId, "idle");
    this.#refreshContextUsage();
    if (result.outcome === "noop" && !operation.noticePublished && !this.#closed && !this.#projectionInvalidated) {
      operation.noticePublished = true;
      this.#emit({ type: "notice", notice: {
        id: `claude-compact:${input.applicationOperationId}`,
        tone: "neutral",
        message: boundDisplayText(result.message || "Claude did not compact this conversation because there was not enough history to summarize."),
        createdAt: new Date(this.#now()).toISOString(),
      } });
    }
    return { accepted: true };
  }

  #settleCompact(operationId: string, state: "idle" | "failed"): void {
    if (this.#activeCompaction !== operationId) return;
    this.#activeCompaction = undefined;
    if (!this.#closed && !this.#projectionInvalidated) {
      this.#setRunState(state, true);
      // A background notification may start a new native turn as the local
      // command finishes. Its current state remains authoritative.
      if (state === "idle" && this.#providerState !== "idle") this.#beginProviderTurn();
    }
  }

  async #reloadCompactedHistory(): Promise<void> {
    await this.#ensureInitialProjection();
    const messages = await this.#runtimeClient.getSessionMessages(
      this.binding.backendConversationId, { dir: this.#canonicalWorkspacePath }, this.#childEnvironment,
    );
    this.#assertOpen();
    assertClaudeHistorySession(messages, this.binding.backendConversationId);
    // Read the provider's retained full history, including earlier compaction
    // segments. Never reconstruct a summary from compact instructions.
    this.#installInitialMessages(messages);
    this.#historyCursorNonce = randomBytes(16).toString("base64url");
    this.#emit({ type: "resnapshot_required", reason: "history_changed" });
    this.#refreshContextUsage();
  }

  async #finishCompactProjection(operationId: string, operation: ManualCompaction): Promise<void> {
    if (this.#activeCompaction !== operationId) return;
    const reload = operation.historyReload ??= this.#reloadCompactedHistory();
    try { await reload; }
    catch (error) {
      if (operation.historyReload === reload) operation.historyReload = undefined;
      throw error;
    }
    // Accounting and terminal-receipt retries may continue after this release.
    // They cannot reinstall history over a later live turn.
    this.#settleCompact(operationId, "idle");
  }

  async #applyCompactDisposition(
    input: Extract<RegisteredBackendActionInput, { action: "compact" }>,
    disposition: ClaudeRuntimeCompactDisposition,
  ): Promise<BackendMutationReconciliation> {
    this.#assertOpen();
    this.#assertCompactReplay(input);
    let operation = this.#compactions.get(input.applicationOperationId);
    if (!operation) {
      this.#makeCompactRoom();
      const promise = Promise.reject<BackendActionResult>(claudeError("submission_unknown", "Claude compaction has an unresolved outcome.",
        "claude_compaction_outcome_unknown", false, true));
      void promise.catch(() => undefined);
      operation = { instructions: input.instructions, accepted: false, promise };
      this.#compactions.set(input.applicationOperationId, operation);
    }
    if (disposition.nativeResult) {
      assertClaudeCompactReceiptScope(disposition, { operationId: input.applicationOperationId }, this.binding.backendConversationId);
      operation.failureNativeResult = disposition.nativeResult;
    }
    if (!disposition.pending) {
      // Terminal truth ends the live fence even when the command's effect or
      // accounting remains uncertain. Canonical history remains authoritative.
      await this.#finishCompactProjection(input.applicationOperationId, operation);
    }
    this.#captureCompactUsage(disposition.nativeResult ?? operation.failureNativeResult);
    if (disposition.outcome === "accepted") {
      // Exact acceptance permits only a read of the retained terminal result.
      const result = operation.result ?? await this.#session.compact({ operationId: input.applicationOperationId,
        ...(input.instructions === undefined ? {} : { instructions: input.instructions }) });
      operation.result = result;
      this.#acceptCompactResult(input, operation, result);
    } else if (disposition.outcome === "not_applied") {
      operation.notApplied = true;
      this.#settleCompact(input.applicationOperationId, "idle");
    }
    return { outcome: disposition.outcome };
  }

  async #observeCompact(
    input: Extract<RegisteredBackendActionInput, { action: "compact" }>, operation: ManualCompaction,
  ): Promise<BackendMutationReconciliation> {
    const lifetime = this.#controlLifetime.signal;
    const deadlineAt = Date.now() + MAXIMUM_COMPACT_RECOVERY_WAIT_MS;
    let onAbort!: () => void;
    const aborted = new Promise<BackendMutationReconciliation>(resolve => {
      onAbort = () => resolve({ outcome: "unknown" });
      lifetime.addEventListener("abort", onAbort, { once: true });
      if (lifetime.aborted) onAbort();
    });
    const follow = async (): Promise<BackendMutationReconciliation> => {
      while (!lifetime.aborted && !this.#closed && Date.now() < deadlineAt) {
        try {
          if (operation.accepted) return { outcome: "accepted" };
          if (operation.notApplied) return { outcome: "not_applied" };
          if (operation.result) return await this.reconcileAction(input);
          const disposition = await withTimeout(this.#session.reconcileCompact({ operationId: input.applicationOperationId,
            ...(input.instructions === undefined ? {} : { instructions: input.instructions }) }),
          Math.min(MAXIMUM_SUBMISSION_HISTORY_READ_MS, Math.max(1, deadlineAt - Date.now())), "claude_compaction_observation_timeout");
          const reconciliation = await this.#applyCompactDisposition(input, disposition);
          if (disposition.outcome !== "unknown" || !disposition.pending) return reconciliation;
        } catch {
          // A transient carrier/history/accounting failure cannot authorize a
          // resend. The same scoped owner receipt can be observed again.
        }
        await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); lifetime.removeEventListener("abort", done); resolve(); };
          const timer = setTimeout(done, 1_000);
          timer.unref();
          lifetime.addEventListener("abort", done, { once: true });
          if (lifetime.aborted) done();
        });
      }
      if (!lifetime.aborted && !this.#closed && this.#activeCompaction === input.applicationOperationId) {
        this.#fail(claudeError("submission_unknown", "Claude compaction could not be observed within the recovery window. Reopen the thread to recover its outcome.",
          "claude_compaction_recovery_deadline", false, true));
      }
      return { outcome: "unknown" };
    };
    try { return await Promise.race([follow(), aborted]); }
    finally { lifetime.removeEventListener("abort", onAbort); }
  }

  async reconcileAction(
    input: RegisteredBackendActionInput,
  ): Promise<BackendMutationReconciliation> {
    this.#assertOpen();
    if (input.action === "compact") {
      this.#assertCompactReplay(input);
      const operation = this.#compactions.get(input.applicationOperationId);
      if (operation?.accepted) return { outcome: "accepted" };
      if (operation?.notApplied || this.#compactRejections.has(input.applicationOperationId)) return { outcome: "not_applied" };
      if (operation?.result) {
        await this.#finishCompactProjection(input.applicationOperationId, operation);
        this.#acceptCompactResult(input, operation, operation.result);
        return { outcome: "accepted" };
      }
      const reconciliation = await this.#session.reconcileCompact({
        operationId: input.applicationOperationId,
        ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
      });
      return this.#applyCompactDisposition(input, reconciliation);
    }
    if (input.action !== "rename") return { outcome: "unknown" };
    const previous = this.#renames.get(input.applicationOperationId);
    if (previous !== undefined) {
      if (previous !== input.title) {
        throw claudeError(
          "rejected",
          "The Claude rename was replayed with another title.",
          "claude_rename_replay_mismatch",
        );
      }
      return { outcome: "accepted" };
    }
    const info = await this.#runtimeClient.getSessionInfo(
      this.binding.backendConversationId,
      {
        dir: this.#canonicalWorkspacePath,
      },
      this.#childEnvironment,
    );
    if (info && (info.sessionId !== this.binding.backendConversationId ||
      (info.cwd !== undefined && info.cwd !== this.#canonicalWorkspacePath))) {
      throw this.#invalidateProjection("claude_session_identity_mismatch");
    }
    return info?.customTitle === input.title
      ? { outcome: "accepted" }
      : { outcome: "unknown" };
  }

  async respond(input: InteractionResponseInput): Promise<void> {
    this.#assertOpen();
    await this.#interactions.respond(input);
  }

  async reconcileInteractionResponse(
    input: InteractionResponseInput,
  ): Promise<BackendMutationReconciliation> {
    this.#assertOpen();
    return this.#interactions.reconcile(input);
  }

  subscribe(listener: (event: BackendConversationEvent) => void): Unsubscribe {
    this.#assertOpen();
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async close(options?: { readonly reason: "evicted" }): Promise<void> {
    if (this.#closed) return this.#closePromise;
    this.#closed = true;
    // A closed handle must not emit delayed deltas after teardown.
    this.#clearPartialFlushTimer();
    this.#contextUsage.close();
    this.#controlLifetime.abort();
    this.#viewedImages.close();
    this.#usageAccounting?.close();
    // Detaching first fences remote permission callbacks before the local
    // interaction bridge settles its waiters during main-server shutdown.
    // Projection invalidation may already have detached the runtime; local
    // handle teardown still belongs to close() and must run exactly once.
    this.#closePromise ??= this.#session.close(options).finally(() => {
      this.#releaseAdmission();
    });
    this.#interactions.close();
    this.#resolveInitialHistory();
    for (const submission of this.#submissions.values()) {
      submission.reject(new Error("claude_conversation_handle_closed"));
    }
    this.#submissions.clear();
    this.#listeners.clear();
    this.#sequencedSubscribers.clear();
    return this.#closePromise;
  }

  #loseReplyObservation(): void {
    this.#replyObservationGeneration++;
    this.#backgroundReplies.reset();
    if (this.#providerTurn) this.#providerTurn.replyEvidenceLost = true;
  }

  async #consume(message: SDKMessage, liveReplyEvidence: boolean): Promise<void> {
    if (this.#closed || this.#projectionInvalidated) return;
    if (claudeMessageIsChildOwned(message)) {
      // These frames are explicitly child-owned. They do not belong in the
      // parent timeline and are not evidence of ambiguous parent correlation.
      return;
    }
    // A retained result can be replayed while a later provider turn runs.
    // Its UUID belongs to the already-settled scoped turn, never the new one.
    if (message.type === "result" && (this.#providerTurn || claudeResultUserMessageIds(message).length === 0)) {
      const prior = this.#settings.findTerminalResult(this.#scope, this.binding.applicationThreadId, message.uuid);
      if (prior && (prior.backendTurnId !== this.#activeBackendTurnId() || this.#providerTurn?.ownsTurn === false)) return;
      // The same owner may have persisted its receipt before publication failed;
      // allow that replay to finish projection and the run-state transition.
    }
    const lifecycle = claudeCommandLifecycle(message);
    if (lifecycle) {
      this.#consumeCommandLifecycle(lifecycle);
      return;
    }
    if (message.type === "system" && message.session_id === this.binding.backendConversationId) {
      if (message.subtype === "compact_boundary") {
        this.#contextUsage.invalidate();
        this.#liveCompaction = liveCompaction(message.compact_metadata);
        return;
      }
      if (this.#backgroundActivity.consume(message)) {
        this.#emitBackgroundActivity();
        return;
      }
      if (message.subtype === "task_started") {
        if (liveReplyEvidence) this.#backgroundReplies.started(message);
        this.#tasksStartedThisQuery.add(message.task_id);
        if (this.#tasksStartedThisQuery.size > 4096) this.#tasksStartedThisQuery.delete(this.#tasksStartedThisQuery.values().next().value!);
      }
      if (message.subtype === "task_started" && this.#backgroundActivity.observeTaskStarted(message)) {
        this.#emitBackgroundActivity();
      }
      if (message.subtype === "task_started" && !message.ambient && !message.skip_transcript &&
          (message.spawn_depth === undefined || message.spawn_depth === 1) && message.tool_use_id &&
          message.task_type === "local_agent") {
        this.#settings.writeTaskStarted(this.#scope, this.binding.applicationThreadId, this.binding.backendConversationId, {
          nativeTaskId: message.task_id, nativeToolUseId: message.tool_use_id,
          description: boundDisplayText(message.description).text, now: this.#now(),
        });
      }
      if (liveReplyEvidence && message.subtype === "task_updated") this.#backgroundReplies.updated(message);
      if (message.subtype === "task_updated" &&
          (message.patch.status === "completed" || message.patch.status === "failed" || message.patch.status === "killed")) {
        this.#consumeTaskTerminal({ nativeTaskId: message.task_id,
          status: message.patch.status === "killed" ? "stopped" : message.patch.status });
        if (this.#backgroundActivity.settleTask(message.task_id)) {
          this.#emitBackgroundActivity();
        }
        return;
      }
      if (message.subtype === "task_notification") {
        if (liveReplyEvidence) this.#backgroundReplies.notified(message);
        if (!message.ambient && !message.skip_transcript) {
          // A fresh query (a resume, not a reattachment) cannot end a task it
          // never started: Claude is reporting work the previous process left
          // unfinished. An in-process worker restart says so explicitly.
          const orphaned = message.reason === "worker_restart" ||
            (message.status !== "completed" && this.#session.reattached !== true && !this.#tasksStartedThisQuery.has(message.task_id));
          this.#consumeTaskTerminal({ nativeTaskId: message.task_id, nativeToolUseId: message.tool_use_id, status: message.status });
          this.#taskNotificationPending = true;
          if (orphaned) this.#noticeOrphanedTask(message.task_id, message.uuid);
        }
        if (this.#backgroundActivity.settleTask(message.task_id)) {
          // Reevaluate idle retirement only after the durable receipt above.
          // Inventory remains exactly the provider's latest replacement level.
          this.#emitBackgroundActivity();
        }
        return;
      }
    }
    const operationalNotice = this.#operationalNotices.project(
      message,
      this.#now,
    );
    if (operationalNotice) {
      this.#emit({ type: "notice", notice: operationalNotice });
    }
    if (message.type === "conversation_reset") {
      this.#usageAccounting?.reset();
      this.#invalidateProjection("claude_conversation_reset_unsupported");
      return;
    }
    if (
      message.type === "system" &&
      message.subtype === "local_command_output"
    ) {
      this.#invalidateProjection("claude_local_command_output_unsupported");
      return;
    }
    if (
      message.type === "system" &&
      message.subtype === "model_refusal_fallback"
    ) {
      this.#consumeModelFallback(message);
      return;
    }
    if (
      message.type === "system" &&
      message.subtype === "status" &&
      message.permissionMode
    ) {
      this.#recordPermissionModeEvidence(message.permissionMode, "status");
    }
    // Only exact native input evidence proves which turn consumed a Sedes
    // input: its `started` frame, or a consumption stamp. Unstamped output
    // belongs to whatever turn Claude is running.
    if (message.type === "stream_event" || message.type === "assistant" || message.type === "result") {
      // Hosted external meta turns can echo their input UUID. It identifies
      // provider work, never a Sedes submission or the root of a later Steer.
      const consumed = claudeResultUserMessageIds(message).filter(id => !this.#providerTurn?.inputUuids?.has(id));
      const endsTurn = message.type === "result" && !claudeResultIsNotificationDrain(message);
      if (endsTurn) this.#checkSteerPlacement(consumed);
      // A stamp still places a steer whose start this attachment never saw.
      for (const operationId of consumed) {
        // Persist native evidence even if transport admission timed out and the
        // in-memory waiter has gone away; reconciliation can then use history.
        const associated = this.#settings.associateSteerOperation(this.#scope, this.binding.applicationThreadId, operationId, consumed[0]!);
        if (associated && this.#messages.some(({ uuid }) => uuid === operationId)) {
          const previous = this.#projection.snapshot;
          this.#refreshProjection(true);
          this.#emitProjectionDelta(previous, this.#projection.snapshot);
        }
        this.#materializePendingUser(operationId, consumed[0]);
      }
      const outputMessageId = modelOutputMessageId(message);
      if (consumed.length === 0 && outputMessageId !== undefined) this.#observeProviderOutput(outputMessageId);
      if (this.#providerTurn && (!liveReplyEvidence || consumed.length)) this.#providerTurn.replyEvidenceLost = true;
      if (!endsTurn && consumed.length > 0) this.#nativeTurnRoot ??= consumed[0];
    }
    if (
      message.type === "system" &&
      message.subtype === "session_state_changed"
    ) {
      this.#consumeProviderState(message.state);
      return;
    }
    if (message.type === "result") {
      this.#flushDirtyPartialItems();
      this.#consumeResult(message, liveReplyEvidence);
      this.#refreshContextUsage();
      // Claude's running turn ended here, whatever turn Sedes settled.
      if (!claudeResultIsNotificationDrain(message)) this.#nativeTurnRoot = undefined;
      return;
    }
    if (message.type === "stream_event") {
      this.#consumePartial(message);
      if (message.event.type === "message_stop") this.#refreshContextUsage();
      return;
    }
    if (message.type !== "user" && message.type !== "assistant") return;
    // Synthetic rows from external sources are visible in native history.
    // Internal notes stay hidden except for the summary after a compaction.
    const externalInput = message.type === "user" && claudeMessageHasVisibleExternalOrigin(message.origin);
    if (message.type === "user" && message.isSynthetic === true && !externalInput &&
        (message.origin !== undefined || this.#liveCompaction === undefined)) return;
    // Claude Code streams a compaction's summary right after its boundary, as
    // a synthetic user row; history marks the same row as the summary.
    const compaction = externalInput ? undefined : this.#liveCompaction;
    if (!externalInput) this.#liveCompaction = undefined;
    const compactSummary = compaction !== undefined && message.type === "user" && message.isSynthetic === true;
    // Stream order places external context before the exact native result.
    // A terminal result clears this root, so later external input cannot
    // inherit a failed/interrupted Sedes turn lacking a terminal assistant.
    const absorbedMidTurn = externalInput && message.type === "user" && message.isSynthetic === true &&
      (this.#runState === "running" || this.#runState === "stopping") && this.#nativeTurnRoot !== undefined &&
      this.#turnConsuming([this.#nativeTurnRoot]) !== undefined;
    const sessionMessage = liveSessionMessage(message, compactSummary, absorbedMidTurn);
    if (!sessionMessage) {
      this.#emit({
        type: "resnapshot_required",
        reason: "ambiguous_correlation",
      });
      return;
    }
    if (message.type === "assistant" && message.supersedes) {
      this.#rewriteProjection(message.supersedes);
    }
    if (message.type === "assistant") {
      const messageId = message.message.id;
      for (const [key, partial] of this.#partialItems) {
        if (partial.messageId === messageId) this.#partialItems.delete(key);
      }
      if (this.#partialItems.size === 0) this.#clearPartialFlushTimer();
    }
    if (message.type === "user" && message.uuid &&
        this.#settings.listSteerOperations(this.#scope, this.binding.applicationThreadId).get(message.uuid) === null) {
      // A replay/echo of queued input does not establish which turn consumes it.
      // Wait for Claude's exact start or stamp, or the owner's retained evidence.
      return;
    }
    if (message.type === "user" && !this.#messages.some(({ uuid }) => uuid === sessionMessage.uuid)) {
      await this.#publishArrivingViewedImages(sessionMessage);
      if (this.#closed || this.#projectionInvalidated) return;
    }
    if (!this.#messages.some(({ uuid }) => uuid === sessionMessage.uuid)) {
      if (message.type === "assistant") {
        const ordinary = liveReplyEvidence && !message.error && !message.aborted && !message.resume_reason && !message.context_usage && !message.usage_report &&
          message.message.model !== "<synthetic>";
        if (this.#providerTurn) {
          this.#providerTurn.responded = true;
          if (!ordinary) this.#providerTurn.replyEvidenceLost = true;
        }
        if (liveReplyEvidence) {
          const launchOwner = ordinary ? this.#providerTurn ?? this.#nativeTurnRoot : undefined;
          this.#backgroundReplies.assistant(message, launchOwner);
        }
      }
      const previous = this.#projection;
      const index = compactSummary && compaction
        ? this.#compactionSummaryIndex(sessionMessage.uuid, compaction) : this.#messages.length;
      this.#messages.splice(index, 0, sessionMessage);
      const providerTurn = this.#providerTurn;
      if (providerTurn?.startIndex !== undefined && index < providerTurn.startIndex) providerTurn.startIndex += 1;
      if (index === this.#messages.length - 1) {
        this.#projectionMessages.push(sessionMessage);
        this.#refreshProjection();
        const turnId = this.#projection.snapshot.orderedBackendTurnIds.at(-1);
        if (externalInput && message.type === "user" && message.isSynthetic === true && turnId &&
            previous.snapshot.turnsById[turnId] === undefined) {
          this.#providerTurn = { startIndex: index, inputUuids: this.#externalProviderInputs(turnId), ownsTurn: true };
          this.#nativeTurnRoot = undefined;
          this.#taskNotificationPending = false;
          this.#setRunState("running", true);
        }
        this.#usage = mergeUsage(this.#projection.usage ?? {}, this.#usage);
        const liveToolUse = message.type === "assistant" && this.#messages.some(row => {
          if (row.type !== "assistant" || !isRecord(row.message) || row.message.id !== message.message.id) return false;
          return row.message.stop_reason === "tool_use" || Array.isArray(row.message.content) &&
            row.message.content.some(block => isRecord(block) && block.type === "tool_use");
        });
        this.#emitProjectionDelta(previous.snapshot, this.#projection.snapshot, undefined, liveToolUse);
      } else {
        // The summary precedes the output the compaction preserved, as it
        // does in history; items already published move.
        this.#historyCursorNonce = randomBytes(16).toString("base64url");
        this.#refreshProjection(true);
        this.#usage = mergeUsage(this.#projection.usage ?? {}, this.#usage);
        this.#emit({ type: "resnapshot_required", reason: "history_changed" });
      }
      if (!compactSummary && message.type === "user" && [...this.#projection.nativeUserMessageUuidByBackendTurnId.values()].includes(message.uuid!)) {
        this.#beginSedesTurn(message.uuid!);
      }
      this.#emit({ type: "usage_changed", usage: this.#usage });
    }
    // Retained replay can repeat an already-projected message whose accounting
    // transaction failed. Retry just this message before acknowledging delivery.
    const usageTurnId = this.#usageTurnByMessageUuid.get(sessionMessage.uuid);
    if (usageTurnId && !this.#inheritedUsage?.turns.some(turn => turn.backendTurnId === usageTurnId)) {
      this.#usageAccounting?.message(sessionMessage, usageTurnId, "live");
    }
    if (message.type === "user" && message.uuid) {
      const submission = this.#submissions.get(message.uuid);
      if (submission) {
        submission.accepted = true;
        submission.accept();
      }
    }
    if (compactSummary) this.#refreshContextUsage();
  }

  #refreshContextUsage(): void {
    if (!this.#archiveMaintenance && this.#initialProjectionReady && !this.#closed && !this.#projectionInvalidated && !this.#session.closed) this.#contextUsage.refresh();
  }

  /** On resume Claude stops or fails background work the previous process
   * left unfinished and may relaunch it. Name each task, since its bookend
   * alone reads like an ordinary stop and its result never arrives. */
  #noticeOrphanedTask(nativeTaskId: string, uuid: string): void {
    const description = this.#settings.listTaskLifecycleReceipts(this.#scope, this.binding.applicationThreadId, this.binding.backendConversationId)
      .find(receipt => receipt.nativeTaskId === nativeTaskId)?.description;
    this.#emit({ type: "notice", notice: {
      id: `claude-task-orphaned:${uuid}`.slice(0, 160),
      tone: "warning",
      message: boundDisplayText(`Background task ${description ? `"${description}"` : nativeTaskId} did not finish before the previous Claude session ended, and its result was not reported. Claude may restart it; check its output before relying on it.`),
      createdAt: new Date(this.#now()).toISOString(),
    } });
  }

  #consumeTaskTerminal(input: {
    nativeTaskId: string; nativeToolUseId?: string; status: "completed" | "failed" | "stopped";
  }): void {
    const changed = this.#settings.writeTaskTerminal(this.#scope, this.binding.applicationThreadId, this.binding.backendConversationId,
      { ...input, now: this.#now() });
    if (!changed) return;
    const previous = this.#projection.snapshot;
    this.#refreshProjection();
    this.#emitProjectionDelta(previous, this.#projection.snapshot);
    // A child can outlive the latest window. Invalidate loaded history pages
    // so their next fetch projects the new receipt on its exact original turn.
    if (JSON.stringify(previous) === JSON.stringify(this.#projection.snapshot)) this.#emit({ type: "resnapshot_required", reason: "history_changed" });
  }

  #consumeModelFallback(
    message: Extract<
      SDKMessage,
      { readonly type: "system"; readonly subtype: "model_refusal_fallback" }
    >,
  ): void {
    this.#contextUsage.invalidate();
    this.#rewriteProjection(message.retracted_message_uuids ?? []);
    if (message.scope !== "local") {
      this.#effectiveModel =
        message.direction === "revert"
          ? message.original_model
          : message.fallback_model;
      this.#emit({
        type: "capabilities_changed",
        capabilities: this.#capabilities(),
      });
    }
  }

  #rewriteProjection(retractedUuids: readonly string[]): void {
    this.#partialItems.clear();
    this.#clearPartialFlushTimer();
    this.#partialMessage = undefined;
    if (retractedUuids.length) this.#loseReplyObservation();
    const retracted = new Set(retractedUuids);
    if (!this.#initialHistoryLoaded) {
      for (const uuid of retracted) {
        this.#startupSupersededMessageUuids.add(uuid);
      }
    }
    if (retracted.size > 0) {
      for (let index = this.#messages.length - 1; index >= 0; index -= 1) {
        if (retracted.has(this.#messages[index]!.uuid)) {
          this.#messages.splice(index, 1);
        }
      }
    }
    this.#historyCursorNonce = randomBytes(16).toString("base64url");
    this.#refreshProjection(true);
    this.#emit({
      type: "resnapshot_required",
      reason: "contradictory_state",
    });
  }

  /**
   * Where a live compaction summary goes. The native reader relinks rows a
   * compaction preserved after its summary (their anchor); they are the
   * newest rows this attachment holds.
   */
  #compactionSummaryIndex(summaryUuid: string, compaction: LiveCompaction): number {
    const end = this.#messages.length;
    if (compaction.anchorUuid !== summaryUuid) return end;
    if (compaction.preservedUuids) {
      let index = end;
      while (index > 0 && compaction.preservedUuids.has(this.#messages[index - 1]!.uuid)) index -= 1;
      return index;
    }
    const head = this.#messages.findIndex(({ uuid }) => uuid === compaction.preservedHeadUuid);
    return head >= 0 ? head : end;
  }

  /**
   * A fresh launch proves that the process which ran a trailing unfinished
   * turn is gone: no result will settle it. Claude Code may close it with a
   * synthetic row when it resumes, but not necessarily before this read. The
   * new process can report `running` while handling Sedes' startup message;
   * that does not revive the old turn. Close it in the initial baseline so
   * a later idle or input event cannot announce old process loss as a new
   * completion. A reattached query may still be running its turn and never
   * enters this path.
   */
  #closeProcessLostTurn(backendTurnId: string | undefined): void {
    if (backendTurnId === undefined || this.#closed || this.#projectionInvalidated) return;
    const previous = this.#projection.snapshot;
    if (previous.turnsById[backendTurnId]?.status !== "in_progress" ||
        this.#settings.findTerminalReceipt(this.#scope, { applicationThreadId: this.binding.applicationThreadId, backendTurnId })) return;
    const terminalAt = this.#now();
    this.#settings.writeTerminalReceipt(this.#scope, this.binding.applicationThreadId, {
      backendTurnId, status: "interrupted", providerTerminalReason: CLAUDE_PROCESS_LOST_REASON,
      terminalAt, now: terminalAt,
    });
    this.#refreshProjection(true);
    this.#emitProjectionDelta(previous, this.#projection.snapshot, backendTurnId);
    if (previous.orderedBackendTurnIds.at(-1) !== backendTurnId) return;
    this.#providerTurn = undefined;
    this.#setRunState(this.#projection.snapshot.runState);
  }

  #installInitialMessages(messages: readonly SessionMessage[]): void {
    assertClaudeHistorySession(messages, this.binding.backendConversationId);
    const merged = messages
      .filter(
        ({ uuid }) =>
          uuid !== this.#session.startupProbeUuid &&
          !this.#startupSupersededMessageUuids.has(uuid),
      )
      .map(copySessionMessage);
    const seen = new Set(merged.map(({ uuid }) => uuid));
    for (const message of this.#messages) {
      if (
        !seen.has(message.uuid) &&
        !this.#startupSupersededMessageUuids.has(message.uuid)
      ) {
        merged.push(copySessionMessage(message));
        seen.add(message.uuid);
      }
    }
    this.#messages.splice(0, this.#messages.length, ...merged);
    this.#startupSupersededMessageUuids.clear();
    this.#initialHistoryLoaded = true;
    this.#refreshProjection(true);
    this.#usage = this.#projection.usage ?? {};
    this.#captureHistoryUsage();
    this.#runState = this.#projection.snapshot.runState;
    const activeTurn = this.#projection.snapshot.activeBackendTurnId === undefined ? undefined
      : this.#projection.snapshot.turnsById[this.#projection.snapshot.activeBackendTurnId];
    // A retained query may have emitted its start and first input stamp before
    // this attachment. Restore its running Sedes root for later absorbed input.
    this.#nativeTurnRoot = this.#session.reattached === true && this.#runState === "running" && activeTurn?.completionCorrelations?.length
      ? this.#projection.nativeUserMessageUuidByBackendTurnId.get(activeTurn.backendTurnId) ?? activeTurn.completionCorrelations[0]
      : undefined;
    // Attaching during a turn Claude started: its result carries no Sedes input.
    this.#providerTurn = this.#runState === "running" && activeTurn && !activeTurn.completionCorrelations?.length
      ? { ownsTurn: true, inputUuids: this.#externalProviderInputs(activeTurn.backendTurnId) } : undefined;
  }

  #captureHistoryUsage(): void {
    this.#usageAccounting?.messages(this.#messages.flatMap(message => {
      const backendTurnId = this.#usageTurnByMessageUuid.get(message.uuid);
      return backendTurnId && !this.#inheritedUsage?.turns.some(turn => turn.backendTurnId === backendTurnId)
        ? [{message, backendTurnId}] : [];
    }), "history");
  }

  #invalidateProjection(code: string): BackendError {
    const error = new BackendError({
      category: "incompatible_protocol",
      retryable: false,
      crossedSubmissionBoundary: true,
      safeMessage:
        "Claude changed the native conversation in a way this attachment cannot safely project.",
      backendCode: code,
    });
    if (this.#projectionInvalidated) return error;
    this.#contextUsage.close();
    this.#viewedImages.close();
    this.#partialItems.clear();
    this.#clearPartialFlushTimer();
    this.#partialMessage = undefined;
    this.#projectionInvalidated = true;
    this.#controlLifetime.abort();
    this.#usageAccounting?.close();
    this.#invalidateBackgroundActivity();
    this.#emit({
      type: "resnapshot_required",
      reason: "contradictory_state",
    });
    this.#setRunState("disconnected");
    this.#emit({
      type: "resnapshot_required",
      reason: "provider_handle_closed",
    });
    for (const submission of this.#submissions.values()) {
      if (!submission.accepted) submission.reject(error);
    }
    // No replacement attachment adopts this query: a remote owner retires it
    // once quiescent instead of keeping it resident after the failure.
    this.#closePromise = this.#session
      .close({ reason: "evicted" })
      .catch(this.#onError)
      .finally(() => this.#releaseAdmission());
    this.#interactions.close();
    return error;
  }

  #captureResultUsage(message: SDKResultMessage): void {
    if (!this.#usageAccounting) return;
    this.#inheritedUsage = this.#projection.inheritedUsage ?? this.#inheritedUsage;
    this.#usageAccounting?.registerTurns(this.#projection.usageTurns, this.#inheritedUsage);
    for (const [turnId, uuid] of this.#projection.nativeUserMessageUuidByBackendTurnId) this.#usageTurnByInputUuid.set(uuid, turnId);
    for (const turn of this.#projection.usageTurns) {
      for (const correlation of turn.completionCorrelations ?? []) this.#usageTurnByInputUuid.set(correlation, turn.backendTurnId);
    }
    const turns = new Set(claudeResultUserMessageIds(message).flatMap((uuid) => {
      const id = this.#usageTurnByInputUuid.get(uuid); return id ? [id] : [];
    }));
    if (turns.size === 1) this.#usageAccounting?.result(message, [...turns][0]!);
  }

  #consumeResult(message: SDKResultMessage, liveReplyEvidence: boolean): void {
    const consumedRun = liveReplyEvidence ? this.#backgroundReplies.consume(message) : undefined;
    const startupProbeUuid = this.#session.startupProbeUuid;
    if (startupProbeUuid !== undefined && claudeResultUserMessageIds(message).includes(startupProbeUuid)) {
      this.#startupSettled = true;
    }
    this.#usageAccounting?.admitQuery(this.#session.startupProbeUuid, this.#session.reattached === true);
    // Only an applied or reattach-confirmed effort attributes usage, and only to
    // the confirmed model's row; unknown stays null.
    this.#usageAccounting?.pipeline(message, this.#effectiveEffort ?? null, this.#effectiveModel ?? null);
    this.#captureResultUsage(message);
    const correlatedIds = claudeResultUserMessageIds(message);
    // A turn Claude started itself carries no Sedes input identity. Its result
    // ends only its own confirmed boundary, never an earlier application turn.
    if (this.#providerTurn && correlatedIds.every(id => this.#providerTurn?.inputUuids?.has(id))) {
      // Coalesced notification drains emit empty zero-turn receipts first.
      const expected = [...(this.#providerTurn.inputUuids?.keys() ?? [])];
      if (!claudeResultIsUnrelated(message, expected)) this.#endProviderTurn(message, consumedRun);
      return;
    }
    const activeId = this.#activeBackendTurnId();
    // Persistent output is correlated by the owner's exact user-message event.
    // A send awaiting admission must not hide a terminal result for older work.
    const pendingIds = this.#session.lifetime === "persistent_service" ? [] : [...this.#submissions]
      .filter(([, submission]) => !submission.accepted && !submission.steering)
      .map(([id]) => id);
    // The turn holding a result's native input identity is the one it settles,
    // wherever that turn is: a mid-turn compaction adds rows after its prompt.
    const archiveRecovery = this.#settlingArchiveEvent;
    const consumingTurnId = this.#turnConsuming(correlatedIds) ?? (archiveRecovery && correlatedIds.length
      ? this.#projectLatest(this.#messages).usageTurns.find(turn => turn.completionCorrelations?.some(id => correlatedIds.includes(id)))?.backendTurnId
      : undefined);
    const expectedIds = consumingTurnId !== undefined ? correlatedIds : [...pendingIds,
      ...(activeId ? this.#projection.snapshot.turnsById[activeId]?.completionCorrelations ?? [] : [])];
    if (claudeResultIsUnrelated(message, expectedIds)) {
      if (archiveRecovery && !claudeResultIsNotificationDrain(message) &&
          correlatedIds.some(id => id !== startupProbeUuid && this.#settings.hasOperationSnapshot(this.#scope, {
            applicationThreadId: this.binding.applicationThreadId, applicationOperationId: id,
          }))) throw new Error("claude_archive_terminal_turn_unproven");
      return;
    }
    const operationId = this.#resultSubmissionOperationId(message);
    if (operationId) this.#materializePendingUser(operationId);
    // Without a live turn, an uncorrelated result has no application turn to
    // settle; attributing it to the previous turn would forge its receipt.
    if (correlatedIds.length === 0 && this.#runState !== "running" && this.#runState !== "stopping") return;
    const backendTurnId = consumingTurnId ?? this.#turnConsuming(correlatedIds) ?? this.#activeBackendTurnId();
    if (archiveRecovery && backendTurnId && terminalReceiptStatus(message)) this.#archiveResultTurns.add(backendTurnId);
    // A result for an earlier input's turn does not end a later input's run.
    const settlesRun = backendTurnId === undefined || this.#endsForegroundRun(backendTurnId);
    this.#captureResultUsage(message);
    const priorReceipt = backendTurnId
      ? this.#settings.findTerminalReceipt(this.#scope, {
          applicationThreadId: this.binding.applicationThreadId,
          backendTurnId,
        })
      : undefined;
    // Main can persist a result just before losing its remote acknowledgement.
    // Replaying that receipt must not add the same cumulative usage twice.
    if (priorReceipt?.providerResultUuid === message.uuid) {
      if (!settlesRun) return;
      this.#terminalResultRevision++;
      this.#setRunState(priorReceipt.status === "failed" ? "failed" : "idle");
      return;
    }
    const terminalStatus = terminalReceiptStatus(message);
    if (terminalStatus) {
      if (settlesRun) this.#terminalResultRevision++;
      let settledStatus: ClaudeTerminalStatus = terminalStatus;
      if (backendTurnId) {
        const previous = this.#projection;
        settledStatus = this.#writeTerminalResult(backendTurnId, message);
        this.#refreshProjection();
        if (settlesRun && consumedRun?.boundary && correlatedIds.length && consumingTurnId === backendTurnId) {
          this.#backgroundReplies.settleBoundary(consumedRun.boundary);
        }
        if (liveReplyEvidence && settledStatus === "completed" && consumingTurnId === backendTurnId && correlatedIds[0] &&
            (message.origin === undefined || message.origin.kind === "human")) {
          this.#backgroundReplies.settleLaunches(correlatedIds[0], backendTurnId, [], this.#projection.backendTurnIdByMessageUuid);
        }
        this.#emitProjectionDelta(previous.snapshot, this.#projection.snapshot, backendTurnId);
      }
      if (settlesRun) this.#setRunState(settledStatus === "failed" ? "failed" : "idle");
    }
  }

  #writeTerminalResult(backendTurnId: string, message: SDKResultMessage): ClaudeTerminalStatus {
    const status = terminalReceiptStatus(message);
    const terminalAt = this.#now();
    try {
      return this.#settings.writeTerminalReceipt(this.#scope, this.binding.applicationThreadId, {
        backendTurnId, status,
        ...(status === "failed" ? { failureMessage: turnFailure(terminalFailureMessage(message)).message.text } : {}),
        providerTerminalReason: message.terminal_reason ?? message.subtype,
        providerResultUuid: message.uuid, terminalAt, now: terminalAt,
      }).status;
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "claude_terminal_receipt_status_conflict") throw error;
      // Receipts are write-once, including when a retained result is replayed.
      const existing = this.#settings.findTerminalReceipt(this.#scope, {
        applicationThreadId: this.binding.applicationThreadId, backendTurnId,
      });
      if (!existing) throw error;
      console.warn("claude_terminal_receipt_conflict_kept_first", {
        keptStatus: existing.status, conflictingStatus: status,
      });
      this.#onError(error);
      return existing.status;
    }
  }

  /** The turn whose native input identity a result names, newest first. */
  #turnConsuming(inputIds: readonly string[]): string | undefined {
    if (inputIds.length === 0) return undefined;
    const turns = this.#projection.usageTurns;
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const turn = turns[index]!;
      if (turn.completionCorrelations?.some((id) => inputIds.includes(id))) return turn.backendTurnId;
    }
    return undefined;
  }

  /** No later turn carries an input of its own, so this result ends the run. */
  #endsForegroundRun(backendTurnId: string): boolean {
    const { orderedBackendTurnIds, turnsById } = this.#projection.snapshot;
    const index = orderedBackendTurnIds.indexOf(backendTurnId);
    return index >= 0 && orderedBackendTurnIds.slice(index + 1)
      .every((turnId) => !turnsById[turnId]?.completionCorrelations?.length);
  }

  #materializePendingUser(operationId: string, nativeTurnRootUuid?: string): void {
    // The persistent owner emits the exact admitted user row where Claude
    // started or stamped it.
    if (this.#session.lifetime === "persistent_service") return;
    const submission = this.#submissions.get(operationId);
    if (!submission) return;
    if (submission.steering) {
      if (!nativeTurnRootUuid) return;
      this.#settings.associateSteerOperation(this.#scope, this.binding.applicationThreadId, operationId, nativeTurnRootUuid);
    }
    if (!this.#messages.some(({ uuid }) => uuid === operationId)) {
      const previous = this.#projection;
      this.#messages.push({
        type: "user",
        uuid: operationId,
        session_id: this.binding.backendConversationId,
        message: { role: "user", content: submission.nativeText },
        parent_tool_use_id: null,
        parent_agent_id: null,
      });
      this.#projectionMessages.push(this.#messages.at(-1)!);
      this.#refreshProjection();
      this.#emitProjectionDelta(previous.snapshot, this.#projection.snapshot);
      if ([...this.#projection.nativeUserMessageUuidByBackendTurnId.values()].includes(operationId)) {
        this.#beginSedesTurn(operationId);
      }
    }
    submission.accepted = true;
    submission.accept();
  }

  #resultSubmissionOperationId(message: SDKResultMessage): string | undefined {
    const correlatedIds = claudeResultUserMessageIds(message);
    return correlatedIds.find(id => this.#submissions.get(id)?.accepted === false) ??
      correlatedIds.find(id => this.#submissions.has(id));
  }

  /** `started` is emitted when Claude dequeues an input into a turn. */
  #consumeCommandLifecycle(lifecycle: NonNullable<ReturnType<typeof claudeCommandLifecycle>>): void {
    if (lifecycle.commandUuid === this.#session.startupProbeUuid &&
        (lifecycle.state === "completed" || lifecycle.state === "cancelled" ||
          lifecycle.state === "discarded" || lifecycle.state === "refused")) {
      this.#startupSettled = true;
    }
    if (lifecycle.state === "refused") {
      // Declined before queueing: it never runs in this session.
      const refused = this.#submissions.get(lifecycle.commandUuid);
      if (!refused || refused.accepted) return;
      this.#submissions.delete(lifecycle.commandUuid);
      if (refused.steering) this.#settings.forgetUnconsumedSteerOperation(this.#scope, this.binding.applicationThreadId, lifecycle.commandUuid);
      refused.reject(claudeError("rejected", "Claude declined this input before queueing it. It was not sent.", "claude_submission_refused"));
      return;
    }
    if (lifecycle.state === "cancelled") {
      this.#withdrawUnstartedSubmission(lifecycle.commandUuid);
      return;
    }
    if (lifecycle.state !== "started") return;
    const submission = this.#submissions.get(lifecycle.commandUuid);
    if (submission) submission.started = true;
    // The startup probe and inputs this attachment did not send are ignored.
    if (!submission) return;
    if (!submission.steering) {
      this.#nativeTurnRoot = lifecycle.commandUuid;
      if (!submission.accepted && !submission.observationEnded) this.#materializePendingUser(lifecycle.commandUuid);
      return;
    }
    if (submission.accepted) return;
    // Claude starts a steer exactly where it takes it, before its next model
    // request. Before the running turn's result it joins that turn here;
    // otherwise it starts the next turn, or takes over a turn Claude started
    // itself. Like a stamp, this exact evidence also accepts a steer whose
    // observation ended. The persistent owner places its own steers.
    const root = this.#nativeTurnRoot ?? lifecycle.commandUuid;
    this.#nativeTurnRoot = root;
    if (this.#session.lifetime === "persistent_service") return;
    rememberBounded(this.#steerStartsAwaitingResult, lifecycle.commandUuid, root);
    this.#materializePendingUser(lifecycle.commandUuid, root);
  }

  /**
   * Stream order placed each steer at its `started` frame; the result that
   * ends the turn names every input the turn consumed. Agreement needs
   * nothing more. A contradiction (a steer named with none of its recorded
   * turn's inputs, or a started steer the result omits) is logged. It never
   * rewrites the recorded placement or resends anything: history and
   * reconciliation keep deciding.
   */
  #checkSteerPlacement(consumed: readonly string[]): void {
    const steers = this.#settings.listSteerOperations(this.#scope, this.binding.applicationThreadId);
    const misplaced = consumed.filter(id => {
      const root = steers.get(id);
      return typeof root === "string" && !consumed.includes(root);
    });
    const unnamed = [...this.#steerStartsAwaitingResult.keys()].filter(id => !consumed.includes(id));
    this.#steerStartsAwaitingResult.clear();
    if (misplaced.length > 0 || unnamed.length > 0) steerPlacementConflict({ misplaced, unnamed });
  }

  /**
   * `cancelled` before `started` means Claude withdrew the input, as Stop
   * does for queued input, so it never ran. After `started` it instead ends
   * an interrupted turn the input belongs to, which its stamp names.
   */
  #withdrawUnstartedSubmission(operationId: string): void {
    const submission = this.#submissions.get(operationId);
    if (!submission || submission.accepted || submission.started || submission.observationEnded) return;
    this.#submissions.delete(operationId);
    rememberBounded(this.#withdrawnSubmissions, operationId, true);
    // The durable steer record stays until reconciliation reports the input
    // not sent, so a lost handle leaves it unknown rather than untracked.
    submission.reject(claudeWithdrawnError());

  }

  #hasSubmissionAwaitingStart(includeSteering: boolean): boolean {
    return [...this.#submissions.values()].some(submission =>
      (includeSteering || !submission.steering) && !submission.accepted &&
      !submission.admissionError && !submission.observationEnded);
  }

  /** Inputs this attachment sent that Claude has neither started nor settled. */
  #submissionsAwaitingStart(): string[] {
    return [...this.#submissions].flatMap(([operationId, submission]) =>
      !submission.accepted && !submission.started && !submission.admissionError &&
        !submission.observationEnded ? [operationId] : []);
  }

  #beginSedesTurn(rootUuid: string): void {
    // Until its result, a steer Claude starts joins this turn.
    this.#nativeTurnRoot = rootUuid;
    // A Sedes input can take over a turn Claude started, for example a steer
    // folded into a notification turn. Publish the new active turn either way.
    this.#providerTurn = undefined;
    this.#setRunState("running", true);
  }

  #beginProviderTurn(): void {
    this.#providerTurn = { startIndex: this.#messages.length, ownsTurn: false };
    this.#setRunState("running");
  }

  #endProviderTurn(result?: SDKResultMessage, consumedRun?: ClaudeConsumedBackgroundRun): void {
    const turn = this.#providerTurn;
    const previous = this.#projection.snapshot;
    // Exact result provenance can add or remove the inferred boundary. Decide
    // that first, so a receipt cannot land on the previous application turn.
    const boundaryChanged = turn ? this.#settleProviderBoundary(turn, result?.origin) : false;
    this.#refreshProjection(boundaryChanged);
    const activeId = this.#activeBackendTurnId();
    const ownedId = turn?.ownsTurn && activeId &&
      !this.#projection.snapshot.turnsById[activeId]?.completionCorrelations?.length ? activeId : undefined;
    // A continuation without its own turn cannot fail the older settled turn.
    // Only a receipt for a confirmed owner supplies the normalized outcome.
    let status: ClaudeTerminalStatus | undefined;
    if (result) this.#terminalResultRevision++;
    if (result && ownedId) {
      status = this.#writeTerminalResult(ownedId, result);
      this.#refreshProjection();
    }
    // Publish the exact terminal outcome before idle/failed, as for a Sedes
    // input. A drain with no result never creates completion evidence.
    if (turn && consumedRun?.boundary === turn) this.#backgroundReplies.settleBoundary(turn);
    const backendItemIds = ownedId && consumedRun?.launchBackendTurnIds && turn?.startIndex !== undefined && turn.responded &&
      !turn.inputUuids && !turn.replyEvidenceLost && status === "completed" ? this.#finalReplyItems(ownedId) : [];
    const proof = ownedId && consumedRun?.launchBackendTurnIds && backendItemIds.length
      ? { backendTurnId: ownedId, backendItemIds, launchBackendTurnIds: consumedRun.launchBackendTurnIds } : undefined;
    if (proof && turn) this.#backgroundReplies.settleLaunches(turn, proof.backendTurnId, proof.launchBackendTurnIds, this.#projection.backendTurnIdByMessageUuid);
    if (boundaryChanged) this.#emit({ type: "resnapshot_required", reason: "history_changed", ...(proof ? { providerStartedReply: proof } : {}) });
    else this.#emitProjectionDelta(previous, this.#projection.snapshot, ownedId, false, proof);
    this.#providerTurn = undefined;
    this.#setRunState(status === "failed" ? "failed" : "idle");
  }

  #finalReplyItems(backendTurnId: string): string[] {
    const { turnsById, itemsById } = this.#projection.snapshot;
    const turn = turnsById[backendTurnId];
    if (turn?.status !== "completed") return [];
    return turn.orderedBackendItemIds.filter(id => {
      const item = itemsById[id];
      return item?.semanticKind === "assistant_message" && item.status === "completed" && item.responsePhase === "final" && item.markdown.text.trim();
    });
  }

  /**
   * Opens a provider-started turn live. Provider history starts it at the
   * notification row, which Claude does not stream; both paths identify the
   * turn by its first response so reload keeps the same turn and items.
   */
  #openProviderBoundary(turn: ProviderTurn, messageId: string): void {
    this.#backgroundReplies.openBoundary(turn);
    const boundaryUuid = randomUUID();
    this.#providerTurnBoundaries.set(boundaryUuid, messageId);
    const previous = this.#projection.snapshot;
    const marker = this.#providerBoundaryMarker(boundaryUuid);
    turn.boundaryUuid = boundaryUuid;
    turn.ownsTurn = true;
    // A compaction before the first response belongs to this turn, as the
    // notification row that precedes its summary makes it in history.
    const compacted = turn.startIndex !== undefined && turn.startIndex < this.#messages.length &&
      this.#messages.slice(turn.startIndex).every(isCompactSummaryMessage);
    if (compacted) {
      this.#messages.splice(turn.startIndex!, 0, marker);
      this.#historyCursorNonce = randomBytes(16).toString("base64url");
      this.#refreshProjection(true);
      this.#emit({ type: "resnapshot_required", reason: "history_changed" });
    } else {
      this.#messages.push(marker);
      this.#projectionMessages.push(marker);
      this.#refreshProjection();
      this.#emitProjectionDelta(previous, this.#projection.snapshot);
    }
    this.#setRunState(this.#runState === "stopping" ? "stopping" : "running", true);
  }

  /** Exact result provenance confirms a boundary inferred from notification
   * frames. A visible external input already supplies its native boundary. */
  #settleProviderBoundary(turn: ProviderTurn, origin: unknown): boolean {
    if (turn.startIndex === undefined || turn.inputUuids !== undefined) return false;
    const notification = typeof origin === "object" && origin !== null && !Array.isArray(origin)
      ? Reflect.get(origin, "kind") === "task-notification" : undefined;
    const boundaryUuid = turn.boundaryUuid;
    let revised = false;
    if (boundaryUuid !== undefined && (notification === false || !turn.responded)) {
      // Without a visible input, a non-notification turn or one stopped
      // before its first complete response has no separate history boundary.
      const index = this.#messages.findIndex(({ uuid }) => uuid === boundaryUuid);
      if (index >= 0) this.#messages.splice(index, 1);
      this.#providerTurnBoundaries.delete(boundaryUuid);
      turn.boundaryUuid = undefined;
      turn.ownsTurn = false;
      revised = true;
    } else if (boundaryUuid === undefined && notification === true && turn.responded && turn.messageId !== undefined) {
      const inserted = randomUUID();
      this.#providerTurnBoundaries.set(inserted, turn.messageId);
      turn.boundaryUuid = inserted;
      this.#messages.splice(Math.min(turn.startIndex, this.#messages.length), 0, this.#providerBoundaryMarker(inserted));
      turn.ownsTurn = true;
      revised = true;
    }
    if (revised) this.#historyCursorNonce = randomBytes(16).toString("base64url");
    return revised;
  }

  #providerBoundaryMarker(uuid: string): SessionMessage {
    return { type: "system", uuid, session_id: this.binding.backendConversationId,
      message: {}, parent_tool_use_id: null, parent_agent_id: null };
  }

  /** Model output with no Sedes input stamp while no turn is live. */
  #observeProviderOutput(messageId: string): void {
    if (!this.#initialHistoryLoaded) return;
    if (this.#runState !== "running" && this.#runState !== "stopping") this.#beginProviderTurn();
    const turn = this.#providerTurn;
    if (!turn || turn.messageId !== undefined) return;
    turn.messageId = messageId;
    if (turn.inputUuids !== undefined) return;
    // A finished background task's notification starts its own turn in
    // provider history. Open it live; the result's provenance confirms it.
    if (turn.startIndex !== undefined && (this.#taskNotificationPending || this.#backgroundReplies.hasRemainingNotice())) {
      this.#taskNotificationPending = false;
      this.#openProviderBoundary(turn, messageId);
    }
  }

  #consumeProviderState(state: "idle" | "running" | "requires_action"): void {
    const previous = this.#providerState;
    this.#providerState = state;
    this.#providerStateReported = true;
    if (this.#initialHistoryLoaded && this.#activeCompaction === undefined) {
      if (state !== "idle") {
        // Claude began work while no Sedes input is awaiting its turn: a task
        // notification or peer hand-back started this turn. Handling this
        // launch's startup message is not a turn; output still starts one.
        if (previous === "idle" && this.#startupSettled && this.#runState !== "running" && this.#runState !== "stopping" &&
            !this.#hasSubmissionAwaitingStart(true)) this.#beginProviderTurn();
      } else if (this.#providerTurn && this.#providerTurn.messageId === undefined &&
          !this.#providerTurn.responded && !this.#providerTurn.ownsTurn) {
        // Only an empty drain can finish without a result. Once native output
        // or history establishes a turn, idle cannot discard its result owner.
        this.#endProviderTurn();

      }
    }
    if ((previous === "idle") !== (state === "idle")) {
      // Retirement eligibility follows Claude's own state; re-evaluate it.
      this.#emitBackgroundActivity();
    }
  }

  #consumePartial(
    message: Extract<SDKMessage, { readonly type: "stream_event" }>,
  ): void {
    const activeBackendTurnId = this.#activeBackendTurnId();
    if (!activeBackendTurnId || message.parent_tool_use_id !== null) return;
    const event = message.event;
    if (event.type === "message_start") {
      const turn = this.#projection.snapshot.turnsById[activeBackendTurnId];
      this.#partialMessage = turn ? {
        id: event.message.id,
        nextSourceOrder: Math.max(-2, ...turn.orderedBackendItemIds.map(id => this.#projection.snapshot.itemsById[id]!.sourceOrder)
          .filter(order => order % 2 === 0)) + 2,
      } : undefined;
      return;
    }
    const stream = this.#partialMessage;
    if (!stream) return;
    const messageId = stream.id;
    if (event.type === "content_block_start") {
      const block = event.content_block;
      if (block.type !== "text" && block.type !== "thinking") {
        // Tools and other blocks take their slot on completion.
        stream.nextSourceOrder += 2;
        return;
      }
      const progressUpdate = block.type === "thinking" && usesClaudeProgressUpdates(message);
      const semanticKind: "assistant_message" | "reasoning" = block.type === "text" || progressUpdate
        ? "assistant_message" : "reasoning";
      const text = block.type === "text" ? block.text : block.thinking;
      const backendItemId = partialItemId(
        this.binding.backendConversationId,
        messageId,
        event.index,
        semanticKind,
      );
      const partial = {
        backendItemId,
        backendTurnId: activeBackendTurnId,
        messageId,
        blockIndex: event.index,
        semanticKind,
        blockType: block.type,
        sourceOrder: stream.nextSourceOrder,
        waitingForUpdateText: progressUpdate && !text.trim(),
        text,
        dirty: false,
        lastEmittedAt: undefined as number | undefined,
      };
      const item = partialItem(this.binding.backendConversationId, activeBackendTurnId, partial);
      this.#partialItems.set(`${messageId}\0${event.index}`, partial);
      // A signature-only block never gets a visible slot. The native
      // index still identifies every subsequent streamed and saved item.
      if (partial.waitingForUpdateText) return;
      stream.nextSourceOrder += 2;
      this.#emit({ type: "item_started", item });
      return;
    }
    if (event.type === "content_block_delta") {
      const partial = this.#partialItems.get(`${messageId}\0${event.index}`);
      if (!partial) return;
      const delta =
        partial.blockType === "text" && event.delta.type === "text_delta"
          ? event.delta.text
          : partial.blockType === "thinking" && event.delta.type === "thinking_delta"
            ? event.delta.thinking
            : "";
      if (!delta) return;
      const text = partial.text + delta;
      // JSON escaping can expand each UTF-16 code unit to at most 6 UTF-8 bytes
      // (\uXXXX), so any text below this bound cannot exceed the item byte limit.
      const nearLimit =
        partial.semanticKind === "assistant_message" &&
        text.length * 6 >= MAXIMUM_MESSAGE_ITEM_BYTES - 4_096;
      if (partial.waitingForUpdateText) {
        partial.text = text;
        const visible = !!delta.trim();
        if (!visible && !nearLimit) return;
        // Enforce the payload limit even on a long whitespace-only prefix.
        const item = partialItem(this.binding.backendConversationId, activeBackendTurnId, partial);
        if (!visible) return;
        partial.waitingForUpdateText = false;
        stream.nextSourceOrder += 2;
        this.#emit({ type: "item_started", item });
        return;
      }
      const now = Date.now();
      if (
        nearLimit ||
        partial.lastEmittedAt === undefined ||
        now - partial.lastEmittedAt >= CLAUDE_PARTIAL_FLUSH_INTERVAL_MS
      ) {
        const item = partialItem(
          this.binding.backendConversationId,
          activeBackendTurnId,
          { ...partial, text },
        );
        partial.text = text;
        partial.dirty = false;
        partial.lastEmittedAt = now;
        this.#emit({ type: "item_updated", item });
        return;
      }
      partial.text = text;
      partial.dirty = true;
      this.#schedulePartialFlush();
      return;
    }
    if (event.type === "content_block_stop") {
      const partial = this.#partialItems.get(`${messageId}\0${event.index}`);
      if (partial?.dirty) this.#emitPartial(partial);
      return;
    }
    if (event.type === "message_stop") {
      this.#flushDirtyPartialItems();
      this.#partialMessage = undefined;
    }
  }

  #clearPartialFlushTimer(): void {
    if (this.#partialFlushTimer !== undefined) {
      clearTimeout(this.#partialFlushTimer);
      this.#partialFlushTimer = undefined;
    }
  }

  #schedulePartialFlush(): void {
    if (this.#partialFlushTimer !== undefined || this.#closed || this.#projectionInvalidated) return;
    this.#partialFlushTimer = setTimeout(() => {
      this.#partialFlushTimer = undefined;
      if (this.#closed || this.#projectionInvalidated) return;
      try {
        this.#flushDirtyPartialItems();
      } catch (error) {
        // Route delayed partial-flush failures through the same attachment
        // failure path as synchronous stream_event failures.
        this.#partialItems.clear();
        this.#fail(error);
      }
    }, CLAUDE_PARTIAL_FLUSH_INTERVAL_MS);
    this.#partialFlushTimer.unref?.();
  }

  #emitPartial(partial: {
    readonly backendItemId: string;
    readonly backendTurnId: string;
    readonly messageId: string;
    readonly blockIndex: number;
    readonly semanticKind: "assistant_message" | "reasoning";
    readonly sourceOrder: number;
    text: string;
    dirty: boolean;
    lastEmittedAt: number | undefined;
  }): void {
    const item = partialItem(
      this.binding.backendConversationId,
      partial.backendTurnId,
      partial,
    );
    partial.dirty = false;
    partial.lastEmittedAt = Date.now();
    this.#emit({ type: "item_updated", item });
  }

  #flushDirtyPartialItems(): void {
    this.#clearPartialFlushTimer();
    for (const partial of this.#partialItems.values()) {
      if (partial.dirty) this.#emitPartial(partial);
    }
  }

  /**
   * A read's image goes out with the read's completion, in one delta. The
   * result is first projected on a copy of the window, and any image it
   * completes is published before the real projection sees the result.
   */
  async #publishArrivingViewedImages(message: SessionMessage): Promise<void> {
    if (this.#archiveMaintenance || !carriesImageReadResult(message, this.#projection.imageReadToolUseIds)) return;
    let pending: readonly ClaudeViewedImageCandidate[];
    try {
      pending = this.#projectLatest([...this.#projectionMessages, message], {
        turnOffset: this.#projectionTurnOffset,
        userMessageOrdinalBase: this.#projectionUserMessageOrdinalBase,
      }).pendingViewedImages;
    } catch {
      // Projecting the message for real reports its failure.
      return;
    }
    // Only the reads this row completes; earlier ones publish in the background.
    const earlier = new Set(this.#projection.pendingViewedImages.map(({ publicationKey }) => publicationKey));
    await this.#viewedImages.publish(
      pending.filter(({ publicationKey }) => !earlier.has(publicationKey)),
      CLAUDE_VIEWED_IMAGE_INLINE_BUDGET,
    );
  }

  /**
   * Publishes the window's newest pending read images within the inline
   * budget, then shows them as new items; the rest follow in the background.
   */
  async #publishWindowViewedImages(): Promise<void> {
    if (this.#archiveMaintenance || this.#closed || this.#projectionInvalidated) return;
    const pending = this.#projection.pendingViewedImages;
    if (pending.length === 0 || !(await this.#viewedImages.publish(pending, CLAUDE_VIEWED_IMAGE_INLINE_BUDGET))) return;
    this.#showViewedImages();
  }

  /** A background publication finished; show every newly published window image at once. */
  #showPublishedViewedImages(): void {
    if (this.#viewedImagesPublished) return;
    this.#viewedImagesPublished = true;
    queueMicrotask(() => {
      this.#viewedImagesPublished = false;
      this.#showViewedImages();
    });
  }

  #showViewedImages(): void {
    if (this.#closed || this.#projectionInvalidated || !this.#initialHistoryLoaded) return;
    if (!this.#projection.pendingViewedImages.some(({ publicationKey }) => this.#viewedImages.find(publicationKey))) return;
    const previous = this.#projection.snapshot;
    this.#refreshProjection();
    this.#emitProjectionDelta(previous, this.#projection.snapshot);
  }

  #refreshProjection(rebuildWindow = false): void {
    const messages = rebuildWindow ? this.#messages : this.#projectionMessages;
    const turnOffset = rebuildWindow ? 0 : this.#projectionTurnOffset;
    const userMessageOrdinalBase = rebuildWindow
      ? 0
      : this.#projectionUserMessageOrdinalBase;
    this.#projection = this.#projectLatest(messages, {
      turnOffset,
      userMessageOrdinalBase,
    });
    this.#interactions.observeToolOwners(this.#projection.toolOwnersByNativeId);
    const activeId = this.#projection.snapshot.orderedBackendTurnIds.at(-1);
    if (this.#providerTurn?.inputUuids && activeId) {
      this.#providerTurn.inputUuids = this.#externalProviderInputs(activeId);
    }
    if (this.#usageAccounting) {
      this.#inheritedUsage = this.#projection.inheritedUsage ?? this.#inheritedUsage;
      this.#usageAccounting.registerTurns(this.#projection.usageTurns, this.#inheritedUsage);
      for (const [uuid, turnId] of this.#projection.backendTurnIdByMessageUuid) this.#usageTurnByMessageUuid.set(uuid, turnId);
      for (const [turnId, uuid] of this.#projection.nativeUserMessageUuidByBackendTurnId) this.#usageTurnByInputUuid.set(uuid, turnId);
      for (const turn of this.#projection.usageTurns) {
        for (const correlation of turn.completionCorrelations ?? []) this.#usageTurnByInputUuid.set(correlation, turn.backendTurnId);
      }
    }
    const retainedStart =
      this.#projection.window.retainedNativeMessageStartIndex;
    const retainedMessages = messages.slice(retainedStart);
    this.#projectionMessages.splice(
      0,
      this.#projectionMessages.length,
      ...retainedMessages,
    );
    this.#projectionTurnOffset = this.#projection.window.retainedStartTurnIndex;
    this.#projectionUserMessageOrdinalBase =
      this.#projection.window.retainedUserMessageOrdinal;
  }

  #externalProviderInputs(turnId: string): ReadonlyMap<string, true> | undefined {
    const inputs = this.#projection.externalInputUuidsByBackendTurnId.get(turnId);
    if (!inputs?.size) return undefined;
    const retained = new Map<string, true>();
    for (const uuid of inputs) rememberBounded(retained, uuid, true);
    return retained;
  }

  #projectLatest(
    messages: readonly SessionMessage[],
    coordinates?: {
      readonly turnOffset: number;
      readonly userMessageOrdinalBase: number;
    },
  ): ClaudeHistoryProjection {
    const preliminary = projectClaudeLatestSnapshot(
      messages,
      [],
      this.#historyAuthentication(),
      coordinates,
    );
    const terminalReceipts = this.#terminalReceipts(
      preliminary.snapshot.orderedBackendTurnIds,
    );
    return terminalReceipts.length === 0
      ? preliminary
      : projectClaudeLatestSnapshot(
          messages,
          terminalReceipts,
          this.#historyAuthentication(),
          coordinates,
        );
  }

  #historyWindow(projection: ClaudeHistoryProjection): {
    readonly operational: true;
    readonly previousCursor?: string;
  } {
    return {
      operational: true,
      ...(projection.window.latestStartTurnIndex > 0
        ? {
            previousCursor: claudeHandleHistoryCursor(
              this.#historyCursorNonce,
              projection.window.latestStartTurnIndex,
            ),
          }
        : {}),
    };
  }

  #emitProjectionDelta(
    previous: BackendConversationSnapshot,
    next: BackendConversationSnapshot,
    terminalTurnId?: string,
    liveToolUse = false,
    proof?: BackendProviderStartedReply,
  ): void {
    // History infers completion between assistant/tool blocks. A live turn
    // remains active until its native result; publishing those intermediate
    // guesses makes the shared actor alternate idle/running and hides controls.
    const liveTurnId = this.#liveTurnId();
    const liveTurn = (turn: BackendTurn): BackendTurn =>
      turn.status === "completed" ? reopenedTurn(turn) : turn;
    // Record explicit terminal evidence before an item correction can require
    // a replacement snapshot and prevent the terminal delta from being sent.
    if (this.#recoveryBaseline && terminalTurnId && next.turnsById[terminalTurnId] && next.turnsById[terminalTurnId].status !== "in_progress") {
      rememberBounded(this.#recoveredCompletionTurnIds, terminalTurnId, true);
    }
    // A published outcome never changes in place. Claude Code's tool-use
    // interruption marker arrives after the stop results it reclassifies
    // from failed to interrupted, so replace the snapshot instead.
    if (Object.entries(next.itemsById).some(([itemId, item]) => {
      const prior = previous.itemsById[itemId];
      return prior !== undefined && prior.status !== "streaming" && prior.status !== item.status;
    })) {
      this.#emit({ type: "resnapshot_required", reason: "history_changed", ...(proof ? { providerStartedReply: proof } : {}) });
      return;
    }
    for (const turnId of next.orderedBackendTurnIds) {
      const prior = previous.turnsById[turnId];
      const priorTurn = prior && turnId === liveTurnId ? liveTurn(prior) : prior;
      const projected = next.turnsById[turnId]!;
      const turn = turnId === liveTurnId && turnId !== terminalTurnId
        ? liveTurn(projected)
        : projected;
      if (!priorTurn) this.#emit({ type: "turn_started", turn });
      for (const itemId of turn.orderedBackendItemIds) {
        const priorItem = previous.itemsById[itemId];
        const item = next.itemsById[itemId]!;
        const progress = !this.#recoveryBaseline && liveToolUse && turnId === liveTurnId && turn.status === "in_progress" &&
          item.semanticKind === "assistant_message" && item.status === "completed" &&
          item.responsePhase === "provisional" && item.markdown.text.trim()
          ? { liveProgress: true as const } : {};
        if (!priorItem) {
          this.#emit({
            type:
              item.status === "streaming" ? "item_started" : "item_completed",
            item,
            ...progress,
          });
        } else if (!same(priorItem, item)) {
          this.#emit({
            type:
              priorItem.status === "streaming" && item.status !== "streaming"
                ? "item_completed"
                : "item_updated",
            item,
            ...progress,
          });
        }
      }
      if (priorTurn && !same(priorTurn, turn)) {
        if (priorTurn.status === "in_progress" && turn.status !== "in_progress") {
          this.#emit({ type: "turn_completed", turn, ...(proof?.backendTurnId === turnId ? { providerStartedReply: proof } : {}) });
        } else {
          this.#emit({ type: "turn_updated", turn });
        }
      }
    }
  }

  #setRunState(state: BackendConversationSnapshot["runState"], republish = false): void {
    if (this.#runState === state && !republish) return;
    this.#runState = state;
    this.#emit({
      type: "run_state_changed",
      state,
      ...(state === "running" || state === "stopping"
        ? this.#activeBackendTurnId()
          ? {
              activeBackendTurnId: this.#activeBackendTurnId(),
            }
          : {}
        : {}),
    });
  }

  #snapshot(
    snapshot: BackendConversationSnapshot,
  ): BackendConversationSnapshot {
    const result = structuredClone(snapshot);
    const activeBackendTurnId = this.#activeBackendTurnId();
    const activeTurn = activeBackendTurnId
      ? result.turnsById[activeBackendTurnId]
      : undefined;
    if (
      activeTurn &&
      activeBackendTurnId &&
      (this.#runState === "running" || this.#runState === "stopping")
    ) {
      const reopened = activeBackendTurnId === this.#liveTurnId();
      const items = [...this.#partialItems.values()]
        .filter((partial) => partial.backendTurnId === activeBackendTurnId && !partial.waitingForUpdateText)
        .map((partial) =>
          partialItem(
            this.binding.backendConversationId,
            activeBackendTurnId,
            partial,
          ),
        );
      for (const item of items) result.itemsById[item.backendItemId] = item;
      result.turnsById[activeBackendTurnId] = {
        ...(reopened ? reopenedTurn(activeTurn) : activeTurn),
        orderedBackendItemIds: [
          ...new Set([
            ...activeTurn.orderedBackendItemIds,
            ...items.map((item) => item.backendItemId),
          ]),
        ],
      };
    }
    return {
      ...result,
      runState: this.#runState,
      backgroundActivity: this.#backgroundActivity.snapshot(),
      ...((this.#runState === "running" || this.#runState === "stopping") &&
      this.#activeBackendTurnId()
        ? { activeBackendTurnId: this.#activeBackendTurnId() }
        : { activeBackendTurnId: undefined }),
    };
  }

  /** The turn kept in progress until its native result, if any. */
  #liveTurnId(): string | undefined {
    if (this.#runState !== "running" && this.#runState !== "stopping") return undefined;
    // Output from a turn Claude started without a visible boundary extends the
    // settled previous turn, as provider history does; it does not reopen it.
    if (this.#providerTurn && !this.#providerTurn.ownsTurn) return undefined;
    return this.#activeBackendTurnId();
  }

  #activeBackendTurnId(): string | undefined {
    // Manual compaction is a conversation action. Reopening the previous
    // completed turn would forge a user turn and its terminal correlation.
    if (this.#activeCompaction !== undefined) return undefined;
    return (
      this.#projection.snapshot.activeBackendTurnId ??
      this.#projection.snapshot.orderedBackendTurnIds.at(-1)
    );
  }

  #makeSubmissionRoom(steering: boolean): void {
    if (this.#submissions.size < MAXIMUM_REPLAY_RECORDS) return;
    for (const [operationId, submission] of this.#submissions) {
      if (!submission.accepted && !submission.observationEnded) continue;
      this.#submissions.delete(operationId);
      return;
    }
    // No native input or Steer identity has been registered for this call.
    throw new BackendError({
      category: "overloaded", retryable: true, crossedSubmissionBoundary: false,
      backendCode: "claude_submission_tracking_full",
      safeMessage: "Too many Claude submissions are awaiting acknowledgement.",
      ...(steering ? { delivery: "not_sent" as const, steerRejectionReason: "queue_fallback_available" as const, steerRetryAvailable: true as const } : {}),
    });
  }

  #desiredSettings() {
    return this.#settings.get(this.#scope, this.binding.applicationThreadId);
  }

  #submissionReadiness(settings: ReturnType<ClaudeThreadRepository["get"]>):
    | { readonly available: true }
    | {
        readonly available: false;
        readonly reason: string;
        readonly code: string;
      } {
    if (!settings.permissionMode) {
      return {
        available: false,
        reason: "Select a Claude permission mode before sending or branching.",
        code: "claude_permission_mode_unresolved",
      };
    }
    if (
      !isClaudePermissionModeAllowed(
        settings.permissionMode,
        this.#permissionPolicy,
      )
    ) {
      return {
        available: false,
        reason: "The selected Claude permission mode is no longer allowed.",
        code: "claude_permission_mode_rejected",
      };
    }
    if (!settings.model) {
      return {
        available: false,
        reason: "Select complete Claude execution settings before sending.",
        code: "claude_execution_settings_unresolved",
      };
    }
    if (
      !modelEffortAllowed(this.#modelPolicy, settings.model, settings.effort)
    ) {
      return {
        available: false,
        reason:
          "This model or reasoning effort is not allowed by the backend policy.",
        code: "model_policy_rejected",
      };
    }
    return { available: true };
  }

  #assertModelPolicyAllowed(model: string, effort: string | null): void {
    if (modelEffortAllowed(this.#modelPolicy, model, effort)) {
      return;
    }
    throw claudeError(
      "rejected",
      "This model or reasoning effort is not allowed by the backend policy.",
      "model_policy_rejected",
    );
  }

  #confirmedSettingsReadiness(
    settings: ReturnType<ClaudeThreadRepository["get"]>,
  ):
    | { readonly available: true }
    | {
        readonly available: false;
        readonly reason: string;
        readonly code: string;
      } {
    const submissionReadiness = this.#submissionReadiness(settings);
    if (!submissionReadiness.available) return submissionReadiness;
    if (
      settings.effectiveModelState !== "confirmed" ||
      settings.effectiveModel !== settings.model ||
      settings.effectiveModelGeneration !== this.#sessionGeneration ||
      settings.effectiveEffortState !== "confirmed" ||
      settings.effectiveEffort !== settings.effort ||
      settings.effectiveEffortGeneration !== this.#sessionGeneration ||
      settings.effectivePermissionState !== "confirmed" ||
      settings.effectivePermissionClassification !== "recognized" ||
      settings.effectivePermissionMode !== settings.permissionMode ||
      settings.effectivePermissionGeneration !== this.#sessionGeneration
    ) {
      return {
        available: false,
        reason:
          "Claude has not confirmed the complete execution settings for this session.",
        code: "claude_effective_settings_unconfirmed",
      };
    }
    return { available: true };
  }

  #recordPermissionModeEvidence(
    mode: PermissionMode,
    source: ClaudePermissionModeEvidence["source"],
  ): void {
    const persisted = this.#desiredSettings();
    const persistedModeMatches = isClaudePermissionMode(mode)
      ? persisted.effectivePermissionClassification === "recognized" &&
        persisted.effectivePermissionMode === mode
      : persisted.effectivePermissionClassification === "external_custom" &&
        persisted.effectivePermissionMode === null;
    if (
      this.#effectivePermissionMode === mode &&
      persisted.effectivePermissionState === "confirmed" &&
      persisted.effectivePermissionGeneration === this.#sessionGeneration &&
      persistedModeMatches
    ) {
      return;
    }
    this.#effectivePermissionMode = mode;
    this.#onPermissionModeEvidence({
      generation: this.#sessionGeneration,
      mode,
      source,
    });
    if (!this.#closed) {
      this.#emit({
        type: "capabilities_changed",
        capabilities: this.#capabilities(),
      });
    }
  }

  #recordModelEvidence(
    model: string,
    source: ClaudeModelEvidence["source"],
  ): void {
    const persisted = this.#desiredSettings();
    if (
      this.#lastModelEvidence === model &&
      persisted.effectiveModelState === "confirmed" &&
      persisted.effectiveModel === model &&
      persisted.effectiveModelGeneration === this.#sessionGeneration
    ) {
      return;
    }
    this.#lastModelEvidence = model;
    this.#onModelEvidence({
      generation: this.#sessionGeneration,
      model,
      source,
    });
  }

  #recordEffortEvidence(effort: EffortLevel | undefined): void {
    const effectiveEffort = effort ?? null;
    const persisted = this.#desiredSettings();
    if (
      this.#lastEffortEvidence === effectiveEffort &&
      persisted.effectiveEffortState === "confirmed" &&
      persisted.effectiveEffort === effectiveEffort &&
      persisted.effectiveEffortGeneration === this.#sessionGeneration
    ) {
      return;
    }
    this.#lastEffortEvidence = effectiveEffort;
    this.#onEffortEvidence({
      generation: this.#sessionGeneration,
      effort: effectiveEffort,
      source: "setter",
    });
  }

  #markEffectiveAxisUnknown(axis: "model" | "effort" | "permission"): void {
    if (axis === "model") {
      this.#contextUsage.invalidate();
      this.#effectiveModel = undefined;
      this.#lastModelEvidence = undefined;
    } else if (axis === "effort") {
      this.#effectiveEffort = undefined;
      this.#lastEffortEvidence = undefined;
    } else {
      this.#effectivePermissionMode = undefined;
    }
    this.#onEffectiveAxisUnknown(this.#sessionGeneration, axis);
    if (!this.#closed) {
      this.#emit({
        type: "capabilities_changed",
        capabilities: this.#capabilities(),
      });
    }
  }

  #markEffectiveUnknown(): void {
    this.#contextUsage.invalidate();
    this.#effectiveModel = undefined;
    this.#effectiveEffort = undefined;
    this.#effectivePermissionMode = undefined;
    this.#lastModelEvidence = undefined;
    this.#lastEffortEvidence = undefined;
    this.#onQueryGenerationLost(this.#sessionGeneration);
    if (!this.#closed) {
      this.#emit({
        type: "capabilities_changed",
        capabilities: this.#capabilities(),
      });
    }
  }

  #terminalReceipts(backendTurnIds: readonly string[]) {
    return backendTurnIds.flatMap((backendTurnId) => {
      const receipt = this.#settings.findTerminalReceipt(this.#scope, {
        applicationThreadId: this.binding.applicationThreadId,
        backendTurnId,
      });
      return receipt ? [receipt] : [];
    });
  }

  #captureTurnStatuses(): ReadonlyMap<string, BackendTurn["status"]> {
    const liveTurnId = this.#liveTurnId();
    return new Map(Object.values(this.#projection.snapshot.turnsById).map(turn => [
      turn.backendTurnId, turn.backendTurnId === liveTurnId ? "in_progress" : turn.status,
    ]));
  }

  #rememberRecoveredSnapshotCompletions(): void {
    const previous = this.#recoveryBaseline;
    if (!previous) return;
    // Match the snapshot's reopened active turn without copying its transcript.
    const liveTurnId = this.#liveTurnId();
    for (const turn of Object.values(this.#projection.snapshot.turnsById)) {
      const status = turn.backendTurnId === liveTurnId ? "in_progress" : turn.status;
      const prior = previous.get(turn.backendTurnId);
      if (status !== "in_progress" && (prior === undefined || prior === "in_progress")) {
        rememberBounded(this.#recoveredCompletionTurnIds, turn.backendTurnId, true);
      }
    }
  }

  #emit(event: BackendConversationEvent): void {
    if (this.#closed) return;
    if (event.type === "resnapshot_required") this.#rememberRecoveredSnapshotCompletions();
    if (event.type === "turn_completed" && this.#recoveryBaseline) {
      rememberBounded(this.#recoveredCompletionTurnIds, event.turn.backendTurnId, true);
      event = { ...event, completionProvenance: "recovered" };
    }
    const sequenced = {
      handleSequence: this.#nextSequence,
      event,
    } satisfies SequencedBackendEvent;
    this.#nextSequence += 1;
    this.#journal.push(sequenced);
    if (this.#journal.length > MAXIMUM_EVENT_JOURNAL) this.#journal.shift();
    for (const subscriber of [...this.#sequencedSubscribers]) {
      if (sequenced.handleSequence > subscriber.after)
        this.#invoke(subscriber.listener, sequenced);
    }
    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch (error) {
        this.#onError(error);
      }
    }
  }

  #subscribeFrom(
    epoch: number,
    after: number,
    listener: BackendEventListener,
  ): Unsubscribe {
    this.#assertOpen();
    if (epoch !== this.#projectionEpoch || this.#projectionClaimed) {
      throw claudeError(
        "invalid_state",
        "The Claude projection subscription is stale or already claimed.",
        "claude_projection_subscription_claimed",
      );
    }
    this.#projectionClaimed = true;
    const earliest = this.#journal[0]?.handleSequence;
    const replayedInteractionIds = new Set<string>();
    if (earliest !== undefined && after < earliest - 1) {
      this.#invoke(listener, {
        handleSequence: this.#nextSequence++,
        event: { type: "resnapshot_required", reason: "buffer_overflow" },
      });
    } else {
      for (const event of this.#journal)
        if (event.handleSequence > after) {
          if (event.event.type === "interaction_opened") {
            replayedInteractionIds.add(
              event.event.interaction.backendInteractionId,
            );
          }
          this.#invoke(listener, event);
        }
    }
    const subscriber = { after, listener };
    this.#sequencedSubscribers.add(subscriber);
    for (const interaction of this.#interactions.pendingInteractions()) {
      if (replayedInteractionIds.has(interaction.backendInteractionId))
        continue;
      this.#invoke(listener, {
        handleSequence: this.#nextSequence++,
        event: { type: "interaction_opened", interaction },
      });
    }
    return () => this.#sequencedSubscribers.delete(subscriber);
  }

  #invoke(listener: BackendEventListener, event: SequencedBackendEvent): void {
    try {
      listener(event);
    } catch (error) {
      this.#onError(error);
    }
  }

  #invalidateBackgroundActivity(): void {
    this.#backgroundActivity.invalidate();
    this.#emitBackgroundActivity();
  }

  /**
   * Background inventory and Claude's own state also decide whether this
   * thread can be forked, so a change there can change its capabilities.
   */
  #emitBackgroundActivity(): void {
    this.#emit({ type: "background_activity_changed", activity: this.#backgroundActivity.snapshot() });
    if (this.#announcedForkBlocker === undefined || this.#closed) return;
    if ((this.#forkBlocker()?.code ?? "") === this.#announcedForkBlocker) return;
    this.#emit({ type: "capabilities_changed", capabilities: this.#capabilities() });
  }

  /**
   * A Claude fork copies native history only. Work running in the background
   * would be reported to the child as unfinished while it continues in the
   * source, so forking waits until Claude reports none and is idle.
   */
  #forkBlocker(): { readonly code: string; readonly reason: string } | undefined {
    const activity = this.#backgroundActivity.snapshot();
    const running = activity.agents + activity.commands + activity.other;
    if (activity.state === "unknown") {
      return { code: "background-unknown", reason: "Claude has not reported this thread's background work yet. Fork after it does; running background work cannot be carried into a fork." };
    }
    if (running > 0) {
      return { code: `background-${running}`, reason: `Claude has ${running} background ${running === 1 ? "task" : "tasks"} running in this thread. Fork after ${running === 1 ? "it finishes" : "they finish"}; running background work cannot be carried into a fork.` };
    }
    if (this.#backgroundActivity.retirementBlocked) {
      return { code: "background-settling", reason: "A background task's result is still being recorded. Fork again in a moment." };
    }
    if (this.#providerState !== "idle") {
      return { code: "provider-active", reason: "Claude is still working in this thread. Fork after it is idle." };
    }
    return undefined;
  }

  #fail(error: unknown): void {
    if (this.#closed || this.#projectionInvalidated) return;
    this.#contextUsage.close();
    this.#usageAccounting?.close();
    this.#invalidateBackgroundActivity();
    this.#setRunState("disconnected");
    this.#emit({
      type: "resnapshot_required",
      reason: "provider_handle_closed",
    });
    for (const submission of this.#submissions.values()) {
      submission.reject(error);
    }
    this.#submissions.clear();
    this.#closed = true;
    this.#controlLifetime.abort();
    // A failed attachment evicts: a remote owner retires the query once its
    // events are acknowledged and nothing is outstanding, so reopening starts
    // a fresh query instead of requiring a backend restart.
    this.#closePromise = this.#session
      .close({ reason: "evicted" })
      .catch(this.#onError)
      .finally(() => this.#releaseAdmission());
    this.#interactions.close();
    this.#resolveInitialHistory();
    this.#onError(error);
    this.#listeners.clear();
    this.#sequencedSubscribers.clear();
  }

  #assertOpen(): void {
    if (this.#closed)
      throw claudeError(
        "invalid_state",
        "The Claude conversation is closed.",
        "claude_handle_closed",
      );
    if (this.#projectionInvalidated)
      throw claudeError(
        "incompatible_protocol",
        "The Claude conversation changed native identity and must be reattached.",
        "claude_projection_invalidated",
      );
  }

  #releaseAdmission(): void {
    if (this.#sessionReleased) return;
    this.#sessionReleased = true;
    try {
      this.#markEffectiveUnknown();
    } finally {
      try {
        this.#releaseAgentToolCli();
      } finally {
        this.#releaseSession();
      }
    }
  }
}

async function resolveClaudeAgentToolCli(
  availability: AgentToolCliAvailability | undefined,
): Promise<{
  readonly availability?: AgentToolCliAvailability;
  readonly closed?: Promise<unknown>;
  readonly release?: () => void;
}> {
  if (!availability || availability.availability !== "managed") {
    return { ...(availability ? { availability } : {}) };
  }
  let resolution;
  try {
    resolution = await availability.provider.acquire();
  } catch {
    return {
      availability: Object.freeze({
        availability: "unavailable" as const,
        reason: "remote_environment" as const,
      }),
    };
  }
  if (resolution.availability !== "available") {
    return {
      availability: Object.freeze({
        availability: "unavailable" as const,
        reason: "remote_environment" as const,
      }),
    };
  }
  return {
    availability: Object.freeze({
      availability: "available" as const,
      endpoint: resolution.endpoint,
      executableDirectory: resolution.executableDirectory,
      inheritedPath: resolution.inheritedPath,
    }),
    closed: resolution.closed,
    release: resolution.release,
  };
}

// The SDK's runtime history projection retains these transcript fields even
// though its current SessionMessage declaration omits it.
type ClaudeObservedSessionMessage = SessionMessage & {
  readonly thinkingDisplay?: "updates";
  readonly timestamp?: string;
  readonly origin?: unknown;
  readonly isCompactSummary?: true;
  readonly is_meta?: true;
  readonly sedesAbsorbedMidTurn?: true;
};

function isCompactSummaryMessage(message: SessionMessage): boolean {
  return (message as ClaudeObservedSessionMessage).isCompactSummary === true;
}

/** Which rows the model keeps after a live compaction's summary, if any. */
function liveCompaction(metadata: unknown): LiveCompaction {
  const listed = record(record(metadata)?.preserved_messages);
  if (listed) {
    const uuids = listed.uuids;
    return typeof listed.anchor_uuid === "string" && Array.isArray(uuids) && uuids.every((uuid) => typeof uuid === "string")
      ? { anchorUuid: listed.anchor_uuid, preservedUuids: new Set(uuids as string[]) } : {};
  }
  const segment = record(record(metadata)?.preserved_segment);
  return segment && typeof segment.anchor_uuid === "string" && typeof segment.head_uuid === "string"
    ? { anchorUuid: segment.anchor_uuid, preservedHeadUuid: segment.head_uuid } : {};
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function liveSessionMessage(
  message: SDKMessage,
  compactSummary = false,
  absorbedMidTurn = false,
): ClaudeObservedSessionMessage | undefined {
  if (message.type !== "user" && message.type !== "assistant") return undefined;
  if (
    !message.uuid ||
    !message.session_id ||
    message.parent_tool_use_id !== null
  )
    return undefined;
  if ("subagent_type" in message && message.subagent_type) return undefined;
  return {
    type: message.type,
    uuid: message.uuid,
    session_id: message.session_id,
    message: structuredClone(message.message),
    parent_tool_use_id: null,
    parent_agent_id: null,
    ...(message.type === "assistant" && usesClaudeProgressUpdates(message) ? { thinkingDisplay: "updates" as const } : {}),
    ...("origin" in message && message.origin !== undefined
      ? { origin: structuredClone(message.origin) } : {}),
    ...(message.timestamp !== undefined
      ? { timestamp: message.timestamp }
      : {}),
    ...(message.type === "user" && message.isSynthetic === true ? { is_meta: true as const } : {}),
    ...(absorbedMidTurn ? { sedesAbsorbedMidTurn: true as const } : {}),
    ...(compactSummary ? { isCompactSummary: true as const } : {}),
  };
}

/** Anthropic message ID of a main-thread model response's first frame. */
function modelOutputMessageId(message: SDKMessage): string | undefined {
  if (message.type === "assistant") return message.parent_tool_use_id === null ? message.message.id : undefined;
  if (message.type !== "stream_event" || message.parent_tool_use_id !== null) return undefined;
  return message.event.type === "message_start" ? message.event.message.id : undefined;
}

/** A user row with an image result for one of the given built-in image reads. */
function carriesImageReadResult(message: SessionMessage, imageReadToolUseIds: ReadonlySet<string>): boolean {
  const content = (message.message as { readonly content?: unknown } | null)?.content;
  return imageReadToolUseIds.size > 0 && Array.isArray(content) && content.some((block: unknown) =>
    isRecord(block) && block.type === "tool_result" && typeof block.tool_use_id === "string" &&
    imageReadToolUseIds.has(block.tool_use_id) && Array.isArray(block.content) &&
    block.content.some((part: unknown) => isRecord(part) && part.type === "image"));
}

function copySessionMessage(message: SessionMessage): SessionMessage {
  return structuredClone(message);
}

/**
 * A turn kept live until its native result. History may already call it
 * settled; while it runs it carries no terminal outcome, time, failure, or
 * fork verdict.
 */
function reopenedTurn(turn: BackendTurn): BackendTurn {
  const {
    endedBy: _endedBy,
    completedAt: _completedAt,
    failure: _failure,
    forkUnavailableReason: _forkUnavailableReason,
    ...active
  } = turn;
  return { ...active, status: "in_progress" };
}

const CLAUDE_PARTIAL_FLUSH_INTERVAL_MS = 50;

function partialItemId(
  sessionId: string,
  messageId: string,
  blockIndex: number,
  semanticKind: "assistant_message" | "reasoning",
): string {
  return `claude-item:${createHash("sha256")
    .update(`${sessionId}\0${messageId}\0${blockIndex}\0${semanticKind}`)
    .digest("base64url")}`;
}

function partialItem(
  sessionId: string,
  backendTurnId: string,
  partial: {
    readonly backendItemId?: string;
    readonly messageId: string;
    readonly blockIndex: number;
    readonly semanticKind: "assistant_message" | "reasoning";
    readonly sourceOrder: number;
    readonly text: string;
  },
): Extract<
  BackendItem,
  { readonly semanticKind: "assistant_message" | "reasoning" }
> {
  const item = {
    backendItemId:
      partial.backendItemId ??
      partialItemId(
        sessionId,
        partial.messageId,
        partial.blockIndex,
        partial.semanticKind,
      ),
    backendTurnId,
    semanticKind: partial.semanticKind,
    status: "streaming" as const,
    sourceOrder: partial.sourceOrder,
    markdown: partial.semanticKind === "assistant_message"
      ? { text: partial.text }
      : boundText(partial.text),
  };
  // The complete item has the same byte ceiling as a message text. Checking
  // it also checks its nested text without serializing that growing text twice.
  assertClaudeMessageItemPayload(item);
  return item;
}

function modelEffortAllowed(
  policy: CompiledBackendModelPolicy,
  modelId: string,
  effort: string | null,
): boolean {
  return effort === null
    ? policy.isModelWithoutReasoningEffortAllowed({ modelId })
    : policy.isSelectionAllowed({ modelId, reasoningEffort: effort });
}

function claudeHandleHistoryCursor(nonce: string, before: number): string {
  return `${CLAUDE_HANDLE_HISTORY_CURSOR_PREFIX}${nonce}:${before}`;
}

function parseClaudeHandleHistoryCursor(
  cursor: string,
  expectedNonce: string,
): number {
  if (Buffer.byteLength(cursor, "utf8") > 512) {
    throw new ClaudeHistoryProjectionError("claude_history_cursor_invalid");
  }
  const match = /^claude-handle-history:v1:([A-Za-z0-9_-]{22}):(\d+)$/u.exec(
    cursor,
  );
  const before = match ? Number(match[2]) : Number.NaN;
  if (
    !match ||
    match[1] !== expectedNonce ||
    !Number.isSafeInteger(before) ||
    before < 1
  ) {
    throw new ClaudeHistoryProjectionError("claude_history_cursor_invalid");
  }
  return before;
}

function mergeUsage(
  projected: UsageSnapshot,
  prior: UsageSnapshot,
): UsageSnapshot {
  const counterKeys = [
    "userMessages",
    "assistantMessages",
    "toolCalls",
    "toolResults",
    "totalMessages",
    "compactions",
  ] as const;
  return usageSnapshotSchema.parse({
    ...((projected.context ?? prior.context)
      ? { context: projected.context ?? prior.context }
      : {}),
    ...((projected.counters ?? prior.counters)
      ? {
          counters: Object.fromEntries(
            counterKeys.flatMap((key) => {
              const left = projected.counters?.[key];
              const right = prior.counters?.[key];
              return left === undefined && right === undefined
                ? []
                : [[key, Math.max(left ?? 0, right ?? 0)]];
            }),
          ),
        }
      : {}),

  });
}

const startupFailureMessages: Record<SDKStartupFailureReason, string> = {
  provider_not_allowed: "Claude managed settings do not allow the selected provider.",
  org_pin_api_key_conflict: "Claude organization policy conflicts with the configured API key.",
  org_verify_failed: "Claude could not verify the required organization.",
  org_pin_mismatch: "Claude is signed into a different organization than required.",
  org_config_required_unavailable: "Required Claude organization configuration is unavailable.",
  org_config_refused: "Claude organization configuration was refused.",
  managed_settings_invalid: "Claude managed settings are invalid.",
  config_file_invalid: "Claude configuration is invalid.",
  remote_settings_required_unavailable: "Required Claude remote settings are unavailable.",
  gateway_signin_required: "Claude gateway sign-in is required.",
  gateway_access_denied: "Claude gateway access was denied.",
  proxy_invalid: "Claude proxy configuration is invalid.",
  temp_dir_unusable: "Claude cannot use its temporary directory.",
  cwd_unavailable: "Claude cannot access the working directory.",
  shell_tool_missing: "A shell tool required by Claude is unavailable.",
  sandbox_required_unavailable: "A required Claude sandbox is unavailable.",
  initialize_not_first: "Claude runtime initialization was not the first request.",
  session_held_by_background: "The Claude session is held by background work.",
  worktree_resume_refused: "Claude refused to resume the worktree.",
  worktree_unverified: "Claude could not verify the worktree.",
  cli_version_too_old: "The installed Claude CLI version is too old.",
  bypass_root: "Claude cannot bypass permissions while running as root.",
};

function firstDiagnosticLine(details: readonly string[]): string | undefined {
  for (const detail of details) {
    for (const line of detail.split(/\r?\n/)) {
      const text = line.trim();
      if (text && !/^(?:at\s|Traceback\b|File\s+["']|[A-Za-z]*Error:\s*$)/.test(text)) return text;
    }
  }
  return undefined;
}

function terminalFailureMessage(message: SDKResultMessage): string | undefined {
  if (message.subtype === "success") return firstDiagnosticLine([message.result]);
  // Startup result.errors mirrors stderr. Never copy it into durable UI state.
  if (message.startup_failure_reason !== undefined) return startupFailureMessages[message.startup_failure_reason];
  const details = firstDiagnosticLine(message.errors);
  if (details) return details;
  switch (message.subtype) {
    case "error_max_turns": return "Claude reached the configured turn limit.";
    case "error_max_budget_usd": return "Claude reached the configured spending limit.";
    case "error_max_structured_output_retries": return "Claude exceeded the structured output retry limit.";
    case "error_during_execution": return undefined;
  }
}

function terminalReceiptStatus(
  message: SDKResultMessage,
): ClaudeTerminalStatus {
  if (
    message.terminal_reason === "aborted_streaming" ||
    message.terminal_reason === "aborted_tools"
  ) {
    return "interrupted";
  }
  return message.is_error ? "failed" : "completed";
}

function rememberBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.has(key) && map.size >= MAXIMUM_REPLAY_RECORDS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/** Claude's own evidence disagrees about where a steer went; nothing is changed. */
function steerPlacementConflict(detail: { readonly misplaced?: readonly string[]; readonly unnamed?: readonly string[] }): void {
  console.warn("claude_steer_placement_conflict", detail);
}

function same(
  left: BackendTurn | BackendItem,
  right: BackendTurn | BackendItem,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function transcriptFingerprint(messages: readonly SessionMessage[]): string {
  const hash = createHash("sha256");
  for (const message of messages) hash.update(message.uuid).update("\0");
  return hash.digest("base64url");
}

function submissionFingerprint(input: SubmitTurnInput): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        source: input.source,
        text: input.text,
        contextExcerpts: input.contextExcerpts,
        attachments: input.attachments,
        taskContexts: input.taskContexts,
        selectedSkillId: input.selectedSkillId ?? null,
      }),
    )
    .digest("base64url");
}

function asEffort(value: string | null): EffortLevel | undefined {
  if (value === null) return undefined;
  if (!EFFORTS.has(value as EffortLevel)) {
    throw claudeError(
      "rejected",
      "The configured Claude effort is unavailable.",
      "claude_effort_invalid",
    );
  }
  return value as EffortLevel;
}

function desiredPermissionMode(
  value: unknown,
): ClaudePermissionMode | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const mode = Reflect.get(value, "permissionMode");
  return mode === "default" ||
    mode === "acceptEdits" ||
    mode === "dontAsk" ||
    mode === "auto" ||
    mode === "bypassPermissions"
    ? mode
    : undefined;
}

function unavailable(message: string, code: string): BackendError {
  return claudeError("unavailable", message, code);
}

function cancelled(reason: unknown): BackendError {
  return new BackendError(
    {
      category: "unavailable",
      retryable: true,
      crossedSubmissionBoundary: false,
      safeMessage: "Claude projection establishment was cancelled.",
      backendCode: "claude_projection_cancelled",
    },
    { cause: reason },
  );
}

/** Claude withdrew the input before starting it; it was not sent. */
function claudeWithdrawnError(): BackendError {
  return new BackendError({
    category: "rejected", retryable: false, crossedSubmissionBoundary: false, withdrawn: true,
    safeMessage: "Claude withdrew this input before it started, so it was not sent.",
    backendCode: "claude_submission_withdrawn",
  });
}

function claudeError(
  category: ConstructorParameters<typeof BackendError>[0]["category"],
  safeMessage: string,
  backendCode: string,
  retryable = false,
  crossedSubmissionBoundary = false,
  cause?: unknown,
): BackendError {
  return new BackendError({
    category,
    retryable,
    crossedSubmissionBoundary,
    safeMessage,
    backendCode,
  }, cause === undefined ? undefined : { cause });
}

function mapClaudeError(error: unknown, message: string): BackendError {
  if (error instanceof BackendError) return error;
  if (error instanceof ClaudeHistoryProjectionError) return mapClaudeHistoryRequestError(error);
  return new BackendError(
    {
      category: "unavailable",
      retryable: true,
      crossedSubmissionBoundary: false,
      safeMessage: message,
      backendCode: error instanceof Error ? error.message : "claude_sdk_error",
    },
    { cause: error },
  );
}

function mapClaudeHistoryRequestError(error: unknown): BackendError {
  if (error instanceof BackendError) return error;
  if (error instanceof ClaudeHistoryProjectionError) {
    if (error.code === "claude_message_payload_too_large") {
      return claudeError(
        "incompatible_protocol",
        "Claude returned conversation content that exceeds the supported message size.",
        error.code,
        false,
        false,
        error,
      );
    }
    if (error.code === "claude_history_cursor_invalid") {
      return claudeError(
        "rejected",
        "The Claude history cursor is invalid.",
        error.code,
      );
    }
    if (error.code === "claude_history_lookup_invalid") {
      return claudeError(
        "rejected",
        "The Claude history lookup bound is invalid.",
        error.code,
      );
    }
    if (error.code === "history_too_large") {
      return claudeError(
        "unavailable",
        "This Claude history page could not be projected within the shared transfer limit.",
        error.code,
        true,
      );
    }
    return claudeError(
      "incompatible_protocol",
      "The retained Claude history is incomplete or invalid.",
      error.code,
    );
  }
  return mapClaudeError(error, "Claude history is temporarily unavailable.");
}

function mapClaudeMutationError(
  error: unknown,
  mutation: string,
  crossedSubmissionBoundary: boolean,
): BackendError {
  if (error instanceof BackendError) return error;
  return new BackendError(
    {
      category: "submission_unknown",
      retryable: false,
      crossedSubmissionBoundary,
      safeMessage: `The Claude ${mutation} outcome could not be confirmed.`,
      backendCode:
        error instanceof Error ? error.message : "claude_mutation_error",
    },
    { cause: error },
  );
}

function mapClaudePreSubmissionError(
  error: unknown,
  operation: string,
): BackendError {
  if (error instanceof BackendError) return error;
  return new BackendError(
    {
      category: "unavailable",
      retryable: true,
      crossedSubmissionBoundary: false,
      safeMessage: `Claude could not apply the ${operation} before submission.`,
      backendCode:
        error instanceof Error ? error.message : "claude_pre_submission_error",
    },
    { cause: error },
  );
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  code: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(code)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
