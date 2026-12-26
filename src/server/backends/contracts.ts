import type { SteerTarget } from "../../shared/protocol/conversation.js";
import { z } from "zod";
import type {
  BackendConversationSnapshot,
  BackendConversationEvent,
  BackendCapabilityDocument,
  BackendEffectiveSettings,
  BackendTurn,
  InteractionResponseInput as BackendInteractionResponseInput,
  SequencedBackendEvent,
} from "../../shared/protocol/backend.js";
import type {
  BackendBrand,
  UsageSnapshot,
} from "../../shared/protocol/conversation.js";
import type { BoundedDisplayText } from "../../shared/protocol/payload.js";
import type { ContextExcerpt } from "../../shared/protocol/context-excerpts.js";
import type { MaterializedTaskContext } from "../domain/materialized-task-contexts.js";
import { composerAttachmentDescriptorSchema } from "../../shared/protocol/composer-attachments.js";
import type {
  ExecutionScope,
  ValidatedWorkspace,
} from "../execution/contracts.js";

export type BackendKind =
  "pi" | "pi_native" | "codex_app_server" | "claude_agent_sdk" | "grok_build" | "opencode" | "antigravity";
export type ConnectionKind =
  "pi_sdk" | "pi_rpc" | "codex_app_server" | "claude_agent_sdk" | "grok_acp" | "opencode_http" | "antigravity_acp";

/**
 * The single server-side mapping from a compiled backend's kind to its
 * normalized browser brand mark (`BackendBrand` in the shared protocol).
 * Backend kinds stay server-private; the brand is the only browser-facing
 * identity. The record is total over `BackendKind`, so adding a compiled
 * backend without declaring its mark is a compile error — the cross-backend
 * audit cannot silently inherit another backend's mark.
 */
export const BACKEND_BRANDS: Readonly<Record<BackendKind, BackendBrand>> = {
  pi: "pi",
  pi_native: "pi",
  codex_app_server: "codex",
  claude_agent_sdk: "claude",
  grok_build: "grok",
  opencode: "opencode",
  antigravity: "antigravity",
};

export interface AgentBackendInstance {
  readonly id: string;
  readonly tenantId: string;
  readonly kind: BackendKind;
  readonly label: string;
  readonly enabled: boolean;
  readonly configurationRevision: number;
  readonly protocolRelease: string;
}

export interface AgentConnectionProfile {
  readonly id: string;
  readonly tenantId: string;
  readonly ownerPrincipalId: string;
  readonly templateId: string;
  readonly kind: ConnectionKind;
  readonly backendInstanceId: string;
  readonly executionEnvironmentId: string;
  readonly label: string;
  readonly enabled: boolean;
  readonly configurationRevision: number;
}

export interface ConversationTarget {
  readonly backendInstanceId: string;
  readonly connectionProfileId: string;
  readonly executionEnvironmentId: string;
}

export interface ConversationBinding extends ConversationTarget {
  readonly tenantId: string;
  readonly ownerPrincipalId: string;
  readonly applicationThreadId: string;
  readonly backendConversationId: string;
  readonly createdAt: string;
}

export interface BackendHealth {
  readonly available: boolean;
  readonly checkedAt: string;
  readonly diagnostic?: BoundedDisplayText;
}

export interface BackendModelDescriptor {
  readonly provider: string;
  readonly id: string;
  readonly label: string;
  /** Reviewed provider input modalities; text is always required. */
  readonly inputModalities: readonly ("text" | "image")[];
  /** Present only when the provider authoritatively marks this catalog default. */
  readonly isDefault?: true;
  /** Provider-advertised values, in provider order. */
  readonly supportedReasoningEfforts?: readonly string[];
  /** Present only when the provider advertises reasoning choices. */
  readonly defaultReasoningEffort?: string;
  /**
   * Server-only normalized speed metadata. Present only when the provider
   * advertises at least one accelerated tier; Standard is always implied.
   * `offered` is non-empty, unique, and in Sedes order (Fast, Ultrafast).
   * Native service-tier identifiers do not cross this backend contract.
   */
  readonly serviceTiers?: {
    readonly offered: readonly {
      readonly selection: "fast" | "ultrafast";
      readonly description?: string;
    }[];
    readonly defaultSelection: "standard" | "fast" | "ultrafast";
  };
}

/**
 * Exact immutable bytes materialized into the target execution environment.
 * `agentPath` is provider-private and must never enter shared/browser shapes.
 */
const stagedComposerAttachmentPrivateShape = {
  /** Stable lowercase SHA-256 of the exact immutable bytes. */
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  /** Server-derived path that never enters browser protocol. */
  agentPath: z
    .string()
    .min(1)
    .max(4_096)
    .refine((value) => !value.includes("\0"), {
      message: "A staged composer attachment path must not contain NUL.",
    }),
} as const;

export const stagedComposerAttachmentSchema = z.discriminatedUnion("kind", [
  composerAttachmentDescriptorSchema.options[0].extend(
    stagedComposerAttachmentPrivateShape,
  ),
  composerAttachmentDescriptorSchema.options[1].extend(
    stagedComposerAttachmentPrivateShape,
  ),
]);
export type StagedComposerAttachment = z.infer<
  typeof stagedComposerAttachmentSchema
>;

/**
 * Server-only access to canonical application-owned attachment bytes. The
 * implementation is bound to authenticated scope and thread authority; native
 * backends must not interpret `agentPath` as a Sedes-server path.
 */
export interface CanonicalComposerAttachmentByteReader {
  read(
    attachment: StagedComposerAttachment,
    signal?: AbortSignal,
  ): Promise<Buffer>;
}

export type CanonicalComposerAttachmentEvidence = Readonly<{
  id: string;
  kind: StagedComposerAttachment["kind"];
  fileName: string;
  mediaType: string;
  byteSize: number;
  sha256: string;
}>;

/** Ordered, path-free immutable evidence captured under scoped ownership. */
export interface CanonicalComposerAttachmentEvidenceResolver {
  /** Only new provider deliveries need the current staging grant. */
  readonly assertDeliverable?: () => void;
  resolve(): readonly CanonicalComposerAttachmentEvidence[];
}

export interface BackendComposerCommand {
  readonly invocation: string;
  readonly source: "extension" | "prompt";
  readonly description?: string;
  readonly argumentHint?: string;
}

/**
 * Provider-neutral skill catalog entry. `id` is an opaque, workspace-scoped
 * selection identity; `displayName` is optional provider-authored presentation
 * text; and `reference` is native composer syntax used for provider invocation.
 * `aliases` are bounded alternate names for searching this canonical entry;
 * they never replace its selection identity or invocation reference.
 * Native paths and skill bodies never cross this boundary.
 */
export interface BackendSkillDescriptor {
  readonly id: string;
  readonly name: string;
  readonly displayName?: string;
  readonly reference: string;
  readonly description?: string;
  readonly aliases?: readonly string[];
}

export interface BackendCatalog {
  readonly models: readonly BackendModelDescriptor[];
  readonly commands: readonly BackendComposerCommand[];
  readonly skills: readonly BackendSkillDescriptor[];
  readonly notices: readonly BoundedDisplayText[];
}

export interface BackendCatalogContext {
  readonly scope: ExecutionScope;
  readonly workspace: ValidatedWorkspace;
  /** Server-derived binding for a bound thread. Native interpretation stays in
   * its backend; unbound creation intentionally uses that backend's defaults. */
  readonly binding?: ConversationBinding;
  /**
   * An explicit picker read. Backends may refresh their native skill listing
   * without discarding unrelated catalog data; ordinary presentation reads
   * retain the backend's normal freshness policy.
   */
  readonly purpose?: "skill_picker";
}

export interface DiscoveredConversation {
  readonly backendConversationId: string;
  readonly canonicalWorkspacePath: string;
  readonly title?: string;
  readonly updatedAt: string;
  readonly opaqueBindingDetail: string;
  /**
   * Provider-owned ancestry proven by the backend adapter. This remains on the
   * server boundary; native identities and checkpoint locators are never
   * serialized into the browser protocol.
   */
  readonly nativeAncestry?: DiscoveredNativeAncestryEvidence;
}

export interface DiscoveredNativeAncestryEvidence {
  readonly method: "provider_native" | "provider_history_import";
  readonly parentBackendConversationId: string;
  /** Exact provider turn only when the adapter can prove the copied boundary. */
  readonly sourceBackendTurnId?: string;
  /** Exact application operation only when authenticated provider evidence carries it. */
  readonly applicationOperationId?: string;
  /** Backend-verified child identity policy for exact operation evidence. */
  readonly childIdentity?: "application_reserved" | "provider_assigned";
  /** Backend-verified recovery policy for exact operation evidence. */
  readonly creationRecovery?:
    "idempotent" | "exactly_reconcilable" | "potentially_unknown";
}

export interface DiscoverConversationsInput {
  readonly scope: ExecutionScope;
  readonly workspace: ValidatedWorkspace;
  /** Cancels provider enumeration; no page may be persisted after abort. */
  readonly signal: AbortSignal;
  readonly cursor?: string;
  readonly limit: number;
}

export interface DiscoveredConversationPage {
  readonly conversations: readonly DiscoveredConversation[];
  readonly nextCursor?: string;
}

/**
 * Closed creation-identity contract. Lifecycle queries this before any external
 * create call so Pi (application-assigned, replayable) and Codex
 * (provider-assigned, non-replayable) share one typed path.
 */
export type ConversationCreationIdentity =
  | {
      readonly assignment: "application";
      /** Application pre-assigns the backend conversation ID. */
      readonly requestedBackendConversationId: "required";
      /** Pure native-ID formatting, called once before the durable reservation. */
      readonly reserveBackendConversationId: (seed: string) => string;
      /** Drivers may safely replay create for the same operation/id. */
      readonly createReplay: "idempotent";
      /** First submission still completes before durable thread binding. */
      readonly bindBeforeFirstSubmission: false;
    }
  | {
      readonly assignment: "provider";
      /** Provider assigns the native ID; no requested native ID is supplied. */
      readonly requestedBackendConversationId: "forbidden";
      /** Create must never be replayed after the external boundary is crossed. */
      readonly createReplay: "never";
      /** Durably bind the provider identity before the first submission. */
      readonly bindBeforeFirstSubmission: true;
      /** Uncertain create becomes creation_unknown with no auto-adoption. */
      readonly uncertainCreateOutcome: "creation_unknown";
    };

export const APPLICATION_ASSIGNED_CREATION_IDENTITY = Object.freeze({
  assignment: "application",
  requestedBackendConversationId: "required",
  reserveBackendConversationId: (seed: string) => seed,
  createReplay: "idempotent",
  bindBeforeFirstSubmission: false,
} as const satisfies ConversationCreationIdentity);

export const PROVIDER_ASSIGNED_CREATION_IDENTITY = Object.freeze({
  assignment: "provider",
  requestedBackendConversationId: "forbidden",
  createReplay: "never",
  bindBeforeFirstSubmission: true,
  uncertainCreateOutcome: "creation_unknown",
} as const satisfies ConversationCreationIdentity);

export type ConversationSubmissionSource =
  | { readonly kind: "user" }
  | {
      readonly kind: "automation";
      readonly automationId: string;
      readonly automationRunId: string;
    };

export interface CreateConversationInput {
  readonly scope: ExecutionScope;
  /** Durable Sedes thread whose execution settings govern this creation. */
  readonly applicationThreadId: string;
  readonly applicationOperationId: string;
  /** Durable origin used by backend execution-policy enforcement. */
  readonly source: ConversationSubmissionSource;
  readonly workspace: ValidatedWorkspace;
  /**
   * Application-assigned reservation. Required when the driver's creation
   * identity uses application assignment; forbidden for provider assignment.
   * Drivers that support idempotent create must treat replay of the same
   * operation and requested ID as returning the same conversation.
   */
  readonly requestedBackendConversationId?: string;
  /**
   * Durable provider-create correlation (for example Codex `threadSource`).
   * Required when the driver's creation identity uses provider assignment.
   */
  readonly creationCorrelation?: string;
  readonly title?: string;
}

export interface CreateConversationResult {
  readonly backendConversationId: string;
  readonly reconciliationToken: string;
  readonly opaqueBindingDetail: string;
}

export interface AttachConversationInput {
  readonly scope: ExecutionScope;
  readonly binding: ConversationBinding;
  readonly workspace: ValidatedWorkspace;
  readonly opaqueBindingDetail: string;
  /**
   * Publish only after this exact native owner is controllable, independently
   * of transcript hydration. Revoke the registration when owner authority is
   * lost; a replacement owner must publish a new generation. This callback
   * never authorizes launching or resuming work merely to make Stop available.
   */
  readonly onControlReady?: (control: ConversationControl) => void;
  /**
   * Exact input consumption proved independently of transcript hydration.
   * This is a notification, never a provider-effect or retry authorization.
   * The consumer serializes it with projected submission/completion evidence.
   */
  readonly onSubmissionObserved?: (input: { readonly backendCorrelation: string }) => void;
  /** Wake a waiting Steer or reconcile a tracked one. The signal alone proves no delivery. */
  readonly onSteerStatusChanged?: (input: { readonly backendCorrelation: string }) => void;
}

export interface ReadConversationInput {
  readonly scope: ExecutionScope;
  readonly binding: ConversationBinding;
  readonly workspace: ValidatedWorkspace;
  readonly opaqueBindingDetail: string;
  readonly signal?: AbortSignal;
}

export interface ConversationReadResult {
  readonly snapshot: BackendConversationSnapshot;
  readonly usage: UsageSnapshot;
}

/**
 * A bounded provider-history acquisition, independent of an executing agent.
 * Opening or paging it must not attach/resume a conversation, issue agent-tool
 * credentials, load executable extensions, or mutate native transcript data.
 * Infrastructure needed to reach the native store may still be connected.
 * Cursors and native identity remain private to this reader's lifetime.
 */
export interface ConversationHistoryReader {
  readSnapshot(input: EstablishProjectionInput): Promise<{
    readonly snapshot: BackendConversationSnapshot;
    readonly history: {
      readonly operational: boolean;
      readonly previousCursor?: string;
    };
  }>;
  history(input: HistoryPageInput): Promise<BackendHistoryPage>;
  locateTurn(input: LocateTurnInput): Promise<LocateTurnResult>;
  /** Optional positive proof that the prior owner of this exact historical turn has stopped.
   * This conveys no completion outcome and must never start or interrupt provider work. */
  confirmTurnOwnerStopped?(input: { readonly backendTurnId: string; readonly signal: AbortSignal }): Promise<boolean>;
  backendCapabilities(): Promise<BackendCapabilityDocument>;
  usage(): Promise<UsageSnapshot>;
  close(): Promise<void>;
}

export interface BackendCheckpointRef {
  readonly backendInstanceId: string;
  readonly kind: "conversation_leaf";
  readonly opaqueReference: string;
}

export interface ResolveBranchCheckpointInput {
  readonly scope: ExecutionScope;
  readonly binding: ConversationBinding;
  readonly workspace: ValidatedWorkspace;
  readonly opaqueBindingDetail: string;
  readonly selection: BranchCheckpointSelection;
}

export type BranchCheckpointSelection =
  | {
      readonly kind: "latest_completed";
      /**
       * The newest completed turn the actor resolved and records as the fork
       * source. The backend resolves its own newest completed turn and fails
       * when that differs; it never forks another turn.
       */
      readonly backendTurnId: string;
    }
  | { readonly kind: "latest_provider_snapshot" }
  | {
      readonly kind: "selected_completed_turn";
      readonly backendTurnId: string;
      readonly boundary: "completed_turn_inclusive";
    };

interface BranchConversationInputBase {
  readonly scope: ExecutionScope;
  /** Reserved Sedes child whose backend-owned state is finalized on success. */
  readonly childApplicationThreadId: string;
  readonly applicationOperationId: string;
  readonly sourceBinding: ConversationBinding;
  readonly sourceOpaqueBindingDetail: string;
  readonly workspace: ValidatedWorkspace;
  readonly sourceCheckpoint: BackendCheckpointRef;
  /** Required for application-reserved branch identities; forbidden otherwise. */
  readonly requestedBackendConversationId?: string;
  /** Durable provider correlation when the provider assigns the child identity. */
  readonly creationCorrelation?: string;
  /** Effective source settings captured atomically with checkpoint resolution. */
  readonly inheritedSettings?: BackendEffectiveSettings;
  readonly title?: string;
}

export type BranchConversationInput = BranchConversationInputBase & {
  readonly source:
    | { readonly kind: "user" }
    | Extract<ConversationSubmissionSource, { readonly kind: "automation" }>;
};

export interface ReconcileSubmissionInput {
  readonly scope: ExecutionScope;
  /** An automatic queue check cannot close unknown outcomes. Retain the evidence for recovery. */
  readonly preserveUnknownOutcome?: true;
  /** Check whether a timed-out write can use its one additional attempt. */
  readonly checkSteerResend?: true;
  readonly binding?: ConversationBinding;
  readonly opaqueBindingDetail?: string;
  readonly workspace: ValidatedWorkspace;
  readonly applicationOperationId: string;
  /**
   * Some drivers can reconcile from the durable application operation and
   * conversation binding alone. A token is included only when one was
   * durably obtained before the submission outcome became unknown.
   */
  readonly reconciliationToken?: string;
  readonly retryAnchor?: string;
  /** Ordered, path-free attachment identity re-resolved under durable ownership. */
  readonly attachmentEvidence?: readonly CanonicalComposerAttachmentEvidence[];
  /**
   * Only for a Steer. The application compares each candidate with the exact
   * persisted target under its original thread binding. This can prove that
   * the turn ended without using the input. It never authorizes a resend.
   */
  readonly steerTarget?:
    | { readonly kind: "conversation" }
    | { readonly kind: "turn"; readonly matchesBackendTurnId: LocateTurnInput["matchesBackendTurnId"] };
}

export type SubmissionReconciliation =
  /** Steer only. The exact live owner retains the request, before native enqueue is proven. */
  | { readonly status: "dispatched" }
  /** Steer only. Native enqueue is established, but consumption is still pending. */
  | { readonly status: "pending_materialization" }
  | {
      readonly status: "accepted";
      readonly backendTurn?: BackendTurn;
      readonly completionIdentity?: string;
    }
  /**
   * Proven never accepted. `retryable: false` forbids an automatic resend:
   * the application returns the input to the user, with `diagnostic` when
   * given (for example, a provider withdrew queued input on Stop).
   */
  | {
      readonly status: "not_accepted";
      readonly retryable: boolean;
      /** Exact transport proof that no prompt was sent for this operation. */
      readonly delivery?: "not_sent";
      /** Exact Steer target completed normally with no use of this attempt. */
      readonly unusedCompletedTurn?: true;
      readonly diagnostic?: BoundedDisplayText;
    }
  /** Tracking is terminal, but prior consumption is unknown. Never auto-retry. */
  | { readonly status: "failed_unknown"; readonly diagnostic: BoundedDisplayText }
  | {
      readonly status: "unresolved";
      readonly diagnostic: BoundedDisplayText;
      /** A healthy observation of this exact live turn permits one separate
       * attempt after a lost write reply. The first copy may still land. */
      readonly steerResendAvailable?: true;
    };

export interface EstablishedBackendProjection {
  readonly handleSequence: number;
  readonly snapshot: BackendConversationSnapshot;
  /** Terminal turns recovered from an earlier observation gap, never newly live. */
  readonly recoveredCompletionTurnIds?: readonly string[];
  /**
   * History boundary captured atomically with `snapshot`. The cursor remains
   * backend-private and names the page immediately older than this exact
   * projection window.
   */
  readonly history: {
    readonly operational: boolean;
    readonly previousCursor?: string;
  };
  subscribeFromNext(listener: BackendEventListener): Unsubscribe;
}

export interface EstablishProjectionInput {
  /**
   * Cancels the entire establishment operation. A backend that can invalidate
   * its handle while capture is pending must make every establishment wait
   * abort-responsive so this operation settles promptly after cancellation;
   * an aborted operation must not return an installable projection.
   */
  readonly signal: AbortSignal;
}

export interface HistoryPageInput {
  readonly cursor?: string;
  readonly limit: number;
  /**
   * Cancels this request-local page acquisition. A backend must observe the
   * signal before starting provider work and across every abortable wait.
   */
  readonly signal?: AbortSignal;
}

export interface BackendHistoryPage {
  readonly orderedBackendTurnIds: readonly string[];
  readonly turnsById: Readonly<Record<string, BackendTurn>>;
  readonly itemsById: BackendConversationSnapshot["itemsById"];
  readonly previousCursor?: string;
}

/**
 * Server-internal targeted history lookup. The application supplies only an
 * identity predicate, so provider-native turn identities never cross the
 * backend boundary. Candidate limits bound source enumeration independently
 * of the cost of hydrating one matched turn.
 */
export interface LocateTurnInput {
  /** Pure synchronous identity comparison; it must not retain the native ID. */
  readonly matchesBackendTurnId: (backendTurnId: string) => boolean;
  /** Positive safe integer; counts native turn candidates, newest first. */
  readonly maximumTurnCandidates: number;
  readonly signal?: AbortSignal;
}

export type LocateTurnResult =
  | {
      readonly status: "found";
      /** Exactly one whole matched turn, with no continuation cursor. */
      readonly page: BackendHistoryPage;
    }
  | { readonly status: "not_found" }
  | { readonly status: "search_limit_reached" };

export interface SubmitTurnInput {
  readonly applicationOperationId: string;
  readonly mutationId: string;
  /** Durable origin used by backend execution-policy enforcement. */
  readonly source: ConversationSubmissionSource;
  /** Caller-generated durable identity that the driver must echo on acceptance. */
  readonly reconciliationToken: string;
  /** May be empty when a selected skill, attachment, or Task context supplies input. */
  readonly text: string;
  readonly contextExcerpts: readonly ContextExcerpt[];
  readonly taskContexts: readonly MaterializedTaskContext[];
  readonly attachments: readonly StagedComposerAttachment[];
  /** Production delivery always supplies this; byte-native backends require it. */
  readonly attachmentBytes?: CanonicalComposerAttachmentByteReader;
  readonly attachmentEvidence?: CanonicalComposerAttachmentEvidenceResolver;
  /** Opaque selection re-resolved by the owning backend at submission time. */
  readonly selectedSkillId?: string;
}

export interface SubmitTurnResult {
  readonly accepted: true;
  readonly reconciliationToken: string;
  /** Stable application correlation carried by the eventual terminal turn. */
  readonly completionCorrelation: string;
  readonly backendTurnId?: string;
}

export interface SteerTurnInput {
  /** Recheck a linked attempt immediately before the provider write. */
  readonly assertSteerResendCurrent?: () => void;
  readonly steerResendOf?: string;
  readonly applicationOperationId: string;
  readonly mutationId: string;
  /** Caller-generated durable identity that the driver must echo on acceptance. */
  readonly reconciliationToken: string;
  /** Explicit backend-normalized targeting; conversation targets have no turn fence. */
  readonly target: SteerTarget;
  /** May be empty when a selected skill, attachment, or Task context supplies input. */
  readonly text: string;
  readonly contextExcerpts: readonly ContextExcerpt[];
  readonly taskContexts: readonly MaterializedTaskContext[];
  readonly attachments: readonly StagedComposerAttachment[];
  /** Production delivery always supplies this; byte-native backends require it. */
  readonly attachmentBytes?: CanonicalComposerAttachmentByteReader;
  readonly attachmentEvidence?: CanonicalComposerAttachmentEvidenceResolver;
  /** Opaque selection re-resolved by the owning backend at submission time. */
  readonly selectedSkillId?: string;
}

type SteerTurnResultBase = {
  readonly reconciliationToken: string;
  /** Stable application correlation carried by the eventual terminal turn. */
  readonly completionCorrelation: string;
};

export type SteerTurnResult =
  | (SteerTurnResultBase & {
      /** The exact live owner holds the request. Later provider dispatch stays fenced until native enqueue or consumption. */
      readonly status: "dispatched";
      readonly backendTurnId?: never;
    })
  | (SteerTurnResultBase & {
      /** The backend has authoritatively observed the steered user message. */
      readonly status: "accepted";
      readonly backendTurnId: string;
    })
  | (SteerTurnResultBase & {
      /**
       * The live backend generation acknowledged its volatile native enqueue,
       * but the user message is not durable/provider-authoritative yet.
       */
      readonly status: "pending_materialization";
      readonly backendTurnId?: string;
    });

export interface InterruptConversationInput {
  readonly applicationOperationId: string;
  /**
   * Original server admission deadline in epoch milliseconds. A replay must
   * never extend it. Select any native target once at dispatch; the shared
   * operation has no earlier projected-turn precondition.
   */
  readonly deadlineAt: number;
  readonly signal?: AbortSignal;
}

/** Actor serialization for bounded provider-feature work. Stop uses independent control. */
export interface ProviderFeatureCoordinator {
  run<T>(operation: () => Promise<T>): Promise<T>;
  isIdle(): boolean;
  /** Fires after the actor has projected a transition to authoritative idle. */
  subscribeIdle(listener: () => void): Unsubscribe;
}

/** Existing native control authority; contains no transcript dependency. */
export interface ConversationControl {
  readonly generation: string;
  /** Aborts when this published control authority is revoked. */
  readonly lifetime: AbortSignal;
  interrupt(input: InterruptConversationInput): Promise<void>;
  reconcileInterrupt(input: InterruptConversationInput): Promise<BackendMutationReconciliation>;
  /** Best-effort normalized feature cleanup after an accepted Stop. */
  readonly mutateProviderFeature?: ConversationHandle["mutateProviderFeature"];
}

export type RegisteredBackendActionId =
  "rename" | "compact" | "set_model" | "set_thinking_level" | "set_tool_access";

export type RegisteredBackendActionInput = {
  readonly applicationOperationId: string;
} & (
  | {
      readonly action: "rename";
      readonly title: string;
    }
  | {
      readonly action: "compact";
      readonly instructions?: string;
    }
  | {
      readonly action: "set_model";
      readonly provider: string;
      readonly modelId: string;
      /** Exact effort chosen with this model, validated again at the provider boundary. */
      readonly reasoningEffort?: string;
    }
  | {
      readonly action: "set_thinking_level";
      readonly level: string;
    }
  | {
      readonly action: "set_tool_access";
      readonly mode: string;
    }
);

export interface BackendActionResult {
  readonly accepted: true;
  readonly capabilityRevision?: string;
  /** The model was applied, but its companion effort was definitively
   * refused. Require a new choice before taking input on this thread. */
  readonly requiresThinkingLevel?: true;
}

export type InteractionResponseInput = BackendInteractionResponseInput;

export type BackendMutationReconciliation =
  | { readonly outcome: "accepted"; readonly requiresThinkingLevel?: true }
  | { readonly outcome: "not_applied" }
  | { readonly outcome: "unknown" };

export type Unsubscribe = () => void;
export type BackendEventListener = (event: SequencedBackendEvent) => void;

/** Server-only native recovery; never replays a submitted input. */
export interface RecoverModelFailureInput {
  readonly backendTurnId: string;
  readonly mutationId: string;
  /** Recheck immediately before every external effect after asynchronous work. */
  readonly isCurrent: () => boolean;
  /** Called after durable admission; does not itself restore the retry allowance. */
  readonly onAdmitted: () => void;
}

export interface ConversationHandle {
  /** The adapter can prove a distinct provider-initiated turn and its visible reply on its live rail. */
  readonly supportsProviderStartedReplies?: true;
  readonly binding: ConversationBinding;
  /** Whether idle client eviction can detach while native background work remains resident. */
  readonly automaticEviction: "requires_quiescence" | "client_detach";

  /** A replacement connection's lifetime, announced by a raw sequence gap.
   * Stable across notifications on that connection; loss or close aborts it. */
  readonly projectionReconnectLifetime?: AbortSignal | undefined;

  /** Provider outcomes still settling after live work ends; blocks ordinary retirement. */
  readonly retirementBlocked?: boolean;

  /**
   * Current native quiescence permits archive-only retirement despite an
   * incomplete historical turn. This never proves completion or admits input.
   * Omission keeps ordinary strict retirement; providers invalidate this proof
   * when observations change or fail. Archive rechecks provider residency after
   * retiring the handle under the application admission fence.
   */
  readonly archiveRetirementSafe?: boolean;

  /**
   * After management confirms that a ready successor replaced this handle's
   * provider service, closing the handle needs no provider effect and its
   * release is provable without the retired service. Such a successor starts
   * only after its predecessor and every process it launched are retired.
   * The handle also reports no backend-local obligation, such as an
   * unverified submission receipt or a pending tool call. False vetoes
   * replacement retirement even while the runtime still appears settled.
   * The actor still requires its own settled evidence. Omission keeps a
   * disconnected runtime fenced until explicit Stop or Restart.
   */
  readonly providerServiceReplacementSafe?: boolean;

  /** A conversation Steer admitted while running may start the next turn. */
  readonly supportsSettledConversationSteer?: true;

  /**
   * Captures a replacement baseline only after the caller has detached the
   * preceding projection subscription. The handle must buffer or journal the
   * gap through `subscribeFromNext`; lifetime-invalidating events remain
   * observable through the independent raw `subscribe` rail.
   */
  establishProjection(
    input: EstablishProjectionInput,
  ): Promise<EstablishedBackendProjection>;
  history(input: HistoryPageInput): Promise<BackendHistoryPage>;
  locateTurn(input: LocateTurnInput): Promise<LocateTurnResult>;
  backendCapabilities(): Promise<BackendCapabilityDocument>;
  usage(): Promise<UsageSnapshot>;

  /**
   * Captures an opaque, bounded description of the durable conversation
   * history immediately before a new submission. The handle must reject this
   * operation unless the conversation is authoritatively settled: either idle
   * after a successful or interrupted turn, or failed after a completed
   * attempt.
   */
  captureSubmissionRetryAnchor(): Promise<string>;
  /** Live, bounded evidence that this turn belongs to native autonomous work. */
  isNativeRecoveryTurn?(backendTurnId: string): boolean;
  /** Optional native recovery. Any returned outcome forbids a text fallback. */
  recoverModelFailure?(input: RecoverModelFailureInput): Promise<"accepted" | "uncertain" | "rejected">;
  submit(input: SubmitTurnInput): Promise<SubmitTurnResult>;
  steer(input: SteerTurnInput): Promise<SteerTurnResult>;
  interrupt(input: InterruptConversationInput): Promise<void>;
  reconcileInterrupt(
    input: InterruptConversationInput,
  ): Promise<BackendMutationReconciliation>;
  perform(input: RegisteredBackendActionInput): Promise<BackendActionResult>;
  reconcileAction(
    input: RegisteredBackendActionInput,
  ): Promise<BackendMutationReconciliation>;
  respond(input: InteractionResponseInput): Promise<void>;
  reconcileInteractionResponse(
    input: InteractionResponseInput,
  ): Promise<BackendMutationReconciliation>;

  /** Installs actor ordering and authoritative-idle observation for provider work. */
  setProviderFeatureCoordinator?(coordinator: ProviderFeatureCoordinator): void;

  /**
   * Optional durable external provider-feature mutation. Local features
   * (for example codex.execution) stay in action persistence; external
   * features that require provider RPC implement this path.
   */
  mutateProviderFeature?(input: {
    readonly featureId: string;
    readonly schemaVersion: number;
    readonly actionId: string;
    readonly arguments: unknown;
  }): Promise<{
    readonly outcome: "accepted" | "uncertain" | "rejected";
    readonly projectedState?: unknown;
    readonly safeMessage?: string;
  }>;

  /**
   * Observes raw normalized handle events independently of a projection
   * generation. In particular, an irreversible `provider_handle_closed`
   * invalidation must remain observable while projection replacement is in
   * flight.
   */
  subscribe(listener: (event: BackendConversationEvent) => void): Unsubscribe;
  close(options?: { readonly reason: "evicted" }): Promise<void>;
  /**
   * Retries an already failed handle cleanup after an explicit scoped Stop
   * attempt. Success must prove release of the original owned resources;
   * merely having marked the handle closed is insufficient. Absence keeps
   * failed handle cleanup fenced. Never starts a replacement provider owner.
   */
  retryCloseAfterStop?(): Promise<void>;
}

export interface ConversationBackendDriver {
  readonly instance: AgentBackendInstance;
  readonly connection: AgentConnectionProfile;

  /** Explicit selection may wait for provider initialization already in progress. */
  health(options?: { readonly waitForInitialization: AbortSignal }): Promise<BackendHealth>;
  catalog(context: BackendCatalogContext): Promise<BackendCatalog>;
  discover(
    input: DiscoverConversationsInput,
  ): Promise<DiscoveredConversationPage>;
  create(input: CreateConversationInput): Promise<CreateConversationResult>;
  attach(input: AttachConversationInput): Promise<ConversationHandle>;
  openHistory(input: ReadConversationInput): Promise<ConversationHistoryReader>;
  resolveBranchCheckpoint(
    input: ResolveBranchCheckpointInput,
  ): Promise<BackendCheckpointRef>;
  branchConversation(
    input: BranchConversationInput,
  ): Promise<CreateConversationResult>;
  reconcileSubmission(
    input: ReconcileSubmissionInput,
  ): Promise<SubmissionReconciliation>;
  /**
   * Release provider-owned residency for strict maintenance, such as changing
   * tool exposure after retiring the local conversation handle.
   * Backends whose provider state never outlives a handle omit this. It must
   * never stop outstanding provider work: it reports `busy` instead. It first
   * applies retained provider output no runtime has applied, and reports
   * `undelivered` if that output still holds the residency.
   */
  releaseConversationResidency?(
    input: ReleaseConversationResidencyInput,
  ): Promise<"released" | "busy" | "undelivered">;
  /** Inspect only the bound, existing provider owner while archive admission is fenced.
   * Omitted by backends whose ownership ends with the Sedes handle. */
  prepareArchive?(input: PrepareConversationArchiveInput): Promise<ConversationArchivePreparation>;
  /**
   * Optional provider-owned archive synchronization. Inventory remains owned
   * by Sedes; inspection and archived-history reads never restore execution.
   * Backends without native archival deliberately omit this method.
   */
  nativeArchive?(
    input: NativeConversationArchiveInput,
  ): Promise<NativeConversationArchiveResult>;
}

export interface NativeConversationArchiveInput {
  readonly scope: ExecutionScope;
  readonly binding: ConversationBinding;
  readonly workspace: ValidatedWorkspace;
  readonly action: "inspect" | "archive" | "restore";
  readonly signal?: AbortSignal;
}

export interface NativeConversationArchiveResult {
  readonly state: "active" | "archived" | "missing" | "busy" | "disabled";
  readonly changed: boolean;
}

export interface ReleaseConversationResidencyInput {
  /** Tool edits require a session that will accept new configuration on reattach.
   * Ordinary cleanup only needs to release the existing provider resources. */
  readonly purpose?: "tool_refresh";
  readonly scope: ExecutionScope;
  readonly binding: ConversationBinding;
  readonly workspace: ValidatedWorkspace;
  readonly opaqueBindingDetail: string;
}

export type ArchivePreparationStage = "prepare_inventory" | "retire_runtime" | "resolve_target" | "provider_check" |
  "acquire_connection" | "await_connection_close" | "reconnect" | "apply_output" | "acknowledge_output" | "validate_inventory";

export interface PrepareConversationArchiveInput extends ReleaseConversationResidencyInput {
  readonly signal: AbortSignal;
  /** Diagnostic phase of the current wait, scoped to this archive. */
  onStage?(stage: ArchivePreparationStage): void;
  /** Persist positive evidence before the next fallible read or acknowledgement. */
  markObserved(): void;
  /** Opaque identity of the specific generation known to hold unapplied output. */
  readonly retainedOwner: string | undefined;
  markRetained(owner: string): void;
  /** Requires proof that this generation's retained facts were applied and acknowledged. */
  markSettled(owner: string): void;
  /** Commit scoped application effects. Only backend-proven terminal turns may be included. */
  settle(snapshot: BackendConversationSnapshot, recoveredCompletionTurnIds: readonly string[]): Promise<void>;
}

export type ConversationArchivePreparation =
  | {
      readonly outcome: "released";
      /** Backend-private, valid only inside this archive fence. */
      readonly releaseEvidence?: object;
    }
  | { readonly outcome: "offline" }
  | { readonly outcome: "busy" | "inconclusive"; readonly reason?: string };

export interface BackendErrorShape {
  readonly category:
    | "unavailable"
    | "incompatible_protocol"
    | "invalid_state"
    | "permission_denied"
    | "not_found"
    | "overloaded"
    | "rejected"
    | "submission_unknown"
    | "internal";
  readonly retryable: boolean;
  readonly crossedSubmissionBoundary: boolean;
  readonly safeMessage: string;
  readonly backendCode?: string;
  /** Positive evidence that the operation never reached the provider.
   * For submit, this concerns only the prompt, independently of creation. */
  readonly delivery?: "not_sent";
  /** The provider withdrew this operation before use. Only an explicit new send is safe. */
  readonly withdrawn?: true;
  /**
   * Positive pre-admission evidence only. An interaction or runtime transition
   * suspends delivery. Target loss and the explicit capacity disposition permit
   * the same operation to be reused for Submit, the latter only for a Steer
   * selected by the server. Never infer either from a retryable error.
   */
  readonly steerRejectionReason?:
    | "target_no_longer_active"
    | "interaction_pending"
    | "runtime_transition"
    | "queue_fallback_available";
  /**
   * The adapter proved this transient Steer failure had no effect and the
   * same operation can safely be attempted again. A retryable error alone
   * grants no such permission.
   */
  readonly steerRetryAvailable?: true;
  /** A failure preparing an individual input has a finite retry budget. */
  readonly steerInputPreparation?: true;
  /** Lost response to a Steer write. Requires fresh, explicit provider
   * permission before a separate, potentially duplicate attempt. */
  readonly steerOutcomeUnknown?: true;
  /**
   * A definite fork failure that a new fork of the same boundary would repeat
   * (for example an unsupported runtime or a deterministic history mismatch).
   * The application then does not offer to start another fork.
   */
  readonly forkRestart?: "futile";
  /** Repeating this exact projection acquisition cannot repair a proved fixed failure. */
  readonly projectionRecovery?: "futile";
}

export class BackendError extends Error implements BackendErrorShape {
  readonly category: BackendErrorShape["category"];
  readonly retryable: boolean;
  readonly crossedSubmissionBoundary: boolean;
  readonly backendCode?: string;
  readonly delivery?: BackendErrorShape["delivery"];
  readonly withdrawn?: BackendErrorShape["withdrawn"];
  readonly steerRejectionReason?: BackendErrorShape["steerRejectionReason"];
  readonly steerRetryAvailable?: BackendErrorShape["steerRetryAvailable"];
  readonly steerInputPreparation?: BackendErrorShape["steerInputPreparation"];
  readonly steerOutcomeUnknown?: BackendErrorShape["steerOutcomeUnknown"];
  readonly forkRestart?: BackendErrorShape["forkRestart"];
  readonly projectionRecovery?: BackendErrorShape["projectionRecovery"];
  /**
   * Bounded, server-only evidence that an external mutation whose immediate
   * result was uncertain may later become authoritative. The owning mutation
   * boundary must drain this continuation; it is never serialized or exposed
   * through browser protocol.
   */
  readonly lateMutationReconciliation?: Promise<BackendMutationReconciliation>;

  constructor(
    input: BackendErrorShape,
    options?: ErrorOptions & {
      readonly lateMutationReconciliation?: Promise<BackendMutationReconciliation>;
    },
  ) {
    super(input.safeMessage, options);
    this.name = "BackendError";
    this.category = input.category;
    this.retryable = input.retryable;
    this.crossedSubmissionBoundary = input.crossedSubmissionBoundary;
    this.backendCode = input.backendCode;
    this.delivery = input.delivery;
    this.withdrawn = input.withdrawn;
    this.steerRejectionReason = input.steerRejectionReason;
    this.steerRetryAvailable = input.steerRetryAvailable;
    this.steerInputPreparation = input.steerInputPreparation;
    this.steerOutcomeUnknown = input.steerOutcomeUnknown;
    this.forkRestart = input.forkRestart;
    this.projectionRecovery = input.projectionRecovery;
    this.lateMutationReconciliation = options?.lateMutationReconciliation;
  }

  get safeMessage(): string {
    return this.message;
  }
}
