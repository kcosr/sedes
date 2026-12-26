import { hasOutstandingBackgroundActivity } from "../../shared/protocol/background-activity.js";
import { isNonBlockingFailure, queuedMessageCount } from "../../shared/queued-input-order.js";
import { initialThreadSettingsReady, threadInputDeliveryAvailability } from "./thread-input-readiness.js";
import { turnSummaryReserveBytes } from "./turn-summary-budget.js";
import { serializedUtf8Bytes, MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES } from "../../shared/protocol/payload.js";
import type { TurnSummaryDescriptor } from "../../shared/protocol/turn-summaries.js";
import { threadPayloadTooLarge } from "../domain/errors.js";
import { fitApplicationItemsToSnapshot } from "./application-publication-projection.js";
import type { UsageService } from "../usage/usage-service.js";
import { threadParkAction } from "../../shared/thread-parking.js";
import { settleOperation, settlementCapabilityRevision } from "./thread-settlement-capability.js";
import { createHash } from "node:crypto";
import type { BackendCapabilityDocument } from "../../shared/protocol/backend.js";
import type { BackendEffectiveSettings } from "../../shared/protocol/backend.js";
import type {
  ListComposerSkillsQuery,
  QueuedInputPresentation,
  ThreadApplicationMutationResult,
  ThreadApplicationOperation,
} from "../../shared/protocol/api.js";
import {
  normalizedThreadSnapshotSchema,
  conversationTurnSourceRevision,
  type BackendInteraction,
  type ComposerCommandDescriptor,
  type ComposerSkillCatalog,
  type ComposerSkillDescriptor,
  type ConversationHistoryWindow,
  type NormalizedThreadRecovery,
  type NormalizedThreadAttention,
  type NormalizedThreadAgentToolPolicy,
  type NormalizedThreadExecutionWorkspace,
  type NormalizedThreadSavedAgentOrigin,
  type NormalizedThreadSnapshot,
  type NormalizedThreadEvent,
  type NormalizedThreadSummary,
  type QueuedInputSummary,
  type SettingDescriptor,
  type ThreadCapabilityDocument,
  type ThreadRunState,
  type ThreadSettingsSnapshot,
  type UsageSnapshot,
} from "../../shared/protocol/conversation.js";
import type {
  AutomationCapability,
  BackendPresentation,
} from "../../shared/protocol/conversation.js";
import type {
  ProviderFeatureCapability,
  ProviderFeatureStateEnvelope,
} from "../../shared/protocol/provider-feature.js";
import { BackendError } from "../backends/contracts.js";
import type {
  AcquireConversationActorInput,
  ConversationActorManager,
} from "./conversation-actor-manager.js";
import type { ConversationActorSnapshotState, TurnSummaryProjection } from "./conversation-actor.js";
import { projectedThreadForkSourceCapability } from "./conversation-projector.js";
import type { RequestScope } from "../identity/identity-provider.js";
import type { ThreadActionPersistenceProvider } from "./thread-mutation-gateway.js";
import type { ComposerAttachmentDeliveryService } from "../composer-attachments/composer-attachment-delivery-service.js";
import { COMPOSER_ATTACHMENT_POLICY } from "../../shared/protocol/composer-attachments.js";
import { hasDeliverableComposerInput } from "../../shared/protocol/conversation.js";
import { interactionRunState } from "./thread-interaction-run-state.js";
import type { AbandonedInputOperationsResult, DirectInputRequest, DirectInputReceipt, DirectInputReceiptLookup, ThreadInputContext } from "../../shared/protocol/thread-input.js";

type InventoryThread = Omit<
  NormalizedThreadSummary,
  "runState" | "queuedInputCount"
>;

export interface AuthorizedThreadApplicationState {
  readonly tenantId: string;
  readonly ownerPrincipalId: string;
  /** Server-only backend authority used to resolve module contributions. */
  readonly backendInstanceId: string;
  /** Server-derived immutable binding identity, projected only for display. */
  readonly backendSessionId?: string;
  readonly thread: InventoryThread;
  readonly executionWorkspace: NormalizedThreadExecutionWorkspace;
  readonly createdWithAgent?: NormalizedThreadSavedAgentOrigin;
  readonly workspace: NormalizedThreadSnapshot["workspace"];
  readonly environment: NormalizedThreadSnapshot["environment"];
  readonly draft: NormalizedThreadSnapshot["draft"];
  readonly stashes: NormalizedThreadSnapshot["stashes"];
  readonly agentTools: NormalizedThreadAgentToolPolicy;
  readonly attention: NormalizedThreadAttention;
}

/**
 * The inventory reader is the authorization boundary. Implementations must
 * scope the lookup by both tenant and owner; the service verifies the returned
 * ownership again before consulting any runtime dependency.
 */
export interface ThreadApplicationInventoryReader {
  getAuthorized(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<AuthorizedThreadApplicationState>;
}

export type ThreadTurnSummaryReader = (
  scope: RequestScope, threadId: string, source: TurnSummaryProjection, ids: readonly string[],
) => Record<string, TurnSummaryDescriptor>;

export type ThreadConversationCapture =
  | {
      readonly status: "connected";
      readonly state: ConversationActorSnapshotState;
      readonly assertCurrentSummarySource?: () => void;
    }
  | {
      readonly status: "disconnected";
    };

export interface ThreadApplicationConversationReader {
  currentInventoryTurn(scope: RequestScope, applicationThreadId: string): string | undefined;
  capture(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<ThreadConversationCapture>;
}

export interface ThreadApplicationActorTargetResolver {
  resolve(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<AcquireConversationActorInput>;
}

/**
 * Resolves the immutable application binding and borrows the process-wide
 * single-writer actor only for the duration of a snapshot capture.
 */
export class ActorBackedThreadApplicationConversationReader implements ThreadApplicationConversationReader {
  readonly #actors: Pick<ConversationActorManager, "acquire" | "currentInventoryTurn">;
  readonly #targets: ThreadApplicationActorTargetResolver;

  constructor(input: {
    readonly actors: Pick<ConversationActorManager, "acquire" | "currentInventoryTurn">;
    readonly targets: ThreadApplicationActorTargetResolver;
  }) {
    this.#actors = input.actors;
    this.#targets = input.targets;
  }

  currentInventoryTurn(scope: RequestScope, applicationThreadId: string): string | undefined {
    return this.#actors.currentInventoryTurn(scope, applicationThreadId);
  }

  async capture(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<ThreadConversationCapture> {
    let authorizedHistoryTarget = false;
    try {
      const target = await this.#targets.resolve(scope, applicationThreadId);
      assertActorTargetScope(scope, applicationThreadId, target);
      authorizedHistoryTarget = target.access === "history";
      const acquired = await this.#actors.acquire(target, {
        idleRelease: "retain",
      });
      try {
        const state = await acquired.actor.captureSnapshotState();
        return {
          status: "connected",
          state,
          assertCurrentSummarySource: () => acquired.actor.assertCurrentSummarySource(
            state.timeline.generation, state.timeline, state.timeline.orderedTurnIds),
        };
      } finally {
        acquired.release();
      }
    } catch (error) {
      // Native history failure must not hide authorized archived inventory.
      // Resolver and scope failures never establish this permission.
      if (
        error instanceof BackendError &&
        (error.category === "unavailable" || error.category === "overloaded" ||
          (authorizedHistoryTarget && (
            error.category === "not_found" ||
            error.category === "rejected" ||
            error.category === "invalid_state" ||
            error.category === "incompatible_protocol" ||
            error.category === "permission_denied"
          )))
      ) {
        return { status: "disconnected" };
      }
      throw error;
    }
  }
}

export interface ThreadApplicationQueueReader {
  /** Scoped retained input read; no runtime acquisition or delivery side effects. */
  read(
    scope: RequestScope,
    applicationThreadId: string,
    queuedInputId: string,
  ): Promise<QueuedInputPresentation>;
  list(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<readonly QueuedInputSummary[]>;
}

export interface ThreadApplicationPresentation {
  /** Optional next-turn model for backend-owned agent quota matching. Server only. */
  readonly quotaModelId?: string;
  readonly revision: string;
  readonly backend: BackendPresentation;
  readonly interactionMode: "interactive" | "read_only";
  readonly settings: ThreadSettingsSnapshot;
  readonly settingDescriptors: readonly SettingDescriptor[];
  /** Settings applied locally to the next provider submission. */
  readonly nextTurnSettingIds?: readonly SettingDescriptor["id"][];
  /** Provider execution policy for attach/enable/run automation controls. */
  readonly automationAllowed?: boolean;
  /** Backend can copy drafts, but cannot fork started conversations. */
  readonly automationForkDraftOnly?: boolean;
  readonly providerFeatureCapabilities: readonly ProviderFeatureCapability[];
  readonly providerFeatureStates: readonly ProviderFeatureStateEnvelope[];
  readonly composerCommands: readonly ComposerCommandDescriptor[];
  readonly skills: readonly ComposerSkillDescriptor[];
}

export interface ThreadApplicationPresentationReader {
  read(
    scope: RequestScope,
    applicationThreadId: string,
    effectiveSettings?: BackendEffectiveSettings,
    options?: { readonly catalogPurpose?: "skill_picker" },
  ): Promise<ThreadApplicationPresentation>;
  /** Recompose durable presentation using only an already-loaded catalog. */
  readCached(
    scope: RequestScope,
    applicationThreadId: string,
    effectiveSettings?: BackendEffectiveSettings,
  ): Promise<CachedThreadApplicationPresentation>;
}

export interface CachedThreadApplicationPresentation extends ThreadApplicationPresentation {
  /** Scoped local target policy allows attempting input without attaching a provider. */
  readonly inputTargetAvailable: boolean;
}

export interface ThreadApplicationRecoveryReader {
  read(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<NormalizedThreadRecovery | undefined>;
  /** An exact unresolved Steer must not prevent its provider's pending permission answer. */
  canRespondDuringRecovery(scope: RequestScope, applicationThreadId: string): Promise<boolean>;
  /**
   * A legacy draft-source Steer awaiting materialization. It keeps its
   * exclusive barrier on every delivery mode. Queue-owned Steers awaiting
   * materialization are ordered by the durable queue instead and leave the
   * composer available.
   */
  hasExclusivePendingSteer(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<boolean>;
}

export interface ThreadApplicationInteractionReader {
  listPending(
    scope: RequestScope,
    applicationThreadId: string,
  ): BackendInteraction[];
}

export interface ThreadApplicationMutationGateway {
  admitInput(scope: RequestScope, applicationThreadId: string, input: DirectInputRequest): Promise<DirectInputReceipt>;
  readInputReceipt(scope: RequestScope, mutationId: string): DirectInputReceiptLookup;
  readAbandonedInputOperations(scope: RequestScope, applicationThreadId: string, operationIds: readonly string[]): AbandonedInputOperationsResult;
  inputContext(scope: RequestScope, applicationThreadId: string): Promise<ThreadInputContext>;
  mutate(
    scope: RequestScope,
    applicationThreadId: string,
    operation: ThreadApplicationOperation,
  ): Promise<ThreadApplicationMutationResult>;
}

export interface ThreadApplicationHistoryBoundary {
  operational(state: ConversationActorSnapshotState | undefined): boolean;
  window(
    scope: RequestScope,
    applicationThreadId: string,
    state: ConversationActorSnapshotState | undefined,
    snapshot: NormalizedThreadSnapshot,
  ): ConversationHistoryWindow;
}

const emptyBackendCapabilities: BackendCapabilityDocument = {
  revision: "unbound",
  actions: [],
  deliveryModes: [],
  steerTarget: null,
  composerAttachments: { fileStaging: false, nativeImage: false },
  nonblockingQuestions: false,
  providerOutputArtifacts: { nativeImage: false },
  supportsHistory: false,
  branching: {
    availability: "unavailable",
    reason: { text: "This thread has no backend conversation to fork." },
  },
  interactionKinds: [],
  usageAccounting: "unsupported",
  turnThroughput: "unsupported",
  liveSpeechStarts: { final: false, provisional: false },
      usageSections: [],
  effectiveSettings: {},
};

export class ThreadApplicationService {
  readonly #inventory: ThreadApplicationInventoryReader;
  readonly #conversations: ThreadApplicationConversationReader;
  readonly #queue: ThreadApplicationQueueReader;
  readonly #presentation: ThreadApplicationPresentationReader;
  readonly #recovery: ThreadApplicationRecoveryReader;
  readonly #interactions: ThreadApplicationInteractionReader;
  readonly #actionPersistence: ReadonlyMap<
    string,
    ThreadActionPersistenceProvider
  >;
  readonly #attachmentDelivery: Pick<
    ComposerAttachmentDeliveryService,
    "supports"
  >;
  #mutations?: ThreadApplicationMutationGateway;
  #history?: ThreadApplicationHistoryBoundary;
  #readTurnSummaries?: ThreadTurnSummaryReader;

  readonly #usage: Pick<UsageService, "registerVisibleTurns">;
  readonly #hasWorkPreventingSettle: (scope: RequestScope, threadId: string) => boolean;
  readonly #isAutomaticModelRetryPending?: (scope: RequestScope, applicationThreadId: string) => boolean;
  constructor(input: {
    readonly usage: Pick<UsageService, "registerVisibleTurns">;
    readonly inventory: ThreadApplicationInventoryReader;
    readonly conversations: ThreadApplicationConversationReader;
    readonly queue: ThreadApplicationQueueReader;
    readonly presentation: ThreadApplicationPresentationReader;
    readonly recovery: ThreadApplicationRecoveryReader;
    readonly interactions: ThreadApplicationInteractionReader;
    readonly actionPersistence: ReadonlyMap<
      string,
      ThreadActionPersistenceProvider
    >;
    readonly attachmentDelivery: Pick<
      ComposerAttachmentDeliveryService,
      "supports"
    >;
    readonly mutations?: ThreadApplicationMutationGateway;
    readonly hasWorkPreventingSettle: (scope: RequestScope, threadId: string) => boolean;
    readonly isAutomaticModelRetryPending?: (scope: RequestScope, applicationThreadId: string) => boolean;
  }) {
    this.#usage = input.usage;
    this.#inventory = input.inventory;
    this.#conversations = input.conversations;
    this.#queue = input.queue;
    this.#presentation = input.presentation;
    this.#recovery = input.recovery;
    this.#interactions = input.interactions;
    this.#actionPersistence = input.actionPersistence;
    this.#attachmentDelivery = input.attachmentDelivery;
    this.#mutations = input.mutations;
    this.#hasWorkPreventingSettle = input.hasWorkPreventingSettle;
    this.#isAutomaticModelRetryPending = input.isAutomaticModelRetryPending;
  }

  bindMutations(mutations: ThreadApplicationMutationGateway): void {
    if (this.#mutations) {
      throw new Error("thread_application_mutations_already_bound");
    }
    this.#mutations = mutations;
  }

  bindHistory(history: ThreadApplicationHistoryBoundary): void {
    if (this.#history) {
      throw new Error("thread_application_history_already_bound");
    }
    this.#history = history;
  }

  bindTurnSummaryReader(reader: ThreadTurnSummaryReader): void {
    if (this.#readTurnSummaries) throw new Error("thread_application_summary_reader_already_bound");
    this.#readTurnSummaries = reader;
  }

  async skills(
    scope: RequestScope,
    applicationThreadId: string,
    options: ListComposerSkillsQuery,
  ): Promise<ComposerSkillCatalog> {
    const inventory = await this.#authorize(scope, applicationThreadId);
    const presentation = inventory.thread.inventoryState === "archived"
      ? await this.#presentation.readCached(scope, applicationThreadId)
      : await this.#presentation.read(scope, applicationThreadId, undefined,
          options.refresh ? { catalogPurpose: "skill_picker" } : undefined);
    return { skills: [...presentation.skills] };
  }

  async snapshot(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<NormalizedThreadSnapshot> {
    const inventory = await this.#authorize(scope, applicationThreadId);
    const capture = await this.#capture(scope, applicationThreadId, inventory);
    return this.#composeSnapshot(scope, applicationThreadId, inventory, capture, "fresh", this.#readTurnSummaries);
  }

  /**
   * The snapshot's `capabilities.automation`, composed from the same capture
   * and targeted state without materializing the transcript.
   */
  async automationCapability(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<AutomationCapability> {
    const inventory = await this.#authorize(scope, applicationThreadId);
    const { capabilities } = await this.#composeTargetedState(
      scope,
      applicationThreadId,
      inventory,
      await this.#capture(scope, applicationThreadId, inventory),
    );
    return capabilities.automation;
  }

  #capture(
    scope: RequestScope,
    applicationThreadId: string,
    inventory: AuthorizedThreadApplicationState,
  ): Promise<ThreadConversationCapture> | ThreadConversationCapture {
    return inventory.thread.backingState === "bound" &&
      (inventory.thread.available ||
        inventory.thread.inventoryState === "archived")
      ? this.#conversations.capture(scope, applicationThreadId)
      : { status: "disconnected" };
  }

  /** Publishes durable state after a failed attachment without retrying the provider. */
  async disconnectedSnapshot(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<NormalizedThreadSnapshot> {
    const inventory = await this.#authorize(scope, applicationThreadId);
    return this.#composeSnapshot(
      scope,
      applicationThreadId,
      inventory,
      { status: "disconnected" },
      "cached",
    );
  }

  #settleAvailability(scope: RequestScope, threadId: string, state: AuthorizedThreadApplicationState["thread"]["inventoryState"]): boolean | undefined {
    if (state !== "active" && state !== "parked") return undefined;
    // A passive transcript may end mid-turn. The scoped execution owner and
    // durable obligations supply the same admission decision for every view.
    return !this.#hasWorkPreventingSettle(scope, threadId);
  }

  /**
   * Reads the application-owned fields that a dormant bound thread's open
   * stream keeps current without attaching or consulting the provider runtime.
   */
  async retainedOverlay(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<{
    readonly agentTools: NormalizedThreadAgentToolPolicy;
    readonly workspace: NormalizedThreadSnapshot["workspace"];
    readonly replyViewPreference?: NormalizedThreadSnapshot["thread"]["replyViewPreference"];
    readonly settleAvailable?: boolean;
  }> {
    const { agentTools, workspace, thread } = await this.#authorize(scope, applicationThreadId);
    return {
      agentTools,
      workspace,
      settleAvailable: this.#settleAvailability(scope, applicationThreadId, thread.inventoryState),
      ...(thread.replyViewPreference ? { replyViewPreference: thread.replyViewPreference } : {}),
    };
  }

  /**
   * Captures only the application-owned projection around the current actor
   * state. Overlay publication must not rebuild or validate transcript
   * history merely because durable application state changed.
   */
  async applicationState(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<
    Extract<
      NormalizedThreadEvent,
      { readonly type: "application_state_changed" }
    >["state"]
  > {
    const inventory = await this.#authorize(scope, applicationThreadId);
    if (inventory.thread.backingState === "bound") {
      throw new Error("thread_application_bound_state_requires_actor_capture");
    }
    return this.#composeApplicationState(
      scope,
      applicationThreadId,
      inventory,
      { status: "disconnected" },
    );
  }

  async applicationStateFromActorCapture(
    scope: RequestScope,
    applicationThreadId: string,
    actor: ConversationActorSnapshotState,
  ): Promise<
    Extract<
      NormalizedThreadEvent,
      { readonly type: "application_state_changed" }
    >["state"]
  > {
    const inventory = await this.#authorize(scope, applicationThreadId);
    if (inventory.thread.backingState !== "bound") {
      throw new Error("thread_application_capture_requires_bound_thread");
    }
    return this.#composeApplicationState(
      scope,
      applicationThreadId,
      inventory,
      {
        status: "connected",
        state: actor,
      },
    );
  }

  /**
   * Refresh the provider-backed catalog outside the hub's application
   * publication queue. Do not retain this pass's durable inventory or
   * presentation: the later snapshot must capture them again after admission.
   */
  async prepareSnapshotFromActorCapture(
    scope: RequestScope,
    applicationThreadId: string,
    actor: ConversationActorSnapshotState,
  ): Promise<void> {
    const inventory = await this.#authorize(scope, applicationThreadId);
    if (inventory.thread.backingState !== "bound") {
      throw new Error("thread_application_capture_requires_bound_thread");
    }
    // Archived readers never refresh provider catalogs: some catalog readers
    // create SDK agents. Queued composition uses the existing cache instead.
    if (inventory.thread.inventoryState === "archived") return;
    await this.#presentation.read(
      scope,
      applicationThreadId,
      actor.backendCapabilities.effectiveSettings,
    );
  }

  /**
   * Composes the application-owned snapshot fields around the exact actor
   * capture carried by a projection replacement, using the catalog refreshed
   * by prepareSnapshotFromActorCapture. This queued phase never refreshes a
   * provider catalog or stamps a later actor capture with an older generation.
   */
  async snapshotFromActorCapture(
    scope: RequestScope,
    applicationThreadId: string,
    actor: ConversationActorSnapshotState,
  ): Promise<NormalizedThreadSnapshot> {
    const inventory = await this.#authorize(scope, applicationThreadId);
    if (inventory.thread.backingState !== "bound") {
      throw new Error("thread_application_capture_requires_bound_thread");
    }
    return this.#composeSnapshot(
      scope,
      applicationThreadId,
      inventory,
      { status: "connected", state: actor },
      "cached",
    );
  }

  /**
   * Capability document and provider feature state envelopes from ONE
   * targeted-state pass around the exact actor capture. The bridge's
   * capabilities_changed path — the frequent backend-driven feature
   * transition signal (for example a Codex Goal status change) — uses this
   * so each event costs one authorization and one composition, not two.
   */
  async capabilitiesAndProviderFeaturesFromActorCapture(
    scope: RequestScope,
    applicationThreadId: string,
    actor: ConversationActorSnapshotState,
  ): Promise<{
    readonly threadRevision: number;
    readonly capabilities: NormalizedThreadSnapshot["capabilities"];
    readonly providerFeatures: NormalizedThreadSnapshot["providerFeatures"];
    readonly interactions: NormalizedThreadSnapshot["interactions"];
    readonly settings: NormalizedThreadSnapshot["settings"];
  }> {
    const inventory = await this.#authorize(scope, applicationThreadId);
    if (inventory.thread.backingState !== "bound") {
      throw new Error("thread_application_capture_requires_bound_thread");
    }
    const composed = await this.#composeTargetedState(
      scope,
      applicationThreadId,
      inventory,
      { status: "connected", state: actor },
    );
    return {
      threadRevision: inventory.thread.threadRevision,
      capabilities: composed.capabilities,
      providerFeatures: [...composed.presentation.providerFeatureStates],
      interactions: composed.interactions,
      settings: composed.presentation.settings,
    };
  }

  async forkSourceFromActorCapture(
    scope: RequestScope,
    applicationThreadId: string,
    actor: ConversationActorSnapshotState,
  ): Promise<NormalizedThreadSnapshot["forkSource"]> {
    const inventory = await this.#authorize(scope, applicationThreadId);
    if (inventory.thread.backingState !== "bound") {
      throw new Error("thread_application_capture_requires_bound_thread");
    }
    return (
      await this.#composeTargetedState(scope, applicationThreadId, inventory, {
        status: "connected",
        state: actor,
      })
    ).forkSource;
  }

  async #composeTargetedState(
    scope: RequestScope,
    applicationThreadId: string,
    inventory: AuthorizedThreadApplicationState,
    capture: ThreadConversationCapture,
    presentationSource: "fresh" | "cached" = "fresh",
  ) {
    const [queue, presentation, recovery, exclusivePendingSteer, interactionResponseRecovery] = await Promise.all([
      this.#queue.list(scope, applicationThreadId),
      this.#presentation[
        presentationSource === "fresh" && inventory.thread.inventoryState !== "archived"
          ? "read" : "readCached"
      ](
        scope,
        applicationThreadId,
        capture.status === "connected"
          ? capture.state.backendCapabilities.effectiveSettings
          : undefined,
      ),
      this.#recovery.read(scope, applicationThreadId),
      this.#recovery.hasExclusivePendingSteer(scope, applicationThreadId),
      this.#recovery.canRespondDuringRecovery(scope, applicationThreadId),
    ]);
    const interactions = this.#interactions.listPending(
      scope,
      applicationThreadId,
    );
    assertCompositionScope(inventory, interactions);
    const actor = capture.status === "connected" ? capture.state : undefined;
    const actualRunState = deriveRunState(
      inventory.thread.backingState,
      actor?.timeline.runState,
      interactions,
      capture.status === "disconnected",
    );
    const retryPending = actualRunState === "failed" &&
      this.#isAutomaticModelRetryPending?.(scope, applicationThreadId) === true;
    const runState = retryPending ? "starting" : actualRunState;
    const backendCapabilities =
      actor?.backendCapabilities ?? emptyBackendCapabilities;
    const actionPersistence = this.#actionPersistence.get(
      inventory.backendInstanceId,
    );
    if (!actionPersistence) {
      throw new Error("thread_application_action_persistence_missing");
    }
    const localRename = actionPersistence.persistLocalRename !== undefined;
    const historyOperational = this.#history?.operational(actor) === true;
    const whenDone = actor !== undefined && inventory.thread.inventoryState === "active" &&
      this.#conversations.currentInventoryTurn(scope, applicationThreadId) !== undefined;
    const capabilities = composeCapabilities({
      inventory,
      queue,
      runState,
      actualRunState,
      archiveBackgroundWork: actor?.timeline.backgroundActivity?.state === "known" &&
        hasOutstandingBackgroundActivity(actor.timeline.backgroundActivity),
      whenDone,
      settleAvailable: whenDone || (!inventory.thread.pendingAction
        ? this.#settleAvailability(scope, applicationThreadId, inventory.thread.inventoryState) : false),
      retryPending,
      ...(actor?.timeline.activeTurnId
        ? { activeTurnId: actor.timeline.activeTurnId }
        : {}),
      backendCapabilities,
      presentation,
      recovery,
      exclusivePendingSteer,
      interactionResponseRecovery,
      interactions,
      localRename,
      providerFeatureConcurrency: (feature, actionId) =>
        actionPersistence.providerFeatureConcurrency(feature, actionId),
      historyOperational,
      attachmentStagingAvailable: this.#attachmentDelivery.supports(
        scope,
        inventory.environment.id,
      ),
    });
    let forkSourceUnavailableReason: string | undefined;
    if (inventory.thread.backingState !== "bound") {
      forkSourceUnavailableReason =
        "The source thread is not bound to a backend conversation.";
    } else if (inventory.thread.inventoryState === "archived") {
      forkSourceUnavailableReason = "Archived threads cannot be forked.";
    } else if (!inventory.workspace.available) {
      forkSourceUnavailableReason = "The project is unavailable for new work.";
    } else if (queue.some(item => !isNonBlockingFailure(item))) {
      forkSourceUnavailableReason =
        "Resolve or cancel queued source work before forking.";
    } else if (recovery !== undefined) {
      forkSourceUnavailableReason =
        "Resolve the thread's uncertain operation before forking.";
    } else if (exclusivePendingSteer) {
      forkSourceUnavailableReason =
        "Wait for the pending steering input to appear before forking.";
    }
    const projectedForkSource = projectedThreadForkSourceCapability({
      branching: backendCapabilities.branching,
      sourceRunState: actualRunState,
    });
    const forkSource = forkSourceUnavailableReason
      ? {
          selectedCompletedTurn: {
            available: false as const,
            unavailableReason: { text: forkSourceUnavailableReason },
          },
          latestProviderSnapshot: {
            available: false as const,
            unavailableReason: { text: forkSourceUnavailableReason },
          },
        }
      : projectedForkSource;
    return {
      queue,
      presentation,
      recovery,
      interactions,
      actor,
      runState,
      backendCapabilities,
      historyOperational,
      capabilities,
      forkSource,
    };
  }

  async #composeSnapshot(
    scope: RequestScope,
    applicationThreadId: string,
    inventory: AuthorizedThreadApplicationState,
    capture: ThreadConversationCapture,
    presentationSource: "fresh" | "cached" = "fresh",
    readTurnSummaries?: ThreadTurnSummaryReader,
  ): Promise<NormalizedThreadSnapshot> {
    const {
      queue,
      presentation,
      recovery,
      interactions,
      actor,
      runState,
      historyOperational,
      capabilities,
      forkSource,
    } = await this.#composeTargetedState(
      scope,
      applicationThreadId,
      inventory,
      capture,
      presentationSource,
    );
    const timeline = actor?.timeline;
    const snapshotWithoutHistory: NormalizedThreadSnapshot = {
      thread: {
        ...inventory.thread,
        runState,
        queuedInputCount: queuedMessageCount(queue),
      },
      executionWorkspace: inventory.executionWorkspace,
      ...(inventory.createdWithAgent
        ? { createdWithAgent: inventory.createdWithAgent }
        : {}),
      ...(inventory.backendSessionId
        ? { backendSessionId: inventory.backendSessionId }
        : {}),
      workspace: inventory.workspace,
      environment: inventory.environment,
      draft: inventory.draft,
      stashes: inventory.stashes,
      composerCommands: [...presentation.composerCommands],
      agentTools: inventory.agentTools,
      orderedTurnIds: [...(timeline?.orderedTurnIds ?? [])],
      summariesByTurnId: {},
      turnsById: timeline?.turnsById ?? {},
      forkSource,
      forksByTurnId: Object.fromEntries(
        Object.values(timeline?.turnsById ?? {}).map((turn) => {
          const turnEligible =
            turn.status === "completed" && turn.endedBy === "agent_settled";
          const available =
            turnEligible && forkSource.selectedCompletedTurn.available;
          const unavailableReason = turnEligible
            ? forkSource.selectedCompletedTurn.unavailableReason?.text
            : "Only a successfully completed turn can be forked.";
          return [
            turn.id,
            {
              sourceTurnId: turn.id,
              expectedTurnRevision: conversationTurnSourceRevision(turn, timeline?.itemsById ?? {}),
              available,
              ...(unavailableReason
                ? { unavailableReason: { text: unavailableReason } }
                : {}),
            },
          ];
        }),
      ),
      itemsById: timeline?.itemsById ?? {},
      history: { hasOlder: false },
      runState,
      ...(timeline?.backgroundActivity ? { backgroundActivity: timeline.backgroundActivity } : {}),
      ...(timeline?.activeTurnId
        ? { activeTurnId: timeline.activeTurnId }
        : {}),
      queue: [...queue],
      capabilities,
      settings: presentation.settings,
      providerFeatures: [...presentation.providerFeatureStates],
      usage: actor?.usage ?? {},
      interactions,
      ...(recovery ? { recovery } : {}),
      attention: inventory.attention,
    };
    const candidate: NormalizedThreadSnapshot = {
      ...snapshotWithoutHistory,
      history: historyOperational ? this.#history!.window(
        scope,
        applicationThreadId,
        actor,
        snapshotWithoutHistory,
      ) : snapshotWithoutHistory.history,
    };
    const fitted = fitApplicationItemsToSnapshot(candidate,
      serializedUtf8Bytes(candidate) + turnSummaryReserveBytes(candidate.orderedTurnIds));
    if (fitted.serializedBytes > MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES) {
      throw threadPayloadTooLarge();
    }
    if (capture.status === "connected" && readTurnSummaries && fitted.snapshot.orderedTurnIds.length) {
      capture.assertCurrentSummarySource?.();
      fitted.snapshot.summariesByTurnId = readTurnSummaries(
        scope, applicationThreadId, capture.state.timeline, fitted.snapshot.orderedTurnIds,
      );
    }
    const snapshot = normalizedThreadSnapshotSchema.parse(fitted.snapshot);
    this.#usage.registerVisibleTurns(scope, applicationThreadId, Object.values(snapshot.turnsById));
    return snapshot;
  }

  async #composeApplicationState(
    scope: RequestScope,
    applicationThreadId: string,
    inventory: AuthorizedThreadApplicationState,
    capture: ThreadConversationCapture,
  ): Promise<
    Extract<
      NormalizedThreadEvent,
      { readonly type: "application_state_changed" }
    >["state"]
  > {
    const {
      queue,
      presentation,
      recovery,
      interactions,
      runState,
      capabilities,
      forkSource,
    } = await this.#composeTargetedState(
      scope,
      applicationThreadId,
      inventory,
      capture,
      "cached",
    );
    return {
      thread: {
        ...inventory.thread,
        runState,
        queuedInputCount: queuedMessageCount(queue),
      },
      executionWorkspace: inventory.executionWorkspace,
      ...(inventory.createdWithAgent
        ? { createdWithAgent: inventory.createdWithAgent }
        : {}),
      workspace: inventory.workspace,
      environment: inventory.environment,
      draft: inventory.draft,
      stashes: inventory.stashes,
      composerCommands: [...presentation.composerCommands],
      agentTools: inventory.agentTools,
      forkSource,
      queue: [...queue],
      capabilities,
      settings: presentation.settings,
      providerFeatures: [...presentation.providerFeatureStates],
      interactions,
      ...(recovery ? { recovery } : {}),
      attention: inventory.attention,
    };
  }

  async mutate(
    scope: RequestScope,
    applicationThreadId: string,
    operation: ThreadApplicationOperation,
  ): Promise<ThreadApplicationMutationResult> {
    await this.#authorize(scope, applicationThreadId);
    if (!this.#mutations) {
      throw new Error("thread_application_mutations_unavailable");
    }
    return this.#mutations.mutate(scope, applicationThreadId, operation);
  }

  admitInput(scope: RequestScope, applicationThreadId: string, input: DirectInputRequest): Promise<DirectInputReceipt> {
    if (!this.#mutations) throw new Error("thread_application_mutations_unavailable");
    return this.#mutations.admitInput(scope, applicationThreadId, input);
  }

  readInputReceipt(scope: RequestScope, mutationId: string): DirectInputReceiptLookup {
    if (!this.#mutations) throw new Error("thread_application_mutations_unavailable");
    return this.#mutations.readInputReceipt(scope, mutationId);
  }

  async readAbandonedInputOperations(scope: RequestScope, applicationThreadId: string, operationIds: readonly string[]): Promise<AbandonedInputOperationsResult> {
    await this.#authorize(scope, applicationThreadId);
    if (!this.#mutations) throw new Error("thread_application_mutations_unavailable");
    return this.#mutations.readAbandonedInputOperations(scope, applicationThreadId, operationIds);
  }

  readQueuedInput(
    scope: RequestScope,
    applicationThreadId: string,
    queuedInputId: string,
  ): Promise<QueuedInputPresentation> {
    return this.#queue.read(scope, applicationThreadId, queuedInputId);
  }

  inputContext(scope: RequestScope, applicationThreadId: string): Promise<ThreadInputContext> {
    if (!this.#mutations) throw new Error("thread_application_mutations_unavailable");
    return this.#mutations.inputContext(scope, applicationThreadId);
  }

  async #authorize(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<AuthorizedThreadApplicationState> {
    const state = await this.#inventory.getAuthorized(
      scope,
      applicationThreadId,
    );
    if (
      state.tenantId !== scope.tenantId ||
      state.ownerPrincipalId !== scope.principalId ||
      !state.backendInstanceId ||
      state.thread.id !== applicationThreadId
    ) {
      throw new Error("thread_application_scope_mismatch");
    }
    return state;
  }
}

function assertActorTargetScope(
  scope: RequestScope,
  applicationThreadId: string,
  target: AcquireConversationActorInput,
): void {
  if (
    target.scope.tenantId !== scope.tenantId ||
    target.scope.principalId !== scope.principalId ||
    target.binding.tenantId !== scope.tenantId ||
    target.binding.ownerPrincipalId !== scope.principalId ||
    target.binding.applicationThreadId !== applicationThreadId
  ) {
    throw new Error("thread_application_actor_target_scope_mismatch");
  }
}

function assertCompositionScope(
  inventory: AuthorizedThreadApplicationState,
  interactions: readonly BackendInteraction[],
): void {
  if (
    inventory.thread.workspaceId !== inventory.workspace.id ||
    inventory.workspace.environmentId !== inventory.environment.id ||
    interactions.some(({ threadId }) => threadId !== inventory.thread.id)
  ) {
    throw new Error("thread_application_composition_scope_mismatch");
  }
}

function deriveRunState(
  backingState: InventoryThread["backingState"],
  actorState: ThreadRunState | undefined,
  interactions: readonly BackendInteraction[],
  disconnected: boolean,
): ThreadRunState {
  if (backingState === "creating") return "starting";
  if (backingState === "creation_unknown") return "failed";
  if (backingState === "unbound") return "idle";
  if (disconnected || !actorState) return "disconnected";
  return interactionRunState(actorState, interactions);
}

function composeCapabilities(input: {
  readonly inventory: AuthorizedThreadApplicationState;
  readonly queue: readonly QueuedInputSummary[];
  readonly runState: ThreadRunState;
  /** Presentation may show a retry delay while the provider is already settled. */
  readonly actualRunState: ThreadRunState;
  readonly archiveBackgroundWork: boolean;
  readonly whenDone: boolean;
  readonly settleAvailable?: boolean;
  readonly retryPending?: boolean;
  readonly activeTurnId?: string;
  readonly backendCapabilities: BackendCapabilityDocument;
  readonly presentation: ThreadApplicationPresentation;
  readonly recovery?: NormalizedThreadRecovery;
  readonly exclusivePendingSteer: boolean;
  readonly interactionResponseRecovery: boolean;
  readonly interactions: readonly BackendInteraction[];
  readonly localRename?: boolean;
  readonly providerFeatureConcurrency: ThreadActionPersistenceProvider["providerFeatureConcurrency"];
  readonly historyOperational: boolean;
  readonly attachmentStagingAvailable: boolean;
}): ThreadCapabilityDocument {
  const archived = input.inventory.thread.inventoryState === "archived";
  const snoozed = input.inventory.thread.inventoryState === "snoozed";
  const available = input.inventory.thread.available && input.inventory.workspace.available;
  const bound = input.inventory.thread.backingState === "bound";
  const unbound = input.inventory.thread.backingState === "unbound";
  const interactive = input.presentation.interactionMode === "interactive";
  const idle = input.actualRunState === "idle";
  const settled = idle || input.actualRunState === "failed";
  const inFlight = new Set<ThreadRunState>([
    "starting",
    "running",
    "waiting_for_approval",
    "waiting_for_input",
    "stopping",
  ]).has(input.actualRunState);
  const mutationBlocked =
    inFlight ||
    input.actualRunState === "disconnected" ||
    input.actualRunState === "reconciling";
  const parkAction = threadParkAction(input.whenDone);
  const canSnooze =
    available &&
    input.inventory.thread.inventoryState === "active" &&
    (!mutationBlocked || input.actualRunState === "running");
  const backendTransitioning =
    input.actualRunState === "disconnected" || input.actualRunState === "reconciling";
  const backendCanSubmit =
    interactive &&
    (unbound || input.backendCapabilities.deliveryModes.includes("submit"));
  // Queue events may arrive without a new capability document. Reconciliation
  // is a safe check on any bound writable conversation; the UI presents it only
  // while its authoritative queue contains uncertainty.
  const canReconcileQueue = bound && backendCanSubmit;
  const backendCanSteer =
    interactive && input.backendCapabilities.deliveryModes.includes("steer");
  const localRenameAvailable = bound && input.localRename === true;
  const backendCanRename =
    unbound ||
    input.backendCapabilities.actions.includes("rename") ||
    localRenameAvailable;
  const turnControllable = new Set<ThreadRunState>([
    "running",
    "waiting_for_approval",
    "waiting_for_input",
  ]).has(input.actualRunState);
  const initialSettingsReady = initialThreadSettingsReady(input.presentation);
  const steerAvailable =
    initialSettingsReady &&
    interactive &&
    available &&
    !archived &&
    bound &&
    input.actualRunState === "running" &&
    (input.backendCapabilities.steerTarget === "conversation" || input.activeTurnId !== undefined) &&
    input.recovery === undefined &&
    !input.exclusivePendingSteer &&
    input.backendCapabilities.deliveryModes.includes("steer");
  const inputDelivery = threadInputDeliveryAvailability({
    backingState: input.inventory.thread.backingState,
    inventoryState: input.inventory.thread.inventoryState,
    available, interactive, settingsReady: initialSettingsReady,
    exclusivePendingSteer: input.exclusivePendingSteer,
    runState: input.actualRunState,
    submitSupported: input.backendCapabilities.deliveryModes.includes("submit"),
    queuedInputCount: queuedMessageCount(input.queue),
  });
  const settingsMutationQueueBlocked = input.queue.some(
    ({ state }) => state !== "failed",
  );
  const unsettledQueueDispatch = input.queue.some(
    ({ state }) => state === "dispatching" || state === "uncertain",
  );
  const reason = (available: boolean, message: string) =>
    available ? {} : { unavailableReason: { text: message } };
  // A child the provider already returned finishes through recovery, and the
  // fork service refuses to discard it; an unfinished fork without one can be
  // discarded without crossing the provider boundary again.
  const discardableFork =
    input.recovery?.kind === "conversation_creation" &&
    input.recovery.creationType === "fork" &&
    !input.recovery.conversationIdentified &&
    input.recovery.phase !== "conversation_identified" &&
    input.recovery.phase !== "accepted_unpersisted";
  const operation = (
    id:
      | "interrupt"
      | "retry_submission"
      | "recover_uncertain"
      | "discard_fork"
      | "archive"
      | "park"
      | "unsettle"
      | "acknowledge_attention",
    label: string,
    available: boolean,
    unavailable: string,
    destructive = false,
  ) => ({
    id,
    label: { text: label },
    destructive,
    available,
    ...reason(available, unavailable),
    parameters: { kind: "none" as const },
  });
  const operations: ThreadCapabilityDocument["operations"] = [
    {
      id: "rename",
      label: { text: "Rename" },
      destructive: false,
      available: available && !archived && !backendTransitioning && backendCanRename,
      ...reason(
        available && !archived && !backendTransitioning && backendCanRename,
        "Renaming is unavailable for this backend or while its state is being restored.",
      ),
      parameters: {
        kind: "text",
        field: "title",
        required: true,
        maximumLength: 240,
      },
    },
    {
      id: "compact",
      label: { text: "Compact" },
      destructive: false,
      available:
        available &&
        bound &&
        settled &&
        input.backendCapabilities.actions.includes("compact") &&
        !archived,
      ...reason(
        bound &&
          available &&
          settled &&
          input.backendCapabilities.actions.includes("compact") &&
          !archived,
        "Compaction requires an idle, active backend conversation.",
      ),
      parameters: {
        kind: "text",
        field: "instructions",
        required: false,
        maximumLength: 65_536,
      },
    },
    {
      id: "move_draft",
      label: { text: "Move draft" },
      destructive: false,
      available: available && unbound && !archived,
      ...reason(
        available && unbound && !archived,
        "Only an available, unbound draft can change workspaces.",
      ),
      parameters: { kind: "workspace" },
    },
    operation(
      "interrupt",
      "Stop",
      available && bound && (turnControllable || input.retryPending === true),
      "There is no active turn to stop.",
      true,
    ),
    operation(
      "retry_submission",
      "Retry submission",
      available && input.recovery?.submissionMayHaveBeenAccepted === true,
      "There is no unresolved submission to retry.",
    ),
    operation(
      "recover_uncertain",
      input.recovery?.kind === "conversation_creation"
        ? input.recovery.creationType === "fork"
          ? input.recovery.recoverable
            ? "Recover fork"
            : "Recovery unavailable"
          : input.recovery.submissionMayHaveBeenAccepted
            ? "Reconcile submission"
            : input.recovery.recoverable
              ? "Resume submission"
              : "Recovery unavailable"
        : "Reconcile operation",
      available && (input.recovery?.recoverable === true || (!input.recovery && canReconcileQueue)),
      input.recovery && !input.recovery.recoverable
        ? "The provider-assigned create outcome cannot be replayed or reconciled automatically."
        : "There is no recoverable operation.",
    ),
    operation(
      "discard_fork",
      "Discard this fork",
      available && discardableFork,
      "Only an unfinished fork whose provider child was not returned can be discarded.",
      true,
    ),
    operation(
      "archive",
      "Archive",
      !archived && !inFlight && !input.archiveBackgroundWork && !input.interactions.length &&
        !input.recovery && !input.queue.length,
      "An archived thread or a thread with pending work cannot be archived.",
      true,
    ),
    operation(
      "park",
      parkAction.label,
      !archived && (!input.inventory.thread.pendingAction || input.whenDone) &&
        !(input.inventory.thread.inventoryState === "snoozed" && input.activeTurnId) &&
        (!mutationBlocked || input.actualRunState === "running" || input.whenDone),
      input.inventory.thread.inventoryState === "snoozed" ? "Wake this thread before scheduling Park."
        : input.inventory.thread.pendingAction ? "Wait for the pending action or cancel it."
        : "Park requires an unarchived thread that is idle, running, or has a current turn.",
    ),
    ...(input.inventory.thread.inventoryState === "settled"
      ? [operation("unsettle", "Unsettle", true, "")]
      : input.settleAvailable !== undefined
        ? [settleOperation(input.settleAvailable, input.whenDone)]
        : []),
    {
      id: "snooze",
      label: { text: "Snooze" },
      destructive: false,
      available: canSnooze,
      ...reason(
        canSnooze,
        "Snooze requires an available Active thread without a pending interaction or runtime transition.",
      ),
      parameters: {
        kind: "date_time",
        field: "snoozedUntil",
      },
    },
    operation(
      "acknowledge_attention",
      "Acknowledge",
      Object.keys(input.inventory.attention).length > 0,
      "This thread has no pending attention.",
    ),
  ];
  const hasAutomations = (input.inventory.thread.automations?.totalCount ?? 0) > 0;
  operations.push({
    id: "attach_automation",
    label: { text: "Add automation" },
    destructive: false,
    available: available && !archived && !mutationBlocked && backendCanSubmit,
    ...reason(
      available && !archived && !mutationBlocked && backendCanSubmit,
      "Automation requires an inactive, unarchived thread.",
    ),
    parameters: { kind: "automation_editor" },
  });
  const allDeliveryModes: ThreadCapabilityDocument["deliveryModes"] = [
    {
      id: "submit",
      steerTarget: null,
      label: { text: "Send" },
      available: inputDelivery.submit,
      ...reason(
        inputDelivery.submit,
        input.exclusivePendingSteer
          ? "Wait for the previous steering input to appear before sending again."
          : !initialSettingsReady
            ? "Choose the required thread settings before sending."
            : "A new turn cannot start in the current thread state.",
      ),
    },
    {
      id: "steer",
      steerTarget: input.backendCapabilities.steerTarget,
      label: { text: "Steer" },
      available: steerAvailable,
      ...reason(
        steerAvailable,
        input.exclusivePendingSteer
          ? "Wait for the previous steering input to appear before steering again."
          : "The active backend turn cannot be steered.",
      ),
    },
    {
      id: "queue",
      steerTarget: null,
      label: { text: "Queue" },
      available: inputDelivery.queue,
      ...reason(
        inputDelivery.queue,
        input.exclusivePendingSteer
          ? "Wait for the previous steering input to appear before queueing more input."
          : !initialSettingsReady
            ? "Choose the required thread settings before queueing input."
            : "Input cannot be queued in the current thread state.",
      ),
    },
  ];
  const deliveryModes = allDeliveryModes.filter((mode) => {
    if (mode.id === "submit")
      return interactive && (unbound || backendCanSubmit);
    if (mode.id === "steer") return backendCanSteer;
    return backendCanSubmit;
  });
  const supportedOperations = operations.filter((operation) => {
    if (operation.id === "rename") {
      return interactive && backendCanRename;
    }
    if (operation.id === "move_draft") return interactive && unbound;
    if (operation.id === "compact") {
      return input.backendCapabilities.actions.includes("compact");
    }
    if (operation.id === "interrupt") {
      return backendCanSubmit || backendCanSteer || (interactive && bound && turnControllable);
    }
    if (operation.id === "discard_fork") {
      return input.recovery?.kind === "conversation_creation" &&
        input.recovery.creationType === "fork";
    }
    if (
      operation.id === "retry_submission" ||
      operation.id === "recover_uncertain"
    ) {
      return input.recovery !== undefined ||
        (operation.id === "recover_uncertain" && canReconcileQueue);
    }
    if (operation.id === "attach_automation") return backendCanSubmit;
    return true;
  });
  const supportedSettings = new Set([
    ...input.backendCapabilities.actions.flatMap((action) => {
      if (action === "set_model") return ["model"];
      if (action === "set_thinking_level") return ["thinking_level"];
      if (action === "set_tool_access") return ["tool_access"];
      return [];
    }),
    ...(input.presentation.nextTurnSettingIds ?? []),
  ]);
  const nextTurnSettings = new Set(input.presentation.nextTurnSettingIds ?? []);
  const settingAvailable = (descriptor: SettingDescriptor): boolean =>
    descriptor.available &&
    available &&
    (input.inventory.thread.backingState === "unbound" ||
      (supportedSettings.has(descriptor.id) &&
        bound &&
        settled &&
        (!nextTurnSettings.has(descriptor.id) ||
          (!settingsMutationQueueBlocked && input.recovery === undefined))));
  const settings = input.presentation.settingDescriptors.map((descriptor) => ({
    ...descriptor,
    available: settingAvailable(descriptor),
    ...reason(
      settingAvailable(descriptor),
      descriptor.unavailableReason?.text ??
        "This setting is unavailable in the current thread state.",
    ),
  }));
  const providerFeatures = input.presentation.providerFeatureCapabilities.map(
    (feature) => {
      const applicationMutable =
        feature.availability === "available" &&
        available &&
        !archived &&
        input.recovery === undefined;
      const mutableOperations = feature.operations.filter((action) => {
        if (!applicationMutable) return false;
        const concurrency = input.providerFeatureConcurrency(
          feature.ref,
          action.actionId,
        );
        const queuedWorkBlocksAction = concurrency.kind === "quiet_thread" && concurrency.allowUndispatchedQueue
          ? unsettledQueueDispatch : settingsMutationQueueBlocked;
        return (
          (!backendTransitioning ||
            (input.actualRunState === "disconnected" &&
              concurrency.kind === "quiet_thread" && concurrency.allowDisconnected)) &&
          (!inFlight ||
            (concurrency.kind === "concurrent" && concurrency.activeTurn)) &&
          (!queuedWorkBlocksAction ||
            (concurrency.kind === "concurrent" && concurrency.queuedInput))
        );
      });
      const mutable =
        applicationMutable &&
        (feature.operations.length === 0 ? !backendTransitioning : mutableOperations.length > 0);
      return {
        ...feature,
        ...(mutable && mutableOperations.length !== feature.operations.length
          ? { operations: mutableOperations }
          : {}),
        availability: mutable
          ? ("available" as const)
          : feature.availability === "unavailable"
            ? ("unavailable" as const)
            : ("read_only" as const),
        ...(mutable
          ? {}
          : {
              unavailableReason: feature.unavailableReason ?? {
                text: "This feature cannot change while the thread has active, queued, or uncertain work.",
              },
            }),
      };
    },
  );
  // This identity includes run state, thread revision, and all authority inputs.
  // Same-generation presentation resets retain capability fences when this
  // identity is unchanged; a fresh authoritative composition advances it.
  const capabilityRevision = createHash("sha256")
    .update(
      JSON.stringify({
        presentation: input.presentation.revision,
        interactionMode: input.presentation.interactionMode,
        backend: input.backendCapabilities.revision,
        runState: input.runState,
        actualRunState: input.actualRunState,
        hasActiveTurn: input.activeTurnId !== undefined,
        whenDone: input.whenDone,
        retryPending: input.retryPending === true,
        inventoryRevision: input.inventory.thread.inventoryRevision,
        threadRevision: input.inventory.thread.threadRevision,
        available,
        inventoryState: input.inventory.thread.inventoryState,
        automations: input.inventory.thread.automations,
        draftRevision: input.inventory.draft.revision,
        stashIds: input.inventory.stashes.map(({ id }) => id),
        attention: input.inventory.attention,
        queue: input.queue.map(({ id, state }) => [id, state]),
        interactions: input.interactions.map(({ id, kind }) => [id, kind]),
        recovery: input.recovery,
        exclusivePendingSteer: input.exclusivePendingSteer,
        interactionResponseRecovery: input.interactionResponseRecovery,
        localRename: input.localRename === true,
        historyOperational: input.historyOperational,
        attachmentStagingAvailable: input.attachmentStagingAvailable,
      }),
    )
    .digest("base64url")
    .slice(0, 40);
  return {
    revision: input.settleAvailable !== undefined
      ? settlementCapabilityRevision(`cap_${capabilityRevision}`, input.settleAvailable)
      : `cap_${capabilityRevision}`,
    backend: input.presentation.backend,
    interactionMode: input.presentation.interactionMode,
    runState: input.runState,
    operations: supportedOperations,
    deliveryModes,
    settings,
    providerFeatures,
    composerActions: [
      {
        id: "stash_prompt",
        label: { text: "Stash prompt" },
        available: hasDeliverableComposerInput(input.inventory.draft),
        ...reason(
          hasDeliverableComposerInput(input.inventory.draft),
          "The composer is empty.",
        ),
      },
      {
        id: "restore_stash",
        label: { text: "Restore stash" },
        available: input.inventory.stashes.length > 0,
        ...reason(
          input.inventory.stashes.length > 0,
          "There are no stashed prompts.",
        ),
      },
    ],
    composerAttachments: {
      fileStaging:
        input.attachmentStagingAvailable &&
        (unbound || input.backendCapabilities.composerAttachments.fileStaging)
          ? { availability: "available" }
          : {
              availability: "unavailable",
              reason: {
                text: "File attachments are unavailable for this backend or execution environment.",
              },
            },
      nativeImage:
        input.attachmentStagingAvailable &&
        input.backendCapabilities.composerAttachments.nativeImage
          ? { availability: "available" }
          : {
              availability: "unavailable",
              reason: {
                text: "The current backend does not accept native image input.",
              },
            },
      policy: COMPOSER_ATTACHMENT_POLICY,
    },
    nonblockingQuestions: input.backendCapabilities.nonblockingQuestions,
    providerOutputArtifacts: input.backendCapabilities.providerOutputArtifacts,
    interactions: interactive
      ? [
          ...new Set([
            ...input.backendCapabilities.interactionKinds,
            ...input.interactions.map(({ kind }) => kind),
          ]),
        ].map((kind) => {
          const pendingSteerControl = input.interactionResponseRecovery && input.interactions.some(interaction => interaction.kind === kind);
          const canRespond = available && bound && !archived && input.actualRunState !== "disconnected" &&
            (!backendTransitioning || pendingSteerControl) && (input.recovery === undefined || pendingSteerControl);
          return { kind, available: canRespond,
            ...reason(canRespond, "The backend interaction is unavailable in the current thread state.") };
        })
      : [],
    history: {
      available: input.historyOperational,
      paginated: input.historyOperational,
      ...reason(
        input.historyOperational,
        "History pagination is not available for this thread.",
      ),
    },
    automation: {
      available:
        available && !archived && !backendTransitioning && backendCanSubmit,
      canAttach:
        available &&
        !archived &&
        !mutationBlocked &&
        backendCanSubmit,
      canRunNow:
        available &&
        hasAutomations &&
        settled &&
        !archived &&
        !snoozed &&
        backendCanSubmit &&
        input.presentation.automationAllowed !== false,
      ...(unbound && input.presentation.automationForkDraftOnly === true
        ? { forkDraftOnly: true } : {}),
      canCloneOnRun:
        available &&
        !backendTransitioning &&
        backendCanSubmit &&
        (unbound || (bound &&
          input.backendCapabilities.branching.availability === "available" &&
          input.backendCapabilities.branching.boundaries.includes("latest_completed"))) &&
        !archived &&
        input.presentation.automationAllowed !== false,
      ...reason(
        available && !archived && !backendTransitioning && backendCanSubmit,
        "Automation is unavailable for this thread.",
      ),
    },
  };
}
