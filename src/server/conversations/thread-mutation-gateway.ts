import { hasInlineThreadReferenceBody } from "../../shared/thread-references.js";
import type { ConversationActorManager } from "./conversation-actor-manager.js";
import type { RealtimeVoiceInputOrigin, SteerTarget } from "../../shared/protocol/conversation.js";
import { randomUUID } from "node:crypto";
import {
  directInputRequestSchema,
  abandonedInputOperationsRequestSchema,
  type AbandonedInputOperationsResult,
  type ClientOrigin,
  type DirectInputRequest,
  type DirectInputReceipt,
  type DirectInputReceiptLookup,
  type ThreadInputContext,
} from "../../shared/protocol/thread-input.js";
import { DirectInputRepository } from "../db/repositories/direct-input-repository.js";
import { QueuePauseRepository } from "../db/repositories/queue-pause-repository.js";
import { PageRepository } from "../db/repositories/page-repository.js";
import { queuedSendDisposition, QueuedInputRepository, type QueuedInputRecord } from "../db/repositories/queued-input-repository.js";
import { ThreadActivityService } from "./thread-activity-service.js";
import { runningSteerTarget } from "./steer-target.js";
import { directInputRuntimeReady, initialThreadSettingsReady, queueableRunState } from "./thread-input-readiness.js";
import {
  threadInteractionResponseSchema,
  type ThreadDeliveryMutationResult,
  type ThreadApplicationMutationResult,
  type ThreadApplicationOperation,
  type ThreadQueueMutationResult,
} from "../../shared/protocol/api.js";
import { hasDeliverableComposerInput } from "../../shared/protocol/conversation.js";
import { interactionResponseInputSchema } from "../../shared/protocol/backend.js";
import {
  BackendError,
  type BackendMutationReconciliation,
  type InteractionResponseInput,
  type RegisteredBackendActionInput,
} from "../backends/contracts.js";
import type {
  BackendActionOperationRecord,
  ConversationOperationRepository,
  InteractionResponseOperationRecord,
  ResponseDelegation,
} from "../db/repositories/conversation-operation-repository.js";
import type { SubmissionCompletionRepository } from "../db/repositories/submission-completion-repository.js";
import type { InventoryRepository } from "../db/repositories/inventory-repository.js";
import type { ConversationBindingRepository } from "../db/repositories/conversation-binding-repository.js";
import type { RequestScope } from "../identity/identity-provider.js";
import type {
  AcquiredThreadRuntime,
  ThreadRuntimeCoordinator,
} from "../events/thread-runtime-coordinator.js";
import { immediatePreAdmissionOutcome, type ImmediateSubmitOutcome, type QueuedInputDispatcher } from "./queued-input-dispatcher.js";
import type { ConversationLifecycleService, FirstSendResult } from "./conversation-lifecycle-service.js";
import type { ThreadForkService } from "./thread-fork-service.js";
import type { QueuedInputConversationGateway } from "./queued-input-conversation-gateway.js";
import type {
  DelegatedInteractionResponse,
  DelegationCandidate,
  InteractionBroker,
  PreparedInteractionResponse,
} from "./interaction-broker.js";
import { SerializedMailbox } from "./serialized-mailbox.js";
import type {
  ThreadApplicationMutationGateway,
  ThreadApplicationPresentation,
  ThreadApplicationPresentationReader,
} from "./thread-application-service.js";
import { DomainError } from "../domain/errors.js";
import type { ProviderFeatureRef } from "../../shared/protocol/provider-feature.js";
import type { ProviderFeatureConcurrency } from "../provider-features/contracts.js";
import type { ThreadAgentToolPolicyRepository } from "../db/repositories/thread-agent-tool-policy-repository.js";
import type { ToolInitiator } from "../agent-tools/contracts/tool-initiator.js";
import { ThreadCompletionCallbackRepository } from "../db/repositories/thread-completion-callback-repository.js";
import type { ThreadSnapshotPublicationOptions } from "../events/thread-snapshot-publisher.js";
import {
  ThreadProviderOutputUndeliveredError,
  ThreadProviderReleaseFailedError,
  ThreadRuntimeNotIdleError,
  ThreadRuntimeRetirementUnprovenError,
} from "../events/thread-runtime-coordinator.js";

/** Rolls back a first-send reservation whose validated revision moved before commit. */
class FirstSendRevisionChanged extends Error {}
const FIRST_SEND_VALIDATION_ATTEMPTS = 3;
const RECIPIENT_CREATION_RECHECK_MS = [100, 250, 500, 1_000];

/**
 * Admission blocked only by a transitional state (starting work, an in-place
 * projection replacement, stopping, creation in flight, or a draft still
 * changing during first-send validation). It is retryable and never a
 * definitive rejection a client could use to discard the input.
 */
function transientAdmission(message: string): DomainError {
  return new DomainError("runtime_unavailable", `${message} Retry the same input.`, true);
}

type PerformRequest = Extract<ThreadApplicationOperation, { readonly kind: "perform" }>;
type RenameRequest = Extract<ThreadApplicationOperation, { readonly kind: "rename" }>;
type RespondRequest = Extract<ThreadApplicationOperation, { kind: "respond" }>;
type AgentResponse = Omit<ResponseDelegation, "decision"> & {
  readonly operationId: string;
  readonly interactionId: string;
  readonly response: DelegatedInteractionResponse;
};
type PrivateAgentResponse = Pick<RespondRequest, "kind" | "operationId" | "interactionId"> & {
  readonly agent: "reconcile" | {
    readonly input: AgentResponse;
    readonly assertAdmission: (candidate: DelegationCandidate) => void;
  };
};
type GatewayOperation = ThreadApplicationOperation | PrivateAgentResponse;

function replayResponse(record: InteractionResponseOperationRecord): RespondRequest | PrivateAgentResponse {
  const { operationId, interactionId, response } = record;
  if (!response) throw new Error("uncertain_interaction_response_payload_missing");
  return record.delegation
    ? { kind: "respond", operationId, interactionId, agent: "reconcile" }
    : { kind: "respond", operationId, interactionId, response };
}
export type ThreadPerformAction = PerformRequest["operation"] | { readonly action: "rename"; readonly title: string };
type BackendActionRequest = Omit<PerformRequest, "kind" | "operation"> & { readonly operation: ThreadPerformAction };

function queuedSteerMutationResult(
  result: Awaited<ReturnType<QueuedInputDispatcher["steerUserInput"]>>,
  queuedInputId: string,
  operationId: string,
): ThreadQueueMutationResult {
  const receipt = {
    queuedInputId, operationId, threadRevision: result.threadRevision,
    queue: result.queue, queuePause: result.queuePause,
  };
  switch (result.status) {
    case "accepted": return { ...receipt, status: "queue_steer_accepted" };
    case "restored": return { ...receipt, status: "queue_steer_restored" };
    case "dispatched":
    case "pending_materialization":
      return { ...receipt, status: "queue_steer_in_progress" };
    case "recovery_required":
      return { ...receipt, status: "queue_steer_recovery_required", retryable: result.retryable };
  }
}

function clearedDeliveryDraft(revision: number, updatedAt: number) {
  return {
    text: "" as const,
    contextExcerpts: [] as [],
    attachments: [] as [],
    taskReferences: [] as [],
    revision,
    updatedAt: new Date(updatedAt).toISOString(),
  };
}

function authoritativeDeliveryDraft(
  draft: Pick<
    ReturnType<InventoryRepository["getDraft"]>,
    | "text"
    | "selectedSkillId"
    | "contextExcerpts"
    | "attachments"
    | "taskReferences"
    | "revision"
    | "updatedAt"
  >,
) {
  return {
    text: draft.text,
    ...(draft.selectedSkillId === null
      ? {}
      : { selectedSkillId: draft.selectedSkillId }),
    contextExcerpts: draft.contextExcerpts,
    attachments: draft.attachments,
    taskReferences: draft.taskReferences,
    revision: draft.revision,
    updatedAt: new Date(draft.updatedAt).toISOString(),
  };
}

/**
 * Settings-revision fence for a durable action accept. `staged` guards a
 * not-yet-applied setting change against interleaved durable settings writes
 * and is required for local (pre-boundary) settings mutations.
 * `proven_applied` is used only after the backend action is known applied —
 * a successful perform or a reconciliation decision of accepted — and
 * directs the provider to persist against its current durable settings
 * revision, because provider-owned observed-settings adoption may
 * legitimately advance that revision while the action is in flight. Reusing
 * the client-staged revision after proven application would wedge the
 * operation in an uncertainty it could never reconcile.
 */
export type BackendActionSettingsGuard =
  | { readonly kind: "staged"; readonly expectedRevision: number }
  | { readonly kind: "proven_applied"; readonly requiresThinkingLevel?: true };

function appliedSettings(result: { readonly requiresThinkingLevel?: true }): BackendActionSettingsGuard {
  return { kind: "proven_applied", ...(result.requiresThinkingLevel ? { requiresThinkingLevel: true } : {}) };
}

export interface ProviderFeatureMutationActor {
  readonly mutateProviderFeature?: (input: {
    readonly featureId: string;
    readonly schemaVersion: number;
    readonly actionId: string;
    readonly arguments: unknown;
  }) => Promise<{
    readonly outcome: "accepted" | "uncertain" | "rejected";
    readonly projectedState?: unknown;
    readonly safeMessage?: string;
  }>;
}

export type ProviderFeatureMutationResult =
  | { readonly applicationOperationId: string }
  | Extract<ThreadApplicationMutationResult, { readonly status: "provider_feature_result" | "recovery_required" }>;
export interface ProviderFeatureMutationContext {
  isIdle(): boolean;
  resolveTurnId(turnId: string): string | undefined;
}

export interface ThreadActionPersistenceProvider {
  /** Backend-owned best-effort feature lifecycle work after accepted Stop. */
  afterInterruptAccepted(actor: ProviderFeatureMutationActor): Promise<boolean>;
  /** Presence advertises application-owned rename. Runs inside the receipt transaction; no provider calls. */
  persistLocalRename?(
    scope: RequestScope,
    applicationThreadId: string,
    input: { readonly title: string; readonly now: number },
  ): void;
  /** Local next-turn settings never cross a provider boundary at mutation time. */
  isLocalOperation?(operation: ThreadPerformAction): boolean;
  driverAction(
    operation: ThreadPerformAction,
    applicationOperationId: string,
  ): RegisteredBackendActionInput;
  persistAccepted(
    scope: RequestScope,
    applicationThreadId: string,
    input: {
      readonly mutationId: string;
      readonly expectedThreadRevision: number;
      readonly settingsGuard: BackendActionSettingsGuard;
      readonly operation: ThreadPerformAction;
      readonly now: number;
    },
  ): void;
  /** Provider-specific post-commit work. Never runs inside a SQLite transaction. */
  afterPersistAccepted(
    scope: RequestScope,
    applicationThreadId: string,
    operation: ThreadPerformAction,
  ): Promise<void>;
  /** Required per-action quietness policy shared by projection and enforcement. */
  providerFeatureConcurrency(
    feature: ProviderFeatureRef,
    actionId: string,
  ): ProviderFeatureConcurrency;
  /** Attached features call the provider. Retired features change a session's launch settings. */
  providerFeatureRuntime?(
    operation: Extract<
      ThreadPerformAction,
      { readonly action: "perform_provider_feature" }
    >,
    backingState: "unbound" | "creating" | "bound" | "creation_unknown",
  ): "attached" | "retired" | undefined;
  performProviderFeature?(
    scope: RequestScope,
    applicationThreadId: string,
    input: {
      readonly mutationId: string;
      readonly expectedThreadRevision: number;
      readonly operation: Extract<
        ThreadPerformAction,
        { readonly action: "perform_provider_feature" }
      >;
      readonly now: number;
      readonly actor?: ProviderFeatureMutationContext;
      readonly assertAdmission?: () => void;
      readonly featureState?: import("../../shared/protocol/payload.js").BoundedValue;
      /**
       * Present for an attached provider feature. Invokes the
       * attached handle's durable provider-feature mutation path.
       */
      readonly mutateExternal?: (input: {
        readonly featureId: string;
        readonly schemaVersion: number;
        readonly actionId: string;
        readonly arguments: unknown;
      }) => Promise<{
        readonly outcome: "accepted" | "uncertain" | "rejected";
        readonly projectedState?: unknown;
        readonly safeMessage?: string;
      }>;
    },
  ): ProviderFeatureMutationResult | Promise<ProviderFeatureMutationResult>;
  replayProviderFeature?(
    scope: RequestScope,
    applicationThreadId: string,
    input: {
      readonly mutationId: string;
      readonly expectedThreadRevision: number;
      readonly operation: Extract<
        ThreadPerformAction,
        { readonly action: "perform_provider_feature" }
      >;
    },
  ): ProviderFeatureMutationResult | undefined;
}

function operationKey(
  scope: RequestScope,
  applicationThreadId: string,
): string {
  return `${scope.tenantId}\0${scope.principalId}\0${applicationThreadId}`;
}

export type AgentThreadDirectSendResult =
  | {
      readonly status: "delivery_accepted";
      readonly deliveryMode: RecipientInputDelivery["resolvedDeliveryMode"];
      readonly operationId: string;
      readonly callbackId?: string;
    }
  | {
      readonly status: "recovery_required";
      readonly operationId: string;
      readonly retryable: boolean;
      readonly callbackId?: string;
    }
  | { readonly status: "aborted"; readonly operationId: string };

function backendActionReceiptKind(
  request: PerformRequest | RenameRequest,
): "conversation_rename" | "conversation_compact" | "conversation_settings" {
  if (request.kind === "rename") return "conversation_rename";
  if (request.operation.action === "compact") return "conversation_compact";
  return "conversation_settings";
}

function replayBackendAction(record: BackendActionOperationRecord): PerformRequest | RenameRequest {
  if (record.operation.action === "rename") {
    return { kind: "rename", mutationId: record.mutationId, title: record.operation.title };
  }
  return {
    kind: "perform",
    mutationId: record.mutationId,
    expectedThreadRevision: record.expectedThreadRevision,
    ...(record.expectedSettingsRevision === undefined ? {} : { expectedSettingsRevision: record.expectedSettingsRevision }),
    operation: record.operation,
  };
}

function validateStagedSetting(
  presentation: ThreadApplicationPresentation,
  operation: Extract<
    ThreadPerformAction,
    { readonly action: "set_setting" }
  >,
): void {
  const descriptor = presentation.settingDescriptors.find(
    ({ id }) => id === operation.settingId,
  );
  if (!descriptor || !descriptor.available) {
    throw new DomainError(
      "invalid_transition",
      "The requested setting is not currently available.",
    );
  }
  const option = descriptor.options.find(
    ({ value }) => value === operation.value,
  );
  if (!option?.available) {
    throw new DomainError(
      "invalid_transition",
      "The requested setting value is not currently available.",
    );
  }
}

/**
 * Capability-driven application mutation boundary. Bound submit/queue inputs
 * always enter the durable queue. Steer intents retain their exact active-turn
 * target and cross the provider boundary later under dispatcher ownership.
 */
export interface RecipientInputDelivery {
  readonly expectedThreadRevision: number;
  readonly resolvedDeliveryMode: "submit" | "steer" | "queue";
  readonly resolvedSteerTarget?: SteerTarget;
}

export type RecipientInputReplay<T> = { result: T } | { resumeFirstSend: () => Promise<T> };

type RealtimeInput = {
  readonly mutationId: string;
  readonly text: string;
  readonly origin: ClientOrigin;
  readonly inputOrigin?: RealtimeVoiceInputOrigin;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
};

export class ThreadMutationGateway implements ThreadApplicationMutationGateway {
  readonly #mailboxes = new Map<string, SerializedMailbox>();
  readonly #interruptDeadlines = new Map<string, { controller: AbortController; timer: ReturnType<typeof setTimeout> }>();
  readonly #detachedPublications = new Set<Promise<void>>();
  readonly #pendingPublications = new Map<string, {
    snapshot: boolean;
    application: boolean;
    options?: ThreadSnapshotPublicationOptions;
  }>();
  readonly #lateActionClosing = new AbortController();
  readonly #callbacks: ThreadCompletionCallbackRepository;
  readonly #pauses: QueuePauseRepository;
  #activity: ThreadActivityService | undefined;
  #closing = false;
  #closePromise: Promise<void> | undefined;

  constructor(
    readonly input: {
      readonly bindings: ConversationBindingRepository;
      readonly inventory: InventoryRepository;
      readonly lifecycle: ConversationLifecycleService;
      readonly forks: Pick<ThreadForkService, "recoverActive" | "discardActive">;
      readonly queue: QueuedInputDispatcher;
      readonly operations: ConversationOperationRepository;
      readonly completions: SubmissionCompletionRepository;
      readonly queueGateway: QueuedInputConversationGateway;
      readonly runtimes: ThreadRuntimeCoordinator;
      readonly actors: ConversationActorManager;
      readonly interactions: InteractionBroker;
      readonly presentation: ThreadApplicationPresentationReader;
      readonly agentToolPolicies: Pick<
        ThreadAgentToolPolicyRepository,
        "database" | "get" | "update"
      >;
      readonly actionPersistence: ReadonlyMap<
        string,
        ThreadActionPersistenceProvider
      >;
      readonly publishThreadSnapshot: (
        scope: RequestScope,
        applicationThreadId: string,
        options?: ThreadSnapshotPublicationOptions,
      ) => Promise<void>;
      /**
       * Reports post-acceptance publication failures. The durable receipt is
       * already authoritative at that point, so the failure cannot be
       * surfaced to the caller; it must not be silent either.
       */
      readonly onPublicationError?: (error: unknown) => void;
      readonly now?: () => number;
      readonly onThreadChanged?: (
        scope: RequestScope,
        applicationThreadId: string,
      ) => void | Promise<void>;
      /** Reconsider waiting callbacks once the decision receipt has committed. */
      readonly onInteractionResponseSettled?: (scope: RequestScope, threadId: string) => void;
      /** Cancels a scheduled follow-up before it reaches native admission. */
      readonly cancelAutomaticModelRetry?: (scope: RequestScope, applicationThreadId: string, mode?: "native_only") => boolean;
      readonly isAutomaticModelRetryPending?: (scope: RequestScope, applicationThreadId: string) => boolean;
    },
  ) {
    const database = input.bindings.database;
    if (
      input.inventory.database !== database ||
      input.operations.database !== database ||
      input.completions.database !== database ||
      input.agentToolPolicies.database !== database
    ) {
      throw new Error("thread_mutation_database_mismatch");
    }
    this.#callbacks = new ThreadCompletionCallbackRepository(database);
    this.#pauses = new QueuePauseRepository(database);
  }

  get activity(): ThreadActivityService {
    if (!this.#activity) {
      this.#activity = new ThreadActivityService({ database: this.input.bindings.database, actors: this.input.actors, presentation: this.input.presentation });
      // Created after close: answer as closed rather than retain a subscription or waiter timer.
      if (this.#closing) this.#activity.close();
    }
    return this.#activity;
  }

  inputContext(scope: RequestScope, applicationThreadId: string): Promise<ThreadInputContext> {
    return this.activity.capture(scope, applicationThreadId);
  }

  readInputReceipt(scope: RequestScope, mutationId: string): DirectInputReceiptLookup {
    return new DirectInputRepository(this.input.bindings.database).lookup(scope, mutationId);
  }

  readAbandonedInputOperations(scope: RequestScope, applicationThreadId: string, operationIds: readonly string[]): AbandonedInputOperationsResult {
    const request = abandonedInputOperationsRequestSchema.parse({ operationIds });
    this.input.inventory.getThread(scope, applicationThreadId);
    return {
      threadId: applicationThreadId,
      abandonedOperationIds: this.input.operations.listAbandonedOperations(scope, applicationThreadId, request.operationIds),
    };
  }

  admitInput(scope: RequestScope, applicationThreadId: string, request: DirectInputRequest): Promise<DirectInputReceipt> {
    if (this.#closing) return Promise.reject(new Error("thread_mutation_gateway_closed"));
    const input = directInputRequestSchema.parse(request);
    const key = operationKey(scope, applicationThreadId);
    let mailbox = this.#mailboxes.get(key);
    if (!mailbox) { mailbox = new SerializedMailbox(); this.#mailboxes.set(key, mailbox); }
    return mailbox.enqueue(() => this.#admitInput(scope, applicationThreadId, input));
  }

  async checkRealtimeInputTarget(scope: RequestScope, threadId: string): Promise<void> {
    this.#validateRealtimeInputTarget(scope, threadId, true);
    const presentation = await this.input.presentation.readCached(scope, threadId);
    this.#validateRealtimeInputTarget(scope, threadId, true);
    if (!presentation.inputTargetAvailable || presentation.interactionMode !== "interactive" ||
        !initialThreadSettingsReady(presentation)) {
      throw new DomainError("invalid_transition", "The default thread cannot receive Realtime input.");
    }
  }

  submitRealtimeInput(scope: RequestScope, threadId: string, input: RealtimeInput): Promise<ImmediateSubmitOutcome> {
    if (this.#closing) return Promise.resolve("not_sent");
    const parsed = directInputRequestSchema.safeParse({
      mutationId: input.mutationId, origin: input.origin, text: input.text, runningPolicy: { mode: "queue" },
    });
    if (!parsed.success) return Promise.resolve("not_sent");
    const { mutationId, origin, text } = parsed.data;
    const key = operationKey(scope, threadId);
    let mailbox = this.#mailboxes.get(key);
    if (!mailbox) { mailbox = new SerializedMailbox(); this.#mailboxes.set(key, mailbox); }
    return mailbox.enqueue(async () => {
      if (input.signal.aborted || !input.isCurrent()) return "busy";
      if (this.#closing) return "not_sent";
      let runtime: AcquiredThreadRuntime | undefined;
      let enteredDispatcher = false;
      try {
        // A busy queue can defer this request. The immediate claim below
        // still checks every unresolved operation before provider dispatch.
        this.#validateRealtimeInputTarget(scope, threadId, true);
        runtime = await this.#acquireActiveWorkspaceRuntime(scope, threadId);
        const { hub } = runtime;
        const generation = this.input.actors.observeInputRuntime(scope, threadId)?.generation;
        enteredDispatcher = true;
        return await this.input.queue.submitImmediate(scope, threadId, {
          mutationId, origin, text, runningPolicy: { mode: "immediate" },
          ...(input.inputOrigin ? { inputOrigin: input.inputOrigin } : {}),
        }, {
          signal: input.signal,
          isCurrent: input.isCurrent,
          eligibleRevision: (stage) => {
            if (this.#closing || this.input.isAutomaticModelRetryPending?.(scope, threadId)) return;
            try {
              const { thread } = this.#validateRealtimeInputTarget(scope, threadId);
              const observed = this.input.actors.observeInputRuntime(scope, threadId);
              const controls = hub.retainedControls;
              if (!generation || observed?.generation !== generation || !observed.authoritative ||
                  observed.blockingInteractionIds.length || !controls) return;
              if (controls.recovery) {
                throw new DomainError("operation_outcome_uncertain", "Resolve the pending thread operation before sending new input.");
              }
              if (!observed.backendCapabilities.deliveryModes.includes("submit") ||
                  controls.capabilities.interactionMode !== "interactive" ||
                  !initialThreadSettingsReady({ settingDescriptors: controls.capabilities.settings, settings: controls.settings })) {
                throw new DomainError("invalid_transition", "The default thread cannot receive Realtime input.");
              }
              if (stage === "claim" && !controls.capabilities.deliveryModes.some(mode => mode.id === "submit" && mode.available)) return;
              return thread.revision;
            } catch (error) {
              if (stage === "claim" || !(error instanceof DomainError)) throw error;
            }
          },
        });
      } catch (error) {
        if (enteredDispatcher) throw error;
        return immediatePreAdmissionOutcome(error);
      } finally {
        try {
          runtime?.release();
          if (enteredDispatcher && new DirectInputRepository(this.input.bindings.database).find(scope, mutationId)) {
            this.#publishDirectAdmission(scope, threadId, false);
          }
        } catch (error) { this.#reportPublicationError(error); }
      }
    });
  }

  /** Admit a Realtime request that could not claim an immediate Submit. */
  async admitRealtimeInput(scope: RequestScope, threadId: string, input: RealtimeInput): Promise<
    RecipientInputDelivery["resolvedDeliveryMode"] | "busy" | "not_sent" | "resolution_required"
  > {
    const parsed = directInputRequestSchema.safeParse({
      mutationId: input.mutationId, origin: input.origin, text: input.text, runningPolicy: { mode: "queue" },
    });
    if (!parsed.success || this.#closing || input.signal.aborted || !input.isCurrent()) return "not_sent";
    const request = parsed.data;
    const database = this.input.bindings.database;
    const receipts = new DirectInputRepository(database);
    const queue = new QueuedInputRepository(database);
    try {
      return await this.admitRecipientInput<RecipientInputDelivery["resolvedDeliveryMode"] | "busy">(scope, threadId, {
        // An attempted immediate Submit can report busy after a durable claim.
        // That operation already owns its outcome and must not be queued again.
        replay: () => receipts.find(scope, request.mutationId) ? { result: "busy" } : undefined,
        firstSend: async () => { throw new DomainError("invalid_transition", "The default thread must already be started."); },
        enqueue: delivery => {
          if (this.#closing || input.signal.aborted || !input.isCurrent()) {
            throw new DomainError("invalid_transition", "The Realtime call has ended.");
          }
          const deferred = delivery.resolvedDeliveryMode !== "submit";
          this.#validateRealtimeInputTarget(scope, threadId, deferred);
          const next = queue.findDispatchHead(scope, threadId);
          if (next?.state === "failed" || (next?.state === "uncertain" && !(deferred && next.deliveryMode === "steer"))) {
            throw new DomainError("operation_outcome_uncertain", "Resolve the pending input before sending a new request.");
          }
          const now = this.#now();
          const { item } = this.input.queue.enqueueAdmitted(scope, threadId, {
            mutationId: request.mutationId, text: request.text, origin: request.origin,
            contextExcerpts: [], attachmentIds: [], taskReferences: [],
            source: { kind: "direct_input", ...delivery, ...(input.inputOrigin ? { inputOrigin: input.inputOrigin } : {}) },
            now,
          });
          const runningPolicy = delivery.resolvedSteerTarget
            ? { mode: "steer", target: delivery.resolvedSteerTarget, onUnavailable: "queue" } as const
            : request.runningPolicy;
          receipts.record(scope, threadId, {
            ...request, runningPolicy, ...(input.inputOrigin ? { inputOrigin: input.inputOrigin } : {}),
          }, {
            admittedMode: delivery.resolvedDeliveryMode, queuedInputId: item.id, now,
          });
          return delivery.resolvedDeliveryMode;
        },
      });
    } catch (error) {
      if (receipts.find(scope, request.mutationId)) throw error;
      return immediatePreAdmissionOutcome(error);
    }
  }

  #validateRealtimeInputTarget(scope: RequestScope, threadId: string, deferred = false) {
    const current = this.#validateDirectInputTarget(scope, threadId, deferred);
    const target = this.input.bindings.getTarget(scope, threadId);
    if (target.backingState === "unbound") {
      throw new DomainError("invalid_transition", "Send the first message to the default thread before starting Realtime.");
    }
    if (target.backingState !== "bound") throw new DomainError("invalid_transition", "The default thread is not ready for Realtime input.");
    return current;
  }

  #validateDirectInputTarget(scope: RequestScope, threadId: string, deferred = false) {
    const current = this.input.inventory.getThread(scope, threadId);
    this.input.inventory.assertWorkspaceActive(scope, current.thread.workspaceId);
    if (current.thread.availability !== "available" || current.inventory.inventoryState === "archived" || current.inventory.inventoryState === "snoozed") {
      throw new DomainError("invalid_transition", "Input cannot be delivered in the current thread state.");
    }
    this.#assertInputRecovery(scope, threadId, deferred && current.thread.backingState === "bound");
    return current;
  }

  #assertInputRecovery(scope: RequestScope, threadId: string, deferred: boolean): void {
    if (this.input.operations.findUncertainThreadOperation(scope, threadId, deferred ? "manual_recovery" : "all") ||
        this.input.operations.hasPendingMaterializationDraftSteer(scope, threadId)) {
      throw new DomainError("operation_outcome_uncertain", "Resolve the pending thread operation before sending new input.");
    }
  }

  async #admitInput(scope: RequestScope, applicationThreadId: string, request: DirectInputRequest): Promise<DirectInputReceipt> {
    const database = this.input.bindings.database;
    const receipts = new DirectInputRepository(database);
    const replay = receipts.replay(scope, applicationThreadId, request);
    if (replay) {
      // A partially completed first-send reservation recovers as the same
      // operation. Its receipt stays the answer even if recovery cannot finish.
      let resumed = false;
      try {
        const recovery = replay.creationAttemptId === null ? undefined
          : this.input.lifecycle.resumeDirectFirstSend(scope, applicationThreadId, replay.creationAttemptId);
        resumed = recovery !== undefined;
        await recovery;
      } catch (error) { this.#reportPublicationError(error); }
      if (resumed) this.#publishDirectAdmission(scope, applicationThreadId, true);
      return receipts.present(scope, replay);
    }
    const validateInventory = () => this.#validateDirectInputTarget(scope, applicationThreadId, true);
    validateInventory();
    const target = this.input.bindings.getTarget(scope, applicationThreadId);
    const pageOrigin = () => {
      if (!request.pageResponse) return undefined;
      const page = new PageRepository(database).get(scope, applicationThreadId,
        request.pageResponse.pageId, request.pageResponse.revision);
      return { kind: "page_response" as const, pageId: page.pageId, revision: page.revision, title: page.title };
    };
    if (request.pageResponse) {
      // Published pages belong to an existing conversation. A copied history
      // card or a preview cannot turn another thread into its sending owner.
      if (target.backingState !== "bound") {
        throw new DomainError("invalid_transition", "Page responses require a bound thread.");
      }
      pageOrigin();
    }
    if (request.runningPolicy.mode === "steer" && target.backingState !== "bound") {
      // No steering target can have been observed before a conversation is bound.
      throw new DomainError("invalid_transition", "The requested steering target is not supported by this thread.");
    }
    if (target.backingState === "unbound") {
      // Readiness and backend validation await catalog reads, so they hold for
      // the revision observed before them. A newer revision at the commit
      // re-runs them (a rename passes again); persistent churn is transient,
      // not a definitive rejection.
      for (let attempt = 1; ; attempt += 1) {
        const revision = validateInventory().thread.revision;
        // Explicit first sends share the composer's readiness rules; queue-mode
        // native sends never consult input-context first.
        const presentation = await this.input.presentation.read(scope, applicationThreadId);
        if (presentation.interactionMode !== "interactive") {
          throw new DomainError("invalid_transition", "This thread does not accept new input.");
        }
        if (!initialThreadSettingsReady(presentation)) {
          throw new DomainError("invalid_transition", "Choose the required thread settings before sending.");
        }
        try {
          await this.input.lifecycle.startDirectFirstSend(scope, applicationThreadId, request, () => {
            if (validateInventory().thread.revision !== revision) {
              if (attempt < FIRST_SEND_VALIDATION_ATTEMPTS) throw new FirstSendRevisionChanged();
              throw transientAdmission("The thread kept changing while the input was validated.");
            }
            return revision;
          });
        } catch (error) {
          if (error instanceof FirstSendRevisionChanged) continue;
          // Once its receipt commits, a failed provider step is the receipt's
          // dispatch outcome. It must not read as a rejected admission.
          if (!receipts.replay(scope, applicationThreadId, request)) throw error;
          this.#reportPublicationError(error);
        }
        break;
      }
    } else {
      if (target.backingState === "creating") throw transientAdmission("The thread is still being created.");
      if (target.backingState !== "bound") throw new DomainError("invalid_transition", "The thread requires recovery before it can accept input.");
      const runtime = await this.#acquireActiveWorkspaceRuntime(scope, applicationThreadId);
      try {
        const generation = this.input.actors.observeInputRuntime(scope, applicationThreadId)?.generation;
        await this.input.runtimes.commitWithRuntimesObserved(scope, [applicationThreadId], () => database.transaction(() => {
          if (receipts.replay(scope, applicationThreadId, request)) return;
          const current = validateInventory();
          const inputOrigin = pageOrigin();
          const observed = this.input.actors.observeInputRuntime(scope, applicationThreadId);
          if (!generation || observed?.generation !== generation || !observed.authoritative) {
            throw transientAdmission("The input target's runtime authority changed.");
          }
          const { runState, backendCapabilities } = observed;
          const settled = runtime.actor.authoritativelySettled;
          if (!directInputRuntimeReady({ settled, runState })) throw transientAdmission("Input cannot be delivered while the runtime is transitional.");
          const controls = runtime.hub.retainedControls;
          const modes = controls?.capabilities.deliveryModes ?? [];
          // A backend without Steer has no valid target shape; fail closed rather than queue.
          if (request.runningPolicy.mode === "steer" && (!backendCapabilities.deliveryModes.includes("steer") ||
              request.runningPolicy.target.kind !== backendCapabilities.steerTarget)) {
            throw new DomainError("invalid_transition", "The requested steering target is not supported by this backend.");
          }
          if (!controls) throw transientAdmission("The requested input cannot currently be admitted.");
          if (controls.capabilities.interactionMode !== "interactive") {
            throw new DomainError("invalid_transition", "This thread does not accept new input.");
          }
          const steerTarget = !controls.recovery ? runningSteerTarget(observed) : undefined;
          const queue = new QueuedInputRepository(database);
          const paused = this.#pauses.isHeld(scope, applicationThreadId);
          let mode: "submit" | "queue" | "steer" = settled && !paused ? "submit" : "queue";
          // Blocking queue work makes the exact target unavailable for now; the
          // request's explicit fallback queues it behind that work.
          if (!paused && !settled && request.runningPolicy.mode === "steer" && steerTarget &&
              JSON.stringify(request.runningPolicy.target) === JSON.stringify(steerTarget) &&
              !queue.hasSteerBlockingInput(scope, applicationThreadId)) mode = "steer";
          // An absent mode is unsupported by this thread; an unavailable one is
          // a capability projection that has not caught up with the runtime yet.
          const delivery = modes.find(candidate => candidate.id === (paused && settled ? "submit" : mode));
          if (mode === "steer") {
            if (!initialThreadSettingsReady({ settingDescriptors: controls.capabilities.settings, settings: controls.settings }) ||
                this.input.operations.hasPendingMaterializationDraftSteer(scope, applicationThreadId)) {
              throw transientAdmission("The requested input cannot currently be admitted.");
            }
          } else {
            if (!delivery) throw new DomainError("invalid_transition", "This thread does not accept new input.");
            if (!delivery.available) throw transientAdmission("The requested input cannot currently be admitted.");
          }
          const queued = this.input.queue.enqueueAdmitted(scope, applicationThreadId, {
            mutationId: request.mutationId, text: request.text, origin: request.origin,
            contextExcerpts: [], attachmentIds: [], taskReferences: [],
            source: inputOrigin
              ? { kind: "page_response", inputOrigin, expectedThreadRevision: current.thread.revision,
                  resolvedDeliveryMode: settled && !paused ? "submit" : "queue" }
              : { kind: "direct_input", expectedThreadRevision: current.thread.revision,
                  resolvedDeliveryMode: mode, ...(mode === "steer" ? { resolvedSteerTarget: steerTarget! } : {}) },
            now: this.#now(),
          });
          receipts.record(scope, applicationThreadId, request, { admittedMode: mode, queuedInputId: queued.item.id, now: this.#now() });
        })());
      } finally { runtime.release(); }
      // Admission already committed. Dispatch/publication failure cannot turn it into a rejected send.
      this.#ownDetachedPublication(() => this.input.queue.dispatchAdmitted(scope, applicationThreadId));
    }
    this.#publishDirectAdmission(scope, applicationThreadId, target.backingState === "unbound");
    const admitted = receipts.replay(scope, applicationThreadId, request);
    if (!admitted) throw new Error("direct_input_admission_receipt_missing");
    return receipts.present(scope, admitted);
  }

  #publishDirectAdmission(scope: RequestScope, applicationThreadId: string, firstSend: boolean): void {
    this.#ownDetachedPublication(async () => {
      let runtime: AcquiredThreadRuntime | undefined;
      try {
        if (firstSend && this.input.bindings.getTarget(scope, applicationThreadId).backingState === "bound") {
          runtime = await this.#acquireActiveWorkspaceRuntime(scope, applicationThreadId);
        }
      } catch (error) { this.#reportPublicationError(error); }
      try {
        await this.#publishThreadSnapshot(scope, applicationThreadId);
        await this.#changed(scope, applicationThreadId);
      } finally { runtime?.release(); }
    });
  }

  mutate(
    scope: RequestScope,
    applicationThreadId: string,
    operation: ThreadApplicationOperation,
    options?: { readonly assertPolicyAuthority: () => void },
  ): Promise<ThreadApplicationMutationResult> {
    if (options && operation.kind !== "set_agent_tool_policy") {
      return Promise.reject(new Error("thread_policy_authority_operation_invalid"));
    }
    return this.#dispatchMutation(scope, applicationThreadId, operation, options?.assertPolicyAuthority);
  }

  async renameForAgent(
    scope: RequestScope,
    applicationThreadId: string,
    operation: RenameRequest,
    assertAdmission: () => void,
  ) {
    const result = await this.#dispatchMutation(scope, applicationThreadId, operation, assertAdmission);
    if (result.status === "accepted" || result.status === "recovery_required") return result;
    throw new Error("unexpected_thread_rename_result");
  }

  async respondForAgent(
    scope: RequestScope,
    applicationThreadId: string,
    input: AgentResponse,
    assertAdmission: (candidate: DelegationCandidate) => void,
  ) {
    const result = await this.#dispatchMutation(scope, applicationThreadId, {
      kind: "respond", operationId: input.operationId, interactionId: input.interactionId,
      agent: { input: structuredClone(input), assertAdmission },
    });
    if (result.status === "completed" || result.status === "recovery_required") return result;
    throw new Error("unexpected_agent_response_result");
  }

  #dispatchMutation(
    scope: RequestScope,
    applicationThreadId: string,
    operation: GatewayOperation,
    assertAuthority?: () => void,
  ): Promise<ThreadApplicationMutationResult> {
    if (this.#closing) {
      return Promise.reject(new Error("thread_mutation_gateway_closed"));
    }
    if (operation.kind === "interrupt") {
      // Stop borrows existing control, even while another caller is hydrating
      // history. Native effects share the actor owner's fence, never the queue hydration lock.
      return this.#interrupt(scope, applicationThreadId, operation);
    }
    this.#expireInterrupts(scope, this.#now(), applicationThreadId);
    const key = operationKey(scope, applicationThreadId);
    let mailbox = this.#mailboxes.get(key);
    if (!mailbox) {
      mailbox = new SerializedMailbox();
      this.#mailboxes.set(key, mailbox);
    }
    return mailbox.enqueue(async () => {
      const uncertaintyBlockedQueue =
        this.input.operations.findUncertainThreadOperation(
          scope,
          applicationThreadId,
        ) !== undefined;
      try {
        return await this.#mutate(scope, applicationThreadId, operation, assertAuthority);
      } finally {
        if (
          uncertaintyBlockedQueue &&
          !this.input.operations.findUncertainThreadOperation(
            scope,
            applicationThreadId,
          )
        ) {
          try {
            await this.input.queue.onAuthoritativeSettled(
              scope,
              applicationThreadId,
            );
          } catch {
            // The durable queue remains authoritative. Its own recovery and
            // retry scheduling resume dispatch after transient failures.
          }
        }
      }
    });
  }

  /** Serialize a server-chosen delivery with the receiving thread's other admissions.
   * The caller binds its receipt and input inside enqueue or first-send preparation. */
  admitRecipientInput<T>(
    scope: RequestScope,
    threadId: string,
    admission: { replay: () => RecipientInputReplay<T> | undefined } & ({ replayOnly: true } | {
      replayOnly?: false;
      firstSend: (expectedThreadRevision: number, assertAdmission: () => void) => Promise<T>;
      enqueue: (delivery: RecipientInputDelivery) => T;
    }),
  ): Promise<T> {
    if (this.#closing) return Promise.reject(new Error("thread_mutation_gateway_closed"));
    const key = operationKey(scope, threadId);
    let mailbox = this.#mailboxes.get(key);
    if (!mailbox) { mailbox = new SerializedMailbox(); this.#mailboxes.set(key, mailbox); }
    return mailbox.enqueue(async () => {
      const replay = admission.replay();
      if (replay) {
        if ("result" in replay) return replay.result;
        try {
          return await replay.resumeFirstSend();
        } finally {
          this.#publishDirectAdmission(scope, threadId, true);
        }
      }
      if (admission.replayOnly) throw new DomainError("not_found", "The recipient delivery receipt no longer exists.");
      const validate = () => {
        const {thread, inventory} = this.input.inventory.getThread(scope, threadId);
        this.input.inventory.assertWorkspaceActive(scope, thread.workspaceId);
        if (thread.availability !== "available" || inventory.inventoryState === "archived" ||
            inventory.inventoryState === "snoozed") {
          throw new DomainError("invalid_transition", "Input cannot be delivered in the current thread state.");
        }
        // The queue may accept more work behind a Steer awaiting an automatic
        // check. The uncertain write still blocks actual provider dispatch.
        if (this.#uncertainQueueHead(scope, threadId, "submit")) {
          throw new DomainError("operation_outcome_uncertain", "Resolve the pending thread operation before sending new input.");
        }
        this.#assertInputRecovery(scope, threadId, thread.backingState === "bound");
        return thread.revision;
      };
      const revision = validate();
      let target = this.input.bindings.getTarget(scope, threadId);
      if (target.backingState === "creating") {
        // A first send or fork admitted outside this mailbox can still be binding
        // the recipient. Observe that operation without driving its provider effects.
        for (const delay of RECIPIENT_CREATION_RECHECK_MS) {
          await new Promise<void>(resolve => setTimeout(resolve, delay));
          target = this.input.bindings.getTarget(scope, threadId);
          if (target.backingState !== "creating") break;
        }
        if (target.backingState === "creating") throw transientAdmission("The recipient is still being created.");
        if (target.backingState === "unbound") throw transientAdmission("The recipient's creation did not complete.");
      }
      if (target.backingState === "unbound") {
        const presentation = await this.input.presentation.read(scope, threadId);
        if (presentation.interactionMode !== "interactive" || !initialThreadSettingsReady(presentation)) {
          throw new DomainError("invalid_transition", "Choose a writable, input-ready recipient thread.");
        }
        const result = await admission.firstSend(revision, () => {
          if (validate() !== revision) throw new DomainError("conflict", "The recipient changed before first-send admission.");
        });
        this.#publishDirectAdmission(scope, threadId, true);
        return result;
      }
      if (target.backingState !== "bound") {
        throw new DomainError("invalid_transition", "The recipient requires recovery before it can accept input.");
      }
      const runtime = await this.#acquireActiveWorkspaceRuntime(scope, threadId);
      try {
        const ownerGeneration = this.input.actors.observeInputRuntime(scope, threadId)?.ownerGeneration;
        const result = await this.input.runtimes.commitWithRuntimesObserved(scope, [threadId], () =>
          this.input.bindings.database.transaction(() => {
            const expectedThreadRevision = validate();
            const observed = this.input.actors.observeInputRuntime(scope, threadId);
            if (!ownerGeneration || observed?.ownerGeneration !== ownerGeneration || !observed.authoritative) {
              throw transientAdmission("The recipient runtime authority changed.");
            }
            const { runState, settled } = observed;
            // A previous recipient Submit may already be dispatching while the authoritative
            // timeline still shows the previous settled state. Queue behind that exact admission.
            const startingSubmit = runtime.actor.startingRecipientSubmitId;
            if (!settled && !queueableRunState(runState) &&
                !((runState === "idle" || runState === "failed") && startingSubmit &&
                  this.#canQueueBehindRecipientSubmit(scope, threadId, startingSubmit))) {
              throw new DomainError("invalid_transition", "The recipient cannot accept queued input in its current state.");
            }
            // The hub publishes availability asynchronously. During a turn transition
            // its controls can still describe the previous run state. Use its thread
            // settings with the current owner's capabilities and the durable gates above.
            const controls = runtime.hub.retainedControls;
            if (!controls || controls.capabilities.interactionMode !== "interactive" ||
                !initialThreadSettingsReady({settingDescriptors: controls.capabilities.settings, settings: controls.settings})) {
              throw new DomainError("invalid_transition", "Choose a writable, input-ready recipient thread.");
            }
            const backend = observed.backendCapabilities;
            const preferred = this.input.inventory.getDeliveryPreference(scope, threadId);
            const paused = this.#pauses.isHeld(scope, threadId);
            const resolvedSteerTarget = !paused && runState === "running" && preferred.mode === "steer" && !controls.recovery &&
                !new QueuedInputRepository(this.input.bindings.database).hasSteerBlockingInput(scope, threadId)
              ? runningSteerTarget(observed)
              : undefined;
            if (!resolvedSteerTarget && !backend.deliveryModes.includes("submit")) {
              throw new DomainError("invalid_transition", "This recipient does not support queued or new-turn input.");
            }
            const resolvedDeliveryMode = resolvedSteerTarget ? "steer" :
              !paused && settled && !this.#hasActiveQueuedInput(scope, threadId) ? "submit" : "queue";
            return admission.enqueue({ expectedThreadRevision, resolvedDeliveryMode, ...(resolvedSteerTarget ? {resolvedSteerTarget} : {}) });
          })(),
        );
        this.#ownDetachedPublication(() => this.input.queue.dispatchAdmitted(scope, threadId));
        this.#publishDirectAdmission(scope, threadId, false);
        return result;
      } finally { runtime.release(); }
    });
  }

  async sendDirect(scope: RequestScope, input: {
    readonly initiator: ToolInitiator;
    readonly targetThreadId: string;
    readonly message: string;
    readonly callback?: boolean;
    readonly mutationId: string;
  }): Promise<AgentThreadDirectSendResult> {
    const { initiator, targetThreadId, mutationId } = input;
    if (initiator.kind === "thread_agent") {
      const source = this.input.inventory.getThread(scope, initiator.sourceThreadId).thread;
      this.input.inventory.assertWorkspaceActive(scope, source.workspaceId);
    }
    if (input.callback && (initiator.kind !== "thread_agent" || initiator.sourceThreadId === targetThreadId)) {
      throw new DomainError("invalid_transition", "A completion callback requires another calling thread.");
    }
    if (!hasDeliverableComposerInput({text: input.message, contextExcerpts: []})) {
      throw new DomainError("invalid_transition", "The agent-control message is empty.");
    }
    const caller = input.callback && initiator.kind === "thread_agent" ? initiator.sourceThreadId : undefined;
    let callbackId: string | undefined;
    const accepted = (deliveryMode: RecipientInputDelivery["resolvedDeliveryMode"]): AgentThreadDirectSendResult => ({
      status: "delivery_accepted", deliveryMode, operationId: mutationId, ...(callbackId ? {callbackId} : {}),
    });
    const callbackRegistration = () => caller && callbackId
      ? { completionCallback: { id: callbackId, callerThreadId: caller } } : {};
    const firstSendResult = (result: FirstSendResult): AgentThreadDirectSendResult => {
      if (result.status === "recovery_required") {
        return { status: "recovery_required", operationId: mutationId, retryable: result.retryable, ...(callbackId ? {callbackId} : {}) };
      }
      if (result.status === "aborted") {
        if (callbackId) this.#callbacks.cancelRegistered(scope, callbackId, {
          cancelledAt: this.#now(), reason: "The target send aborted before authoritative acceptance.",
          cancellationMutationId: `${callbackId}:target_send_aborted`,
        });
        return {status: "aborted", operationId: mutationId};
      }
      return accepted("submit");
    };
    const queuedResult = (queued: QueuedInputRecord): AgentThreadDirectSendResult => {
      const disposition = queuedSendDisposition(queued);
      if (disposition === "aborted") return { status: "aborted", operationId: mutationId };
      if (disposition === "unconfirmed") {
        // Replaying the tool must not submit again while provider acceptance is unknown.
        const callback = caller && this.#callbacks.findForTargetOperation(scope, targetThreadId, mutationId);
        return { status: "recovery_required", operationId: mutationId, retryable: false,
          ...(callback && callback.state !== "cancelled" ? {callbackId: callback.id} : {}) };
      }
      return accepted(queued.resolvedDeliveryMode);
    };
    const content = {prompt: input.message, mutationId};
    return this.admitRecipientInput<AgentThreadDirectSendResult>(scope, targetThreadId, {
      replay: () => {
        const existingCallback = this.#callbacks.findForTargetOperation(scope, targetThreadId, mutationId);
        if (existingCallback && existingCallback.callerThreadId !== caller) {
          throw new DomainError("conflict", "The send operation callback preference changed.");
        }
        callbackId = caller ? existingCallback?.id ?? randomUUID() : undefined;
        const queued = this.input.queue.findAdmittedInput(scope, targetThreadId, mutationId);
        if (queued) {
          if (queued.text !== input.message || queued.initiatingAgentThreadId !== (initiator.kind === "thread_agent" ? initiator.sourceThreadId : null) ||
              (initiator.kind === "thread_agent" && queued.inputOrigin?.kind !== "agent_message") ||
              queued.initiatingToolClientId !== (initiator.kind === "principal_client" ? initiator.clientId : null) ||
              (existingCallback?.callerThreadId ?? undefined) !== caller) {
            throw new DomainError("conflict", "The tool-control mutation ID was reused with different input.");
          }
          return { result: queuedResult(queued) };
        }
        const replay = this.input.lifecycle.toolFirstSendReplay(scope, targetThreadId, initiator.kind === "thread_agent"
          ? {...content, sourceKind: "agent_control", initiatingAgentThreadId: initiator.sourceThreadId, ...callbackRegistration()}
          : {...content, sourceKind: "principal_client", initiatingToolClientId: initiator.clientId});
        if (replay) return "result" in replay ? { result: firstSendResult(replay.result) } :
          { resumeFirstSend: async () => firstSendResult(await replay.resumeFirstSend()) };
        return undefined;
      },
      firstSend: async (expectedThreadRevision, assertAdmission) => {
        const common = {...content, expectedThreadRevision, assertAdmission};
        const result = initiator.kind === "thread_agent"
          ? await this.input.lifecycle.startAgentControlFirstSend(scope, targetThreadId, {
              ...common, initiatingAgentThreadId: initiator.sourceThreadId, ...callbackRegistration(),
            })
          : await this.input.lifecycle.startPrincipalClientFirstSend(scope, targetThreadId, {...common, initiatingToolClientId: initiator.clientId});
        return firstSendResult(result);
      },
      enqueue: delivery => {
        const { item } = this.input.queue.enqueueAdmitted(scope, targetThreadId, {
          mutationId, text: input.message, contextExcerpts: [], attachmentIds: [], taskReferences: [],
          source: initiator.kind === "thread_agent"
            ? {...delivery, kind: "agent_control", initiatingAgentThreadId: initiator.sourceThreadId,
               ...callbackRegistration()}
            : {...delivery, kind: "principal_client_control", initiatingToolClientId: initiator.clientId},
          now: this.#now(),
        });
        return queuedResult(item);
      },
    });
  }

  recoverThread(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<ThreadApplicationMutationResult> {
    return this.mutate(scope, applicationThreadId, {
      kind: "recover_uncertain",
    });
  }

  async observeAuthoritativeSubmission(
    scope: RequestScope,
    applicationThreadId: string,
    backendCorrelation: string,
  ): Promise<void> {
    if (this.#closing) {
      return Promise.reject(new Error("thread_mutation_gateway_closed"));
    }
    // Queue serialization waits for an in-flight submit to persist uncertainty.
    // Keep it outside this mailbox: queue dispatch itself enters the gateway.
    if (await this.input.queue.observeAuthoritativeSubmission(scope, applicationThreadId, backendCorrelation)) return;
    const key = operationKey(scope, applicationThreadId);
    let mailbox = this.#mailboxes.get(key);
    if (!mailbox) {
      mailbox = new SerializedMailbox();
      this.#mailboxes.set(key, mailbox);
    }
    return mailbox.enqueue(async () => {
      if (await this.input.lifecycle.observeAuthoritativeSubmission(scope, applicationThreadId, backendCorrelation)) {
        this.#scheduleSubmissionPublication(scope, applicationThreadId);
        return;
      }
      if (this.recordObservedDraftSteer(scope, applicationThreadId, backendCorrelation)) {
        this.#scheduleSubmissionPublication(scope, applicationThreadId);
      }
    });
  }

  /** A bound conversation can prove an uncertain composer Steer without acquiring its actor. */
  recordObservedDraftSteer(scope: RequestScope, applicationThreadId: string, backendCorrelation: string): boolean {
    const receipt = this.input.operations.findAwaitingSteerSubmission(
      scope,
      applicationThreadId,
      backendCorrelation,
    );
    if (!receipt) return false;
    if (receipt.source === "queued_input") return false;
    if (receipt.applicationOperationId !== backendCorrelation) return false;
    const acceptedAt = this.#now();
    this.input.operations.database.transaction(() => {
      this.input.operations.acceptSteer(
        scope,
        receipt.mutationId,
        acceptedAt,
      );
      this.input.completions.recordAccepted(scope, applicationThreadId, {
        operationId: receipt.applicationOperationId,
        acceptedAt,
        backendCorrelation,
        attachmentIds: receipt.attachments.map(({ id }) => id),
      });
    })();
    return true;
  }

  #scheduleSubmissionPublication(scope: RequestScope, applicationThreadId: string, options?: ThreadSnapshotPublicationOptions): void {
    this.#ownDetachedPublication(async () => {
      // Publication may acquire the newly bound actor. Let the authoritative
      // observer finish before any runtime replacement can wait on its drain.
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      await this.#publishThreadSnapshot(scope, applicationThreadId, options);
      await this.#changed(scope, applicationThreadId);
    });
  }

  async recoverUncertain(scope: RequestScope): Promise<void> {
    this.#expireInterrupts(scope, this.#now());
    for (const threadId of this.#pauses.recover(scope)) {
      void this.input.queue.onAuthoritativeSettled(scope, threadId).catch(error => this.#reportPublicationError(error));
    }
    for (const operation of this.input.operations.listPreparedDraftSteers(
      scope,
    )) {
      try {
        // No backend call was allowed before this state. A prepared draft
        // receipt left by process loss is therefore safe to discard while the
        // authoritative draft remains untouched.
        this.input.operations.rejectSteerBeforeAcceptance(
          scope,
          operation.mutationId,
        );
      } catch {
        // A concurrent recovery may already have removed the receipt.
      }
    }
    for (const operation of this.input.operations.listUncertainSteers(scope)) {
      try {
        await this.recoverThread(scope, operation.threadId);
      } catch (error) {
        // Terminal unknown delivery is a durable, nonblocking recovery result.
        // Its user-facing diagnostic must not abort recovery of other threads.
        if (this.input.operations.findSteer(scope, operation.mutationId)?.state !== "failed_unknown") {
          throw error;
        }
      }
    }
    for (const operation of this.input.operations.listPendingMaterializationSteers(
      scope,
    )) {
      if (operation.source !== "draft") continue;
      try {
        await this.#reconcileSteer(scope, operation.mutationId, true);
      } catch {
        // The durable pending receipt remains the startup recovery authority.
      }
    }
    for (const operation of this.input.operations.listUncertainInterrupts(
      scope,
    )) {
      try {
        await this.mutate(scope, operation.threadId, {
          kind: "interrupt",
          operationId: operation.operationId,
        });
      } catch {
        // The durable receipt remains the recovery authority. A later startup
        // or explicit recover operation retries the exact original Stop.
      }
    }
    for (const operation of this.input.operations.listUncertainBackendActions(
      scope,
    )) {
      try {
        await this.mutate(scope, operation.threadId, replayBackendAction(operation));
      } catch {
        // Preserve uncertainty when the backend is unavailable or cannot yet
        // reconcile its durable action marker.
      }
    }
    for (const operation of this.input.operations.listUncertainInteractionResponses(
      scope,
    )) {
      try {
        await this.#dispatchMutation(scope, operation.threadId, replayResponse(operation));
      } catch {
        // The exact response remains recoverable by the closed recovery
        // operation if a live backend interaction still owns it.
      }
    }
  }

  async onAuthoritativeSettled(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<void> {
    const pending = this.input.operations.findPendingMaterializationSteer(
      scope,
      applicationThreadId,
    );
    if (!pending || pending.source !== "draft") return;
    const key = operationKey(scope, applicationThreadId);
    let mailbox = this.#mailboxes.get(key);
    if (!mailbox) {
      mailbox = new SerializedMailbox();
      this.#mailboxes.set(key, mailbox);
    }
    await mailbox.enqueue(async () => {
      const current = this.input.operations.findPendingMaterializationSteer(
        scope,
        applicationThreadId,
      );
      if (!current || current.source !== "draft") return;
      await this.#reconcileSteer(scope, current.mutationId);
    });
  }

  close(): Promise<void> {
    this.#closing = true;
    this.#lateActionClosing.abort();
    this.#closePromise ??= this.#performClose();
    return this.#closePromise;
  }

  async #performClose(): Promise<void> {
    this.#activity?.close();
    for (const deadline of this.#interruptDeadlines.values()) {
      clearTimeout(deadline.timer);
      deadline.controller.abort();
    }
    this.#interruptDeadlines.clear();
    const mailboxes = [...this.#mailboxes.values()];
    this.#mailboxes.clear();
    await Promise.all(mailboxes.map((mailbox) => mailbox.close()));
    while (this.#detachedPublications.size > 0) {
      await Promise.allSettled([...this.#detachedPublications]);
    }
  }

  async #acquireActiveWorkspaceRuntime(scope: RequestScope, applicationThreadId: string) {
    const runtime = await this.input.runtimes.acquire(scope, applicationThreadId);
    try {
      const thread = this.input.inventory.getThread(scope, applicationThreadId).thread;
      this.input.inventory.assertWorkspaceActive(scope, thread.workspaceId);
      return runtime;
    } catch (error) {
      runtime.release();
      throw error;
    }
  }

  async #mutate(
    scope: RequestScope,
    applicationThreadId: string,
    operation: GatewayOperation,
    assertAuthority?: () => void,
  ): Promise<ThreadApplicationMutationResult> {
    // The target may have moved while waiting for earlier mailbox operations.
    if (operation.kind === "rename") assertAuthority?.();
    if (operation.kind === "recover_uncertain") {
      return this.#recoverCurrent(scope, applicationThreadId);
    }
    if (operation.kind === "resume_queue") {
      return this.#resumeQueue(scope, applicationThreadId, operation);
    }
    if (operation.kind === "perform" && operation.operation.action === "perform_provider_feature") {
      const thread = this.input.inventory.getThread(scope, applicationThreadId).thread;
      const replay = this.input.actionPersistence.get(thread.backendInstanceId)?.replayProviderFeature?.(scope, applicationThreadId, {
        mutationId: operation.mutationId, expectedThreadRevision: operation.expectedThreadRevision, operation: operation.operation,
      });
      if (replay) return "status" in replay ? replay : { status: "accepted", operationId: replay.applicationOperationId };
    }
    if (operation.kind === "discard_fork") {
      const discarded = await this.input.forks.discardActive(scope, applicationThreadId);
      await this.#publishThreadSnapshot(scope, applicationThreadId);
      await this.#changed(scope, applicationThreadId);
      return { status: "aborted", diagnostic: discarded.diagnostic };
    }
    if (operation.kind !== "interrupt" && operation.kind !== "cancel_queued_input") {
      const thread = this.input.inventory.getThread(scope, applicationThreadId).thread;
      if (
        operation.kind === "rename" &&
        this.input.operations.isAcceptedRename(scope, applicationThreadId, operation)
      ) {
        return { status: "accepted", operationId: operation.mutationId };
      }
      this.input.inventory.assertWorkspaceActive(scope, thread.workspaceId);
    }
    if (
      operation.kind === "move_draft" &&
      this.input.bindings.isUnboundThreadWorkspaceMoveReplay(
        scope,
        applicationThreadId,
        operation,
      )
    ) {
      return { status: "completed" };
    }
    if (operation.kind === "cancel_queued_input") {
      return this.#cancelQueuedInput(scope, applicationThreadId, operation);
    }
    if (operation.kind === "restore_queued_input") {
      return this.#restoreQueuedInput(scope, applicationThreadId, operation);
    }
    const unresolvedOperation =
      this.input.operations.findUncertainThreadOperation(
        scope,
        applicationThreadId,
        // All bound composer inputs, including an idle Send, enter the
        // durable queue. Actual dispatch still checks the full receipt set.
        operation.kind === "deliver" ? "manual_recovery" : "all",
      );
    // A lost Retry response may be read after another operation became uncertain.
    // The repository verifies the original revision and agent provenance on replay.
    const replaysAgentResultRetry =
      unresolvedOperation !== undefined && operation.kind === "retry_agent_result" &&
      this.input.queue.findAdmittedInput(scope, applicationThreadId, operation.mutationId)?.retryOfId === operation.queuedInputId;
    const retriesUncertainOperation =
      unresolvedOperation !== undefined &&
      ((operation.kind === "deliver" &&
        unresolvedOperation.operationKind === "conversation_steer" &&
        unresolvedOperation.mutationId === operation.mutationId) ||
        (operation.kind === "steer_queued_input" &&
          unresolvedOperation.operationKind === "conversation_steer" &&
          unresolvedOperation.mutationId === operation.mutationId) ||
        (operation.kind === "interrupt" &&
          unresolvedOperation.operationKind === "conversation_interrupt" &&
          unresolvedOperation.mutationId === operation.operationId) ||
        ((operation.kind === "rename" || operation.kind === "perform") &&
          unresolvedOperation.operationKind === backendActionReceiptKind(operation) &&
          unresolvedOperation.mutationId === operation.mutationId) ||
        (operation.kind === "respond" &&
          unresolvedOperation.operationKind ===
            "conversation_interaction_response" &&
          unresolvedOperation.mutationId === operation.operationId));
    // The active provider may need a permission answer before it can consume
    // an uncertain Steer. Keep ordinary writes fenced, but let the exact
    // interaction (or its retained response receipt) use its own authority and
    // idempotency checks. Never resend the Steer to unblock a reverse request.
    const respondsBehindUncertainSteer =
      unresolvedOperation?.operationKind === "conversation_steer" &&
      operation.kind === "respond" &&
      (() => {
        const response = this.input.operations.findInteractionResponse(scope, operation.operationId);
        const exactResponse = response?.operationId === operation.operationId && response.threadId === applicationThreadId &&
          response.interactionId === operation.interactionId;
        if (this.input.operations.hasUncertainNonSteerOperation(scope, applicationThreadId, exactResponse ? response.operationId : undefined)) return false;
        return exactResponse || this.input.interactions.listPending(scope, applicationThreadId).some(
          interaction => interaction.id === operation.interactionId,
        );
      })();
    if (
      unresolvedOperation &&
      !replaysAgentResultRetry &&
      !retriesUncertainOperation &&
      !respondsBehindUncertainSteer
    ) {
      throw new DomainError(
        "operation_outcome_uncertain",
        "A prior operation must be reconciled before another mutation can be applied.",
      );
    }
    if (operation.kind === "set_agent_tool_policy") {
      return this.#setAgentToolPolicy(scope, applicationThreadId, operation, assertAuthority);
    }
    if (operation.kind === "deliver") {
      return this.#deliver(scope, applicationThreadId, operation);
    }
    if (operation.kind === "retry_agent_result") {
      return this.#retryAgentResult(scope, applicationThreadId, operation);
    }
    if (operation.kind === "steer_queued_input") {
      return this.#steerQueuedInput(scope, applicationThreadId, operation);
    }
    if (operation.kind === "move_draft") {
      const aggregate = this.input.inventory.getThread(
        scope,
        applicationThreadId,
      );
      if (
        aggregate.thread.availability !== "available" ||
        aggregate.inventory.inventoryState === "archived"
      ) {
        throw new DomainError(
          "invalid_transition",
          "Only an available, unarchived draft can change workspaces.",
        );
      }
      await this.input.lifecycle.moveServerDraftWorkspace(
        scope,
        applicationThreadId,
        {
          workspaceId: operation.workspaceId,
          expectedThreadRevision: operation.expectedThreadRevision,
          mutationId: operation.mutationId,
        },
      );
      await this.#publishThreadSnapshot(scope, applicationThreadId);
      return { status: "completed" };
    }
    if (operation.kind === "interrupt") {
      return this.#interrupt(scope, applicationThreadId, operation);
    }
    if (operation.kind === "respond") {
      return this.#respond(scope, applicationThreadId, operation);
    }
    return this.#perform(scope, applicationThreadId, operation, assertAuthority);
  }

  async #cancelQueuedInput(
    scope: RequestScope,
    applicationThreadId: string,
    operation: Extract<
      ThreadApplicationOperation,
      { readonly kind: "cancel_queued_input" }
    >,
  ): Promise<ThreadApplicationMutationResult> {
    const result = await this.input.queue.cancelUserInput(
      scope,
      applicationThreadId,
      operation.queuedInputId,
      {
        mutationId: operation.mutationId,
        expectedThreadRevision: operation.expectedThreadRevision,
        now: this.#now(),
      },
    );
    return {
      status: "queue_cancelled",
      queuedInputId: result.item.id,
      mutationId: operation.mutationId,
      threadRevision: result.threadRevision,
      queue: result.queue,
      queuePause: result.queuePause,
    };
  }

  async #retryAgentResult(
    scope: RequestScope,
    applicationThreadId: string,
    operation: Extract<ThreadApplicationOperation, { readonly kind: "retry_agent_result" }>,
  ): Promise<ThreadApplicationMutationResult> {
    const result = await this.input.queue.retryFailed(
      scope,
      applicationThreadId,
      operation.queuedInputId,
      {
        agentResultsOnly: true,
        mutationId: operation.mutationId,
        expectedThreadRevision: operation.expectedThreadRevision,
        now: this.#now(),
      },
    );
    // Refresh failure attention even if the runtime was unavailable for queue publication.
    if (!result.replayed) this.#publishDirectAdmission(scope, applicationThreadId, false);
    return {
      status: "agent_result_retried",
      queuedInputId: operation.queuedInputId,
      mutationId: operation.mutationId,
      threadRevision: result.threadRevision,
      queue: result.queue,
      queuePause: result.queuePause,
    };
  }

  async #steerQueuedInput(
    scope: RequestScope,
    applicationThreadId: string,
    operation: Extract<
      ThreadApplicationOperation,
      { readonly kind: "steer_queued_input" }
    >,
  ): Promise<ThreadApplicationMutationResult> {
    const replay = this.input.operations.findSteer(scope, operation.mutationId);
    if (!replay) {
      await this.#assertNormalizedSteerAvailable(scope, applicationThreadId);
    }
    const result = await this.input.queue.steerUserInput(
      scope,
      applicationThreadId,
      operation.queuedInputId,
      {
        mutationId: operation.mutationId,
        expectedThreadRevision: operation.expectedThreadRevision,
      },
    );
    if (result.status === "restored") {
      throw new DomainError(
        "invalid_transition",
        "The backend proved that queued-input Steer was not accepted.",
      );
    }
    return queuedSteerMutationResult(result, operation.queuedInputId, operation.mutationId);
  }

  async #restoreQueuedInput(
    scope: RequestScope,
    applicationThreadId: string,
    operation: Extract<
      ThreadApplicationOperation,
      { readonly kind: "restore_queued_input" }
    >,
  ): Promise<ThreadApplicationMutationResult> {
    const result = await this.input.queue.restoreUserInput(
      scope,
      applicationThreadId,
      operation.queuedInputId,
      {
        mutationId: operation.mutationId,
        expectedThreadRevision: operation.expectedThreadRevision,
        expectedDraftRevision: operation.expectedDraftRevision,
        now: this.#now(),
      },
    );
    await this.#publishThreadSnapshot(scope, applicationThreadId);
    await this.#changed(scope, applicationThreadId);
    return {
      status: "queue_restored",
      queuedInputId: result.item.id,
      mutationId: operation.mutationId,
      threadRevision: result.threadRevision,
      queue: result.queue,
      queuePause: result.queuePause,
      draft: authoritativeDeliveryDraft(result.draft),
    };
  }

  async #assertNormalizedSteerAvailable(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<void> {
    if (
      this.input.operations.hasPendingMaterializationDraftSteer(
        scope,
        applicationThreadId,
      )
    ) {
      throw new DomainError(
        "invalid_transition",
        "Wait for the previous steering input to appear before steering again.",
      );
    }
    const aggregate = this.input.inventory.getThread(
      scope,
      applicationThreadId,
    );
    if (
      aggregate.thread.availability !== "available" ||
      aggregate.inventory.inventoryState === "archived" ||
      aggregate.thread.backingState !== "bound"
    ) {
      throw new DomainError(
        "invalid_transition",
        "The active backend turn cannot be steered.",
      );
    }
    const runtime = await this.#acquireActiveWorkspaceRuntime(
      scope,
      applicationThreadId,
    );
    try {
      const observed = this.input.actors.observeInputRuntime(scope, applicationThreadId);
      const controls = runtime.hub.retainedControls;
      if (!controls || controls.capabilities.interactionMode !== "interactive" || controls.recovery ||
          !initialThreadSettingsReady({ settingDescriptors: controls.capabilities.settings, settings: controls.settings }) ||
          !observed?.authoritative || !runningSteerTarget(observed)) {
        throw new DomainError(
          "invalid_transition",
          "The active backend turn cannot be steered.",
        );
      }
    } finally {
      runtime.release();
    }
  }

  async #respond(
    scope: RequestScope,
    applicationThreadId: string,
    operation: RespondRequest | PrivateAgentResponse,
  ): Promise<ThreadApplicationMutationResult> {
    const { operationId, interactionId } = operation;
    const existing = this.input.operations.findInteractionResponse(scope, operationId);
    if (existing && (existing.threadId !== applicationThreadId ||
        existing.interactionId !== interactionId || !!existing.delegation !== ("agent" in operation))) {
      throw new DomainError("conflict", "The operation ID is already used by another interaction response.");
    }

    let delegation: ResponseDelegation | undefined;
    let response: RespondRequest["response"] | undefined;
    let assertReady: (() => void) | undefined;
    if (!("agent" in operation)) {
      response = operation.response;
    } else if (operation.agent === "reconcile") {
      // Recovery has no grant. It may inspect a retained attempt, never start one.
      if (!existing) throw new DomainError("not_found", "The response is no longer available.");
      if (existing.state === "accepted") return { status: "completed" };
      delegation = existing.delegation;
      response = existing.response;
    } else {
      const { input, assertAdmission } = operation.agent;
      const { responderThreadId, grantRevision, reason } = input;
      delegation = {
        responderThreadId, grantRevision,
        decision: input.response.kind === "decision" ? input.response.decision : "questionnaire",
        ...(reason !== undefined && { reason }),
      };
      if (existing) {
        // Verify the complete semantic replay against the receipt, even
        // when the provider no longer owns the interaction.
        if (input.response.kind === "questionnaire") response = threadInteractionResponseSchema.parse(input.response);
      } else {
        ({ response, assertReady } = this.input.interactions.mapDelegatedResponse(
          scope, applicationThreadId, interactionId, input.response, assertAdmission,
        ));
      }
    }
    const prepared = !existing && response
      ? this.input.interactions.prepareResponse(scope, applicationThreadId, operationId, interactionId, response)
      : undefined;
    if (prepared?.persistence === "ephemeral") {
      if (delegation) throw new DomainError("invalid_transition", "This request must be answered by the user.");
      return this.#respondEphemeral(scope, applicationThreadId, prepared);
    }
    const receipt = this.input.operations.prepareRecoverableInteractionResponse(scope, applicationThreadId, {
      operationId, interactionId, response,
      ...(delegation && { delegation }),
      ...(prepared && { backendResponse: delegation
        ? interactionResponseInputSchema.parse({ ...prepared.backendResponse, delegated: true })
        : prepared.backendResponse }),
      now: this.#now(),
    });
    if (receipt.state === "accepted") {
      this.#ownAcceptedInteractionPublication(scope, applicationThreadId);
      return { status: "completed" };
    }
    const { backendResponse, response: retainedResponse } = receipt;
    if (!backendResponse || !retainedResponse) {
      throw new Error("interaction_response_backend_payload_missing");
    }
    if (receipt.state === "uncertain") {
      const reconciliation = await this.#reconcileInteractionResponse(
        scope,
        applicationThreadId,
        backendResponse,
      );
      if (reconciliation === "accepted") {
        this.input.operations.acceptInteractionResponse(
          scope,
          operation.operationId,
        );
        if (receipt.delegation) {
          this.input.interactions.acknowledgeDelegatedResponse(scope, applicationThreadId, interactionId);
        }
        this.#ownAcceptedInteractionPublication(scope, applicationThreadId);
        return { status: "completed" };
      }
      if (reconciliation === "unknown") {
        await this.#publishThreadSnapshot(scope, applicationThreadId);
        await this.#changed(scope, applicationThreadId);
        return { status: "recovery_required", retryable: true };
      }
    }
    if (receipt.delegation && !assertReady) {
      // Neither startup, an explicit recovery, nor a tool retry may submit
      // the old decision when it was never sent or proved unapplied.
      this.input.operations.rejectInteractionResponseProvenNotApplied(scope, operationId);
      this.input.onInteractionResponseSettled?.(scope, applicationThreadId);
      await this.#publishThreadSnapshot(scope, applicationThreadId);
      await this.#changed(scope, applicationThreadId);
      if ("agent" in operation && operation.agent === "reconcile") return { status: "completed" };
      throw new DomainError("conflict", "The delegated response was not applied. Review the request again.");
    }
    this.input.operations.markInteractionResponseStarted(
      scope,
      operation.operationId,
    );
    try {
      await this.input.interactions.respondPrepared(
        scope,
        applicationThreadId,
        { owner: "provider", persistence: "durable", backendResponse, ...(assertReady && { assertReady }) },
      );
    } catch (error) {
      if (
        error instanceof DomainError ||
        (error instanceof BackendError && !error.crossedSubmissionBoundary)
      ) {
        this.input.operations.rejectInteractionResponseProvenNotApplied(
          scope,
          operation.operationId,
        );
        this.input.onInteractionResponseSettled?.(scope, applicationThreadId);
        throw error;
      }
      if (error instanceof BackendError && error.lateMutationReconciliation) {
        this.#ownLateInteractionResponseReconciliation(
          scope,
          applicationThreadId,
          { operationId, interactionId, response: retainedResponse, ...(delegation && { delegation }) },
          error.lateMutationReconciliation,
        );
      }
      await this.#publishThreadSnapshot(scope, applicationThreadId);
      await this.#changed(scope, applicationThreadId);
      return { status: "recovery_required", retryable: true };
    }
    this.input.operations.acceptInteractionResponse(
      scope,
      operation.operationId,
    );
    this.#ownAcceptedInteractionPublication(scope, applicationThreadId);
    return { status: "completed" };
  }

  async #respondEphemeral(
    scope: RequestScope,
    applicationThreadId: string,
    prepared: Extract<
      PreparedInteractionResponse,
      { readonly persistence: "ephemeral" }
    >,
  ): Promise<ThreadApplicationMutationResult> {
    try {
      await this.input.interactions.respondPrepared(
        scope,
        applicationThreadId,
        prepared,
      );
    } catch (error) {
      if (
        error instanceof DomainError ||
        (error instanceof BackendError && !error.crossedSubmissionBoundary)
      ) {
        throw error;
      }
      return { status: "recovery_required", retryable: false };
    }
    return { status: "completed" };
  }

  async #reconcileInteractionResponse(
    scope: RequestScope,
    applicationThreadId: string,
    response: InteractionResponseInput,
  ): Promise<"accepted" | "not_applied" | "unknown"> {
    const runtime = await this.input.runtimes.acquire(
      scope,
      applicationThreadId,
    );
    try {
      return (await runtime.actor.reconcileInteractionResponse(response))
        .outcome;
    } finally {
      runtime.release();
    }
  }

  #ownLateInteractionResponseReconciliation(
    scope: RequestScope,
    applicationThreadId: string,
    operation: Omit<RespondRequest, "kind"> & { readonly delegation?: ResponseDelegation },
    reconciliation: Promise<{
      readonly outcome: "accepted" | "not_applied" | "unknown";
    }>,
  ): void {
    this.#ownDetachedPublication(async () => {
      const result = await reconciliation;
      if (result.outcome === "accepted") {
        if (!this.input.operations.acceptInteractionResponseIfUncertain(scope, applicationThreadId, operation)) return;
        if (operation.delegation) {
          this.input.interactions.acknowledgeDelegatedResponse(scope, applicationThreadId, operation.interactionId);
        }
      } else if (result.outcome !== "not_applied" || !operation.delegation ||
          !this.input.operations.rejectDelegatedInteractionResponseIfUncertain(scope, applicationThreadId, operation)) {
        return;
      }
      this.input.onInteractionResponseSettled?.(scope, applicationThreadId);
      await this.#publishThreadSnapshot(scope, applicationThreadId);
      await this.#changed(scope, applicationThreadId);
    });
  }

  #ownAcceptedInteractionPublication(
    scope: RequestScope,
    applicationThreadId: string,
  ): void {
    this.#ownDetachedPublication(async () => {
      this.input.onInteractionResponseSettled?.(scope, applicationThreadId);
      await this.#publishThreadSnapshot(scope, applicationThreadId);
      await this.#changed(scope, applicationThreadId);
    });
  }

  #uncertainQueueHead(scope: RequestScope, applicationThreadId: string, mode: "all" | "submit" = "all") {
    return this.input.operations.database.prepare(`
        SELECT id FROM queued_inputs
        WHERE tenant_id = ? AND owner_principal_id = ?
          AND application_thread_id = ? AND state = 'uncertain'
          ${mode === "submit" ? "AND delivery_mode IS NOT 'steer'" : ""}
        ORDER BY sequence LIMIT 1
      `).get(scope.tenantId, scope.principalId, applicationThreadId) as
        { readonly id: string } | undefined;
  }

  async #recoverCurrent(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<ThreadApplicationMutationResult> {
    this.input.inventory.getThread(scope, applicationThreadId);
    // Recover the operation shown to the user even if an earlier queue-owned
    // Steer is still being checked by the dispatcher.
    const unresolved = this.input.operations.findUncertainThreadOperation(scope, applicationThreadId, "manual_recovery")
      ?? this.input.operations.findUncertainThreadOperation(scope, applicationThreadId);
    if (!unresolved) {
      const queued = this.#uncertainQueueHead(scope, applicationThreadId);
      if (queued) {
        const result = await this.input.queue.reconcileUncertain(
          scope, applicationThreadId, queued.id,
        );
        await this.#publishThreadSnapshot(scope, applicationThreadId);
        await this.#changed(scope, applicationThreadId);
        return result.state === "uncertain"
          ? { status: "recovery_required", retryable: true }
          : { status: "completed" };
      }
      const fork = this.input.forks.recoverActive(scope, applicationThreadId);
      if (fork) {
        const result = await fork;
        await this.#publishThreadSnapshot(scope, applicationThreadId);
        await this.#changed(scope, applicationThreadId);
        return result.status === "recovery_required"
          ? { status: "recovery_required", retryable: result.retryable }
          : result.status === "aborted"
            ? { status: "aborted", diagnostic: result.diagnostic }
            : { status: "completed" };
      }
      const creation = this.input.lifecycle.recoverActiveFirstSend(
        scope,
        applicationThreadId,
      );
      if (!creation) {
        await this.#retryPendingPublications(scope, applicationThreadId);
        return { status: "completed" };
      }
      const result = await creation;
      await this.#publishThreadSnapshot(scope, applicationThreadId);
      await this.#changed(scope, applicationThreadId);
      return result.status === "recovery_required"
        ? {
            status: "recovery_required",
            retryable: result.retryable,
          }
        : { status: "completed" };
    }
    if (unresolved.operationKind === "conversation_steer") {
      // A permission response can itself become uncertain while the provider
      // waits to consume an earlier Steer. Reconcile that exact retained
      // response first; another non-Steer uncertainty still fences replay.
      const response = this.input.operations.findUncertainInteractionResponseForThread(scope, applicationThreadId);
      if (response && !this.input.operations.hasUncertainNonSteerOperation(scope, applicationThreadId, response.operationId)) {
        return this.#respond(scope, applicationThreadId, replayResponse(response));
      }
      const steer = this.input.operations.getSteer(
        scope,
        unresolved.mutationId,
      );
      if (steer.source === "queued_input") {
        const result = await this.input.queue.steerUserInput(
          scope,
          applicationThreadId,
          steer.queuedInputId,
          {
            mutationId: steer.mutationId,
            expectedThreadRevision: steer.expectedThreadRevision,
          },
        );
        if (result.status !== "recovery_required") {
          // Several Steers can be uncertain at once, for example after a
          // restart. Explicit recovery reconciles each, oldest first, until
          // one stays uncertain; earlier outcomes reach clients through the
          // queue projection.
          const next = this.input.operations.findUncertainThreadOperation(
            scope,
            applicationThreadId,
          );
          if (
            next?.operationKind === "conversation_steer" &&
            next.mutationId !== steer.mutationId &&
            this.input.operations.getSteer(scope, next.mutationId).source ===
              "queued_input"
          ) {
            return this.#recoverCurrent(scope, applicationThreadId);
          }
        }
        return queuedSteerMutationResult(result, steer.queuedInputId, steer.applicationOperationId);
      }
      return this.#reconcileSteer(scope, unresolved.mutationId);
    }
    if (unresolved.operationKind === "conversation_interrupt") {
      return this.#interrupt(scope, applicationThreadId, {
        kind: "interrupt",
        operationId: unresolved.mutationId,
      });
    }
    if (
      unresolved.operationKind === "conversation_rename" ||
      unresolved.operationKind === "conversation_compact" ||
      unresolved.operationKind === "conversation_settings"
    ) {
      const action = this.input.operations.getBackendAction(
        scope,
        unresolved.mutationId,
      );
      return this.#perform(scope, applicationThreadId, replayBackendAction(action));
    }
    if (unresolved.operationKind === "conversation_interaction_response") {
      const response = this.input.operations.getInteractionResponse(
        scope,
        unresolved.mutationId,
      );
      return this.#respond(scope, applicationThreadId, replayResponse(response));
    }
    throw new DomainError(
      "invalid_transition",
      "This uncertain operation cannot be recovered by the thread command.",
    );
  }

  /** An empty Send only releases the pause. With text, the new admission
   * must be visible to the very first claim after that same release. */
  async #resumeQueue(
    scope: RequestScope,
    threadId: string,
    operation: Extract<ThreadApplicationOperation, { kind: "resume_queue" }>,
  ): Promise<ThreadApplicationMutationResult> {
    this.input.inventory.getThread(scope, threadId);
    const replay = this.#pauses.replay(scope, threadId, operation);
    if (replay) return replay;
    await this.input.queue.whenRecovered(scope);
    const checkTarget = () => {
      const current = this.#validateDirectInputTarget(scope, threadId);
      if (current.thread.backingState !== "bound" ||
          current.thread.revision !== operation.expectedThreadRevision ||
          this.#pauses.summary(scope, threadId)?.id !== operation.pauseId) {
        throw new DomainError("conflict", "The paused queue changed. Review the waiting messages.");
      }
      return current;
    };
    checkTarget();
    const runtime = await this.#acquireActiveWorkspaceRuntime(scope, threadId);
    try {
      const generation = this.input.actors.observeInputRuntime(scope, threadId)?.generation;
      const result = await this.input.runtimes.commitWithRuntimesObserved(scope, [threadId], () =>
        this.input.bindings.database.transaction(() => {
          const { draft } = checkTarget();
          const observed = this.input.actors.observeInputRuntime(scope, threadId);
          const controls = runtime.hub.retainedControls;
          if (!generation || observed?.generation !== generation || !observed.authoritative ||
              !observed.settled || !runtime.actor.authoritativelySettled || observed.blockingInteractionIds.length ||
              !observed.backendCapabilities.deliveryModes.includes("submit") ||
              // Capabilities can still reflect the interrupted turn. Consult
              // the observed owner above and current durable receipts below.
              !controls || controls.capabilities.interactionMode !== "interactive" ||
              !initialThreadSettingsReady({ settingDescriptors: controls.capabilities.settings, settings: controls.settings }) ||
              this.input.operations.hasBlockingThreadOperation(scope, threadId)) {
            throw new DomainError("invalid_transition", "Wait for the thread to settle before sending.");
          }
          const empty = !draft.text.trim() && !draft.selectedSkillId && !draft.contextExcerpts.length &&
            !draft.taskReferences.length && !draft.attachments.length;
          if (draft.revision !== operation.expectedDraftRevision ||
              (operation.action === "resume" ? !empty : !hasDeliverableComposerInput(draft))) {
            throw new DomainError("draft_revision_conflict", "The composer changed. Review it before sending.");
          }
          if (this.input.queue.findAdmittedInput(scope, threadId, operation.mutationId)) {
            throw new DomainError("conflict", "The mutation ID already belongs to a queued input.");
          }
          const now = this.#now();
          return this.#pauses.resume(scope, threadId, operation, now, () => {
            const { item } = this.input.queue.enqueueAdmitted(scope, threadId, {
              mutationId: operation.mutationId,
              ...(operation.origin ? { origin: operation.origin } : {}),
              text: draft.text,
              ...(draft.selectedSkillId ? { selectedSkillId: draft.selectedSkillId } : {}),
              contextExcerpts: draft.contextExcerpts,
              attachmentIds: draft.attachments.map(({ id }) => id),
              taskReferences: draft.taskReferences,
              source: {
                kind: "composer",
                requestedDeliveryMode: "queue",
                resolvedDeliveryMode: "queue",
                expectedThreadRevision: operation.expectedThreadRevision,
                expectedDraftRevision: operation.expectedDraftRevision,
              },
              now,
            });
            return {
              status: "delivery_queued",
              queuedInputId: item.id,
              resolvedDeliveryMode: "queue",
              threadRevision: this.input.inventory.getThread(scope, threadId).thread.revision,
              draft: clearedDeliveryDraft(draft.revision + 1, now),
            };
          });
        }).immediate(),
      );
      this.#ownDetachedPublication(() => this.input.queue.dispatchAdmitted(scope, threadId));
      this.#publishDirectAdmission(scope, threadId, false);
      return result;
    } finally {
      runtime.release();
    }
  }

  async #deliver(
    scope: RequestScope,
    applicationThreadId: string,
    operation: Extract<
      ThreadApplicationOperation,
      { readonly kind: "deliver" }
    >,
  ): Promise<ThreadDeliveryMutationResult> {
    if (
      this.input.lifecycle.hasFirstInputMutation(scope, operation.mutationId)
    ) {
      const alreadyBound = this.input.lifecycle.isBoundFirstInputMutation(
        scope,
        operation.mutationId,
      );
      return this.#firstSend(
        scope,
        applicationThreadId,
        operation,
        !alreadyBound,
      );
    }
    const steerReplay = this.input.operations.findSteer(
      scope,
      operation.mutationId,
    );
    if (steerReplay?.source === "draft") {
      if (operation.mode !== "steer") {
        throw new DomainError(
          "conflict",
          "The delivery mutation ID belongs to a Steer operation.",
        );
      }
      {
        const replay = steerReplay;
        if (
          replay.threadId !== applicationThreadId ||
          replay.expectedThreadRevision !== operation.expectedThreadRevision ||
          replay.expectedDraftRevision !== operation.expectedDraftRevision ||
          JSON.stringify(replay.target) !== JSON.stringify(operation.steerTarget)
        ) {
          throw new DomainError(
            "conflict",
            "The delivery mutation ID was reused with different input.",
          );
        }
        if (replay.state === "accepted") {
          return {
            status: "delivery_accepted",
            operationId: replay.applicationOperationId,
            resolvedDeliveryMode: "steer",
            threadRevision: this.input.inventory.getThread(
              scope,
              applicationThreadId,
            ).thread.revision,
            draft: clearedDeliveryDraft(
              replay.expectedDraftRevision + 1,
              replay.createdAt,
            ),
          };
        }
        // Version 58 moves all new composer Steers into queued_inputs. A
        // pre-upgrade draft-source receipt may still be prepared, uncertain,
        // or awaiting provider materialization, so resume that durable record
        // through its original boundary instead of creating a second intent.
        return this.#steer(scope, applicationThreadId, operation);
      }
    }
    const queuedReplay = this.input.queue.findComposerDeliveryReplay(
      scope,
      applicationThreadId,
      {
        mutationId: operation.mutationId,
        ...(operation.voiceRecording ? { voiceRecording: true as const } : {}),
        requestedDeliveryMode: operation.mode,
        ...(operation.mode === "steer"
          ? { requestedSteerTarget: operation.steerTarget }
          : {}),
        expectedThreadRevision: operation.expectedThreadRevision,
        expectedDraftRevision: operation.expectedDraftRevision,
      },
    );
    if (queuedReplay) {
      return {
        status: "delivery_queued",
        queuedInputId: queuedReplay.id,
        resolvedDeliveryMode: queuedReplay.resolvedDeliveryMode,
        threadRevision: this.input.inventory.getThread(
          scope,
          applicationThreadId,
        ).thread.revision,
        draft: clearedDeliveryDraft(
          queuedReplay.requestedDraftRevision! + 1,
          queuedReplay.createdAt,
        ),
      };
    }
    const target = this.input.bindings.getTarget(scope, applicationThreadId);
    const inventory = this.input.inventory.getThread(
      scope,
      applicationThreadId,
    );
    if (
      inventory.thread.availability !== "available" ||
      inventory.inventory.inventoryState === "archived" ||
      inventory.inventory.inventoryState === "snoozed"
    ) {
      throw new DomainError(
        "invalid_transition",
        "Input cannot be delivered in the current thread state.",
      );
    }
    if (operation.expectedDeliveryPreferenceRevision !== undefined &&
        this.input.inventory.getDeliveryPreference(scope, applicationThreadId).revision !== operation.expectedDeliveryPreferenceRevision) {
      throw new DomainError("conflict", "The thread delivery preference changed. Review the current mode before sending.");
    }
    if (target.backingState === "unbound") {
      return this.#firstSend(scope, applicationThreadId, operation);
    }
    if (target.backingState !== "bound") {
      throw new DomainError(
        "invalid_transition",
        "The thread is already being created or requires recovery.",
      );
    }
    let draft!: ReturnType<InventoryRepository["getDraft"]>;
    let resolvedDeliveryMode!: "submit" | "steer" | "queue";
    let resolvedSteerTarget: SteerTarget | undefined;
    const deliverStart = Date.now();
    const runtime = await this.#acquireActiveWorkspaceRuntime(
      scope,
      applicationThreadId,
    );
    // TEMPORARY DIAGNOSTIC (SEDES_DEBUG_DELIVERY): deliver path timings.
    const debugDelivery = process.env.SEDES_DEBUG_DELIVERY
      ? (step: string, since: number) =>
          console.error(
            `[delivery] thread=${applicationThreadId} step=${step} ms=${Date.now() - since}`,
          )
      : undefined;
    debugDelivery?.("runtimes.acquire", deliverStart);
    try {
      const observed = this.input.actors.observeInputRuntime(scope, applicationThreadId);
      if (!observed?.authoritative || !directInputRuntimeReady(observed)) {
        throw new DomainError(
          "invalid_transition",
          "Input cannot be delivered while the thread state is transitional or uncertain.",
        );
      }
      const controls = runtime.hub.retainedControls;
      const backend = observed.backendCapabilities;
      const currentSteerTarget = runningSteerTarget(observed);
      if (
        operation.mode === "steer" &&
        backend.deliveryModes.includes("steer") &&
        operation.steerTarget?.kind !== backend.steerTarget
      ) {
        throw new DomainError(
          "invalid_transition",
          "The requested steering target is not supported by this backend.",
        );
      }
      const paused = this.#pauses.isHeld(scope, applicationThreadId);
      if (paused) {
        // A background admission, including a voice handoff, can only join
        // the backlog. Only an explicit resume_queue can release the pause.
        resolvedDeliveryMode = "queue";
      } else if (observed.settled) {
        resolvedDeliveryMode = "submit";
      } else if (operation.mode === "queue") {
        resolvedDeliveryMode = "queue";
      } else if (
        operation.mode === "steer" &&
        JSON.stringify(operation.steerTarget) !== JSON.stringify(currentSteerTarget)
      ) {
        // A turn-targeted Steer may fall back to ordinary queue work, but
        // must never drift into a replacement turn.
        resolvedDeliveryMode = "queue";
      } else if (currentSteerTarget && (operation.mode === "steer" ||
          !new QueuedInputRepository(this.input.bindings.database).hasSteerBlockingInput(scope, applicationThreadId))) {
        // A Send racing a turn start can choose Queue here. An explicit Steer
        // must still reach transactional validation and keep its draft on refusal.
        resolvedDeliveryMode = "steer";
        resolvedSteerTarget = currentSteerTarget;
      } else {
        resolvedDeliveryMode = "queue";
      }
      if (this.input.operations.hasPendingMaterializationDraftSteer(scope, applicationThreadId)) {
        throw new DomainError(
          "invalid_transition",
          "Wait for the previous steering input to appear before delivering more input.",
        );
      }
      // The actor owns the live target. Controls can still describe the
      // previous idle turn. Mutation admission already checked recovery.
      const projectedDelivery = controls?.capabilities.deliveryModes.find(
        ({ id }) => id === (paused && observed.settled ? "submit" : resolvedDeliveryMode),
      );
      const inputReady = resolvedDeliveryMode === "steer"
        ? controls?.capabilities.interactionMode === "interactive" &&
          initialThreadSettingsReady({ settingDescriptors: controls.capabilities.settings, settings: controls.settings })
        : projectedDelivery?.available;
      if (!inputReady) {
        throw new DomainError(
          "invalid_transition",
          projectedDelivery?.unavailableReason?.text ??
            "Input cannot be delivered in the current thread state.",
        );
      }
      draft = this.input.inventory.getDraft(scope, applicationThreadId);
      if (
        draft.revision !== operation.expectedDraftRevision ||
        !hasDeliverableComposerInput(draft)
      ) {
        throw new DomainError(
          "draft_revision_conflict",
          "The composer changed or is empty.",
        );
      }
    } finally {
      runtime.release();
    }
    const enqueueStart = Date.now();
    const sourceFence = {
      kind: "composer" as const,
      ...(operation.voiceRecording ? { voiceRecording: true as const } : {}),
      ...(operation.expectedDeliveryPreferenceRevision !== undefined
        ? {expectedDeliveryPreferenceRevision: operation.expectedDeliveryPreferenceRevision} : {}),
      expectedThreadRevision: operation.expectedThreadRevision,
      expectedDraftRevision: operation.expectedDraftRevision,
    };
    const composerSource =
      resolvedDeliveryMode === "steer"
        ? ({
            ...sourceFence,
            requestedDeliveryMode: operation.mode as "submit" | "steer",
            ...(operation.mode === "steer"
              ? { requestedSteerTarget: operation.steerTarget! }
              : {}),
            resolvedDeliveryMode,
            resolvedSteerTarget: resolvedSteerTarget!,
          } as const)
        : operation.mode === "steer"
          ? ({
              ...sourceFence,
              requestedDeliveryMode: "steer",
              requestedSteerTarget: operation.steerTarget!,
              resolvedDeliveryMode,
            } as const)
          : ({
              ...sourceFence,
              requestedDeliveryMode: operation.mode,
              resolvedDeliveryMode,
            } as const);
    const queued = await this.input.queue.enqueue(scope, applicationThreadId, {
      mutationId: operation.mutationId,
      ...(operation.origin ? { origin: operation.origin } : {}),
      text: draft.text,
      ...(draft.selectedSkillId === null
        ? {}
        : { selectedSkillId: draft.selectedSkillId }),
      contextExcerpts: draft.contextExcerpts,
      attachmentIds: draft.attachments.map(({ id }) => id),
      taskReferences: draft.taskReferences,
      source: composerSource,
      now: this.#now(),
    });
    debugDelivery?.("queue.enqueue+dispatch", enqueueStart);
    // The durable queue owns dispatch from here and the receipt is already
    // authoritative, so return it immediately. The lightweight application
    // overlay publication runs in the background and never rebuilds transcript
    // history. A publication failure is reported, never thrown: the caller
    // would strand its composer text even though the input was accepted.
    const publishStart = Date.now();
    this.#ownDetachedPublication(async () => {
      try {
        await this.#publishThreadSnapshot(scope, applicationThreadId);
        await this.#changed(scope, applicationThreadId);
        debugDelivery?.(
          "publishThreadSnapshot+changed(background)",
          publishStart,
        );
      } catch (error) {
        debugDelivery?.(
          "publishThreadSnapshot FAILED(background)",
          publishStart,
        );
        throw error;
      }
    });
    return {
      status: "delivery_queued",
      queuedInputId: queued.item.id,
      resolvedDeliveryMode: queued.item.resolvedDeliveryMode,
      threadRevision: this.input.inventory.getThread(scope, applicationThreadId)
        .thread.revision,
      draft: clearedDeliveryDraft(
        operation.expectedDraftRevision + 1,
        queued.item.createdAt,
      ),
    };
  }

  async #firstSend(
    scope: RequestScope,
    applicationThreadId: string,
    operation: Extract<
      ThreadApplicationOperation,
      { readonly kind: "deliver" }
    >,
    publish = true,
  ): Promise<ThreadDeliveryMutationResult> {
    const result = await this.input.lifecycle.startFirstSend(
      scope,
      applicationThreadId,
      operation,
    );
    if (result.status === "recovery_required") {
      return {
        status: "recovery_required",
        retryable: result.retryable,
        draft: authoritativeDeliveryDraft(
          this.input.inventory.getDraft(scope, applicationThreadId),
        ),
      };
    }
    // A provisionally bound first send can return the consumed composer
    // input as a durable, unsent queue row. Replay that same receipt.
    const unsent = result.status === "aborted" && result.attempt.provisionalBackendConversationId
      ? this.input.queue.findAdmittedInput(scope, applicationThreadId, operation.mutationId) : undefined;
    if (publish) {
      this.#ownDetachedPublication(async () => {
        await this.#publishThreadSnapshot(scope, applicationThreadId);
        await this.#changed(scope, applicationThreadId);
      });
    }
    if (result.status === "aborted" && !unsent) {
      if (result.settingsRejection) throw new DomainError("invalid_transition", result.settingsRejection);
      return { status: "aborted" };
    }
    return {
      ...(unsent ? { status: "delivery_queued" as const, queuedInputId: unsent.id }
        : { status: "delivery_accepted" as const, operationId: operation.mutationId }),
      resolvedDeliveryMode: "submit",
      threadRevision: this.input.inventory.getThread(scope, applicationThreadId)
        .thread.revision,
      draft: clearedDeliveryDraft(
        operation.expectedDraftRevision + 1,
        unsent?.createdAt ?? this.#now(),
      ),
    };
  }

  #expireInterrupts(scope: RequestScope, now: number, applicationThreadId?: string): void {
    const affected = this.input.operations.expireInterrupts(scope, now, applicationThreadId);
    for (const threadId of affected) {
      this.#ownDetachedPublication(() => this.#publishThreadSnapshot(scope, threadId));
      void this.#changed(scope, threadId).catch(() => undefined);
      void this.input.queue.onAuthoritativeSettled(scope, threadId).catch(() => undefined);
    }
  }

  #interruptUnconfirmed(scope: RequestScope, operationId: string): ThreadApplicationMutationResult {
    const receipt = this.input.operations.findInterrupt(scope, operationId);
    return { status: "recovery_required", retryable: false,
      diagnostic: receipt?.failureDiagnostic ?? "Stop expired before it could be sent. You may issue a new Stop." };
  }

  async #interrupt(
    scope: RequestScope,
    applicationThreadId: string,
    operation: Extract<ThreadApplicationOperation, { readonly kind: "interrupt" }>,
  ): Promise<ThreadApplicationMutationResult> {
    // Scope is resolved before creating a receipt or touching existing control.
    this.input.inventory.getThread(scope, applicationThreadId);
    let receipt = this.input.operations.findInterrupt(scope, operation.operationId);
    if (receipt && receipt.threadId !== applicationThreadId) {
      throw new DomainError("conflict", "The operation ID is already used by another thread.");
    }
    if (receipt?.state === "accepted") return { status: "accepted", operationId: receipt.applicationOperationId };
    if (receipt?.state === "failed_unknown") return this.#interruptUnconfirmed(scope, operation.operationId);
    receipt ??= this.input.operations.database.transaction(() => {
      const prepared = this.input.operations.prepareInterrupt(scope, applicationThreadId, {
        operationId: operation.operationId, now: this.#now(),
      });
      this.#pauses.hold(scope, applicationThreadId, operation.operationId);
      return prepared;
    }).immediate();
    const deadlineAt = receipt.deadlineAt;
    if (deadlineAt <= this.#now()) {
      this.#expireInterrupts(scope, this.#now(), applicationThreadId);
      return this.#interruptUnconfirmed(scope, operation.operationId);
    }
    const retryCancelled = this.input.cancelAutomaticModelRetry?.(scope, applicationThreadId) === true;
    if (retryCancelled && receipt.state === "prepared") {
      const observed = this.input.actors.observeInputRuntime(scope, applicationThreadId);
      // Cancelling a scheduled follow-up is a complete Stop when the provider
      // has no active work. An active turn still follows the native Stop path.
      if (!observed || (observed.authoritative && observed.settled &&
          (observed.runState === "idle" || observed.runState === "failed"))) {
        const accepted = this.input.operations.database.transaction(() => {
          this.#pauses.releaseTimerOnlyStop(scope, applicationThreadId, operation.operationId);
          this.input.operations.markInterruptStarted(scope, operation.operationId);
          return this.input.operations.acceptInterrupt(scope, operation.operationId);
        })();
        if (accepted.state !== "accepted") return this.#interruptUnconfirmed(scope, operation.operationId);
        try {
          await this.#publishThreadSnapshot(scope, applicationThreadId);
          await this.#changed(scope, applicationThreadId);
        }
        catch (error) { this.#reportPublicationError(error); }
        return { status: "accepted", operationId: accepted.applicationOperationId };
      }
    }
    const key = operationKey(scope, operation.operationId);
    let deadline = this.#interruptDeadlines.get(key);
    if (!deadline) {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        this.#expireInterrupts(scope, Math.max(this.#now(), deadlineAt), applicationThreadId);
        controller.abort();
        this.#interruptDeadlines.delete(key);
        void this.#changed(scope, applicationThreadId).catch(() => undefined);
        void this.input.queue.onAuthoritativeSettled(scope, applicationThreadId).catch(() => undefined);
      }, Math.max(1, deadlineAt - this.#now()));
      timer.unref?.();
      deadline = { controller, timer };
      this.#interruptDeadlines.set(key, deadline);
    }
    const signal = deadline.controller.signal;
    const currentBudget = () => !signal.aborted && this.#now() < deadlineAt;
    const finishDeadline = () => {
      if (this.#interruptDeadlines.get(key) !== deadline) return;
      clearTimeout(deadline.timer);
      this.#interruptDeadlines.delete(key);
    };
    const rejectProvenNotApplied = () => {
      // Even a prepared Stop can have prevented dispatch. Deleting its
      // receipt releases only this Stop's hold in the same transaction.
      this.input.operations.rejectInterruptProvenNotApplied(scope, operation.operationId);
      finishDeadline();
      this.#publishDirectAdmission(scope, applicationThreadId, false);
      void this.input.queue.onAuthoritativeSettled(scope, applicationThreadId).catch(() => undefined);
    };
    const withinBudget = <T>(work: Promise<T>): Promise<T> => new Promise((resolve, reject) => {
      const aborted = () => reject(new Error("conversation_stop_deadline_reached"));
      signal.addEventListener("abort", aborted, { once: true });
      void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
      if (!currentBudget()) aborted();
    });
    const dispatch = async (): Promise<ThreadApplicationMutationResult> => {
      if (!currentBudget()) return this.#interruptUnconfirmed(scope, operation.operationId);
      const current = this.input.operations.findInterrupt(scope, operation.operationId);
      if (!current || current.state === "failed_unknown") return this.#interruptUnconfirmed(scope, operation.operationId);
      if (current.state === "accepted") return { status: "accepted", operationId: current.applicationOperationId };
      const lease = this.input.runtimes.acquireExistingControl(scope, applicationThreadId);
      if (!lease) {
        if (current.state === "prepared") {
          rejectProvenNotApplied();
          throw new DomainError("invalid_transition", "The existing conversation control is unavailable. Reconnect the thread and try Stop again.");
        }
        return { status: "recovery_required", retryable: true };
      }
      const input = { applicationOperationId: current.applicationOperationId, deadlineAt, signal };
      try {
        if (current.state === "uncertain") {
          // Recovery is read-only. Proven nonapplication fails this invocation;
          // the established refusal policy may admit a later explicit request,
          // but never retries or retargets inside this operation.
          const outcome = await withinBudget(lease.control.reconcileInterrupt(input));
          if (!currentBudget()) return this.#interruptUnconfirmed(scope, operation.operationId);
          if (outcome.outcome === "unknown") return { status: "recovery_required", retryable: true };
          if (outcome.outcome === "not_applied") {
            rejectProvenNotApplied();
            throw new DomainError("invalid_transition", "The previous Stop was not applied. Issue a new Stop to target current work.");
          }
        } else {
          if (!currentBudget()) return this.#interruptUnconfirmed(scope, operation.operationId);
          await withinBudget(lease.control.interrupt(input, () => {
            if (!currentBudget()) {
              throw new BackendError({ category: "unavailable", retryable: false, crossedSubmissionBoundary: false,
                safeMessage: "The conversation Stop budget expired before dispatch." });
            }
            this.input.operations.markInterruptStarted(scope, operation.operationId);
          }));
        }
        if (!currentBudget()) return this.#interruptUnconfirmed(scope, operation.operationId);
        const accepted = this.input.operations.acceptInterrupt(scope, operation.operationId);
        if (accepted.state !== "accepted") return this.#interruptUnconfirmed(scope, operation.operationId);
        // Settlement can race the native acknowledgement. Refresh any
        // recovery controls captured while Stop still appeared uncertain.
        if (this.#pauses.isHeld(scope, applicationThreadId)) this.#publishDirectAdmission(scope, applicationThreadId, false);
        // The native ACK is authoritative independently of optional Goal work
        // or browser publication. Neither can turn a successful Stop unknown.
        try {
          const changed = await withinBudget(this.#afterInterruptAccepted(scope, applicationThreadId, lease.control));
          if (changed && currentBudget()) void this.input.publishThreadSnapshot(scope, applicationThreadId).catch(() => undefined);
        } catch { /* Best-effort feature lifecycle within the original budget. */ }
        finishDeadline();
        void this.input.queue.onAuthoritativeSettled(scope, applicationThreadId).catch(() => undefined);
        void this.#changed(scope, applicationThreadId).catch(() => undefined);
        return { status: "accepted", operationId: accepted.applicationOperationId };
      } catch (error) {
        if (currentBudget() && error instanceof BackendError && !error.crossedSubmissionBoundary) {
          rejectProvenNotApplied();
          throw error;
        }
        if (error instanceof DomainError) throw error;
        return currentBudget() ? { status: "recovery_required", retryable: true } : this.#interruptUnconfirmed(scope, operation.operationId);
      } finally { lease.release(); }
    };
    try {
      return await withinBudget(dispatch());
    } catch (error) {
      const accepted = this.input.operations.findInterrupt(scope, operation.operationId);
      if (accepted?.state === "accepted") return { status: "accepted", operationId: accepted.applicationOperationId };
      if (!currentBudget()) return this.#interruptUnconfirmed(scope, operation.operationId);
      throw error;
    }
  }

  async #afterInterruptAccepted(
    scope: RequestScope,
    applicationThreadId: string,
    actor: ProviderFeatureMutationActor,
  ): Promise<boolean> {
    const aggregate = this.input.inventory.getThread(
      scope,
      applicationThreadId,
    );
    const provider = this.input.actionPersistence.get(
      aggregate.thread.backendInstanceId,
    );
    if (!provider) return false;
    try {
      return await provider.afterInterruptAccepted(actor);
    } catch {
      // Best-effort only — Stop remains the interrupt outcome.
      return false;
    }
  }

  async #steer(
    scope: RequestScope,
    applicationThreadId: string,
    operation: Extract<
      ThreadApplicationOperation,
      { readonly kind: "deliver" }
    >,
  ): Promise<ThreadDeliveryMutationResult> {
    // Legacy exact-turn durable-recovery path only; conversation targets did
    // not exist for these draft receipts. New composer Steers are admitted as
    // exact-target queued inputs in #deliver above.
    const draft = this.input.inventory.getDraft(scope, applicationThreadId);
    let receipt = this.input.operations.prepareSteer(
      scope,
      applicationThreadId,
      {
        mutationId: operation.mutationId,
        text: draft.text,
        ...(draft.selectedSkillId === null
          ? {}
          : { selectedSkillId: draft.selectedSkillId }),
        contextExcerpts: draft.contextExcerpts,
        attachmentIds: draft.attachments.map(({ id }) => id),
        taskReferences: draft.taskReferences,
        expectedThreadRevision: operation.expectedThreadRevision,
        expectedDraftRevision: operation.expectedDraftRevision,
        now: this.#now(),
      },
    );
    if (receipt.state === "accepted") {
      return {
        status: "delivery_accepted",
        operationId: receipt.applicationOperationId,
        resolvedDeliveryMode: "steer",
        threadRevision: this.input.inventory.getThread(
          scope,
          applicationThreadId,
        ).thread.revision,
        draft: clearedDeliveryDraft(
          receipt.expectedDraftRevision + 1,
          receipt.createdAt,
        ),
      };
    }
    if (receipt.state === "failed_unknown") {
      throw new DomainError("invalid_transition", receipt.failureDiagnostic!);
    }
    if (receipt.state === "uncertain" || receipt.state === "dispatched") {
      return this.#reconcileSteer(scope, operation.mutationId);
    }
    if (receipt.state === "pending_materialization") {
      return this.#pendingDraftSteer(scope, applicationThreadId, receipt.applicationOperationId);
    }
    let runtime;
    try {
      runtime = await this.#acquireActiveWorkspaceRuntime(scope, applicationThreadId);
    } catch (error) {
      this.input.operations.rejectSteerBeforeAcceptance(
        scope,
        operation.mutationId,
      );
      throw error;
    }
    let acceptedAt: number | undefined;
    let followUpOwnsRuntime = false;
    try {
      const timeline = runtime.actor.timeline;
      const projectedSteer =
        runtime.hub.retainedControls?.capabilities.deliveryModes.find(
          ({ id }) => id === "steer",
        );
      if (
        !projectedSteer?.available ||
        timeline.runState !== "running" ||
        !timeline.activeTurnId
      ) {
        this.input.operations.rejectSteerBeforeAcceptance(
          scope,
          operation.mutationId,
        );
        throw new DomainError(
          "invalid_transition",
          projectedSteer?.unavailableReason?.text ??
            "The targeted turn is no longer active.",
        );
      }
      let attachmentDelivery;
      try {
        attachmentDelivery = await runtime.actor.materializeAttachments(
          receipt.attachments,
        );
      } catch (error) {
        this.input.operations.rejectSteerBeforeAcceptance(
          scope,
          operation.mutationId,
        );
        throw error;
      }
      const startedReceipt = this.input.operations.markSteerSubmissionStarted(
        scope,
        operation.mutationId,
        { kind: "turn", turnId: timeline.activeTurnId },
      );
      if (startedReceipt.source !== "draft") {
        throw new Error("draft_steer_receipt_source_mismatch");
      }
      receipt = startedReceipt;
      const accepted = await runtime.actor.steer({
        applicationOperationId: receipt.applicationOperationId,
        mutationId: receipt.mutationId,
        reconciliationToken: receipt.reconciliationToken,
        target: receipt.target!,
        text: draft.text,
        ...(hasInlineThreadReferenceBody(draft.text) ? { hasThreadReferenceBody: true } : {}),
        ...(receipt.selectedSkillId === null
          ? {}
          : { selectedSkillId: receipt.selectedSkillId }),
        contextExcerpts: receipt.contextExcerpts,
        attachments: attachmentDelivery.attachments,
        ...(attachmentDelivery.attachments.length > 0
          ? {
              attachmentBytes: attachmentDelivery.canonicalBytes,
              attachmentEvidence: attachmentDelivery.canonicalEvidence,
            }
          : {}),
        taskContexts: receipt.taskContexts,
      });
      if (
        accepted.reconciliationToken !== receipt.reconciliationToken ||
        accepted.completionCorrelation !== receipt.applicationOperationId
      ) {
        return this.#deliveryRecovery(scope, applicationThreadId, false);
      }
      const acceptedAtNow = this.#now();
      if (accepted.status === "dispatched") {
        // This legacy path only submits exact-turn Steers. Host-only dispatch
        // is implemented for conversation targets and cannot prove acceptance.
        return this.#deliveryRecovery(scope, applicationThreadId, false);
      }
      if (accepted.status === "pending_materialization") {
        this.input.operations.markSteerInFlight(
          scope,
          operation.mutationId,
          acceptedAtNow,
          accepted.status,
        );
        this.#ownDetachedPublication(async () => {
          await this.#publishThreadSnapshot(scope, applicationThreadId);
          await this.#changed(scope, applicationThreadId);
        });
        return this.#pendingDraftSteer(scope, applicationThreadId, receipt.applicationOperationId);
      }
      acceptedAt = acceptedAtNow;
      this.input.operations.database.transaction(() => {
        this.input.operations.acceptSteer(
          scope,
          operation.mutationId,
          acceptedAtNow,
        );
        this.input.completions.recordAccepted(scope, applicationThreadId, {
          operationId: receipt.applicationOperationId,
          acceptedAt: acceptedAtNow,
          backendCorrelation: accepted.completionCorrelation,
          attachmentIds: receipt.attachments.map(({ id }) => id),
        });
      })();
      followUpOwnsRuntime = true;
      this.#ownDetachedPublication(async () => {
        const failures: unknown[] = [];
        try {
          await runtime.actor.replayAuthoritativeCompletions();
        } catch (error) {
          failures.push(error);
        }
        try {
          await this.#publishThreadSnapshot(scope, applicationThreadId);
          await this.#changed(scope, applicationThreadId);
        } catch (error) {
          failures.push(error);
        } finally {
          runtime.release();
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) {
          throw new AggregateError(
            failures,
            "Accepted steer follow-up did not finish cleanly.",
          );
        }
      });
    } catch (error) {
      if (error instanceof BackendError && !error.crossedSubmissionBoundary) {
        this.input.operations.rejectSteerBeforeAcceptance(
          scope,
          operation.mutationId,
        );
        throw error;
      }
      return this.#deliveryRecovery(scope, applicationThreadId, false);
    } finally {
      if (!followUpOwnsRuntime) runtime.release();
    }
    if (acceptedAt === undefined) throw new Error("steer_accept_time_missing");
    return {
      status: "delivery_accepted",
      operationId: operation.mutationId,
      resolvedDeliveryMode: "steer",
      threadRevision: this.input.inventory.getThread(scope, applicationThreadId)
        .thread.revision,
      draft: clearedDeliveryDraft(
        operation.expectedDraftRevision + 1,
        acceptedAt,
      ),
    };
  }

  #pendingDraftSteer(scope: RequestScope, threadId: string, operationId: string): ThreadDeliveryMutationResult {
    return {
      status: "delivery_pending_materialization",
      operationId,
      resolvedDeliveryMode: "steer",
      threadRevision: this.input.inventory.getThread(scope, threadId).thread.revision,
      draft: authoritativeDeliveryDraft(this.input.inventory.getDraft(scope, threadId)),
    };
  }

  async #reconcileSteer(
    scope: RequestScope,
    mutationId: string,
    afterRestart = false,
  ): Promise<ThreadDeliveryMutationResult> {
    const receipt = this.input.operations.getSteer(scope, mutationId);
    if (receipt.source !== "draft") {
      throw new Error("draft_steer_receipt_source_mismatch");
    }
    let reconciliation;
    try {
      reconciliation = await this.input.queueGateway.reconcileSubmission(
        scope,
        receipt.threadId,
        {
          applicationOperationId: receipt.applicationOperationId,
          reconciliationToken: receipt.reconciliationToken,
          ...(receipt.attachments.length > 0
            ? { attachments: receipt.attachments }
            : {}),
          ...(receipt.target ? { steerTarget: receipt.target } : {}),
        },
      );
    } catch {
      if (!afterRestart) return this.#deliveryRecovery(scope, receipt.threadId, false);
      reconciliation = { status: "unresolved" } as const;
    }
    if (reconciliation.status === "pending_materialization") {
      if (receipt.state !== "pending_materialization") {
        this.input.operations.markSteerInFlight(scope, mutationId, this.#now(), reconciliation.status);
        await this.#publishThreadSnapshot(scope, receipt.threadId);
        await this.#changed(scope, receipt.threadId);
      }
      return this.#pendingDraftSteer(scope, receipt.threadId, receipt.applicationOperationId);
    }
    if (reconciliation.status === "unresolved" || reconciliation.status === "dispatched") {
      if (receipt.state === "pending_materialization") {
        if (afterRestart && receipt.target?.kind === "conversation") {
          this.input.operations.markSteerMaterializationUncertain(scope, mutationId, this.#now());
          await this.#publishThreadSnapshot(scope, receipt.threadId);
          await this.#changed(scope, receipt.threadId);
        } else {
          return this.#pendingDraftSteer(scope, receipt.threadId, receipt.applicationOperationId);
        }
      }
      return this.#deliveryRecovery(scope, receipt.threadId, false);
    }
    if (reconciliation.status === "failed_unknown") {
      if (receipt.target?.kind !== "conversation") {
        return this.#deliveryRecovery(scope, receipt.threadId, false);
      }
      const diagnostic = `Delivery outcome is unknown; the backend may already have received this input. Nothing was resent. Review the preserved draft before sending again. ${reconciliation.diagnostic.text}`.slice(0, 500);
      this.input.operations.failSteerUnknown(scope, mutationId, diagnostic, this.#now());
      await this.#publishThreadSnapshot(scope, receipt.threadId);
      await this.#changed(scope, receipt.threadId);
      throw new DomainError("invalid_transition", diagnostic);
    }
    if (reconciliation.status === "not_accepted") {
      if (receipt.state === "pending_materialization") {
        this.input.operations.rejectPendingMaterializationSteer(
          scope,
          mutationId,
          this.#now(),
        );
        await this.#publishThreadSnapshot(scope, receipt.threadId);
        await this.#changed(scope, receipt.threadId);
      } else {
        this.input.operations.rejectSteerBeforeAcceptance(scope, mutationId);
      }
      return this.#deliveryRecovery(
        scope,
        receipt.threadId,
        reconciliation.retryable,
      );
    }
    const acceptedAt = this.#now();
    this.input.operations.database.transaction(() => {
      this.input.operations.acceptSteer(scope, mutationId, acceptedAt);
      this.input.completions.recordAccepted(scope, receipt.threadId, {
        operationId: receipt.applicationOperationId,
        acceptedAt,
        backendCorrelation: receipt.applicationOperationId,
        attachmentIds: receipt.attachments.map(({ id }) => id),
      });
      if (reconciliation.completionIdentity && reconciliation.backendTurn) {
        this.input.completions.observeCompletion(
          scope,
          receipt.threadId,
          receipt.applicationOperationId,
          {
            completionIdentity: reconciliation.completionIdentity,
            observedAt: acceptedAt,
            createAttention: true,
          },
        );
      }
    })();
    await this.#changed(scope, receipt.threadId);
    return {
      status: "delivery_accepted",
      operationId: receipt.applicationOperationId,
      resolvedDeliveryMode: "steer",
      threadRevision: this.input.inventory.getThread(scope, receipt.threadId)
        .thread.revision,
      draft: clearedDeliveryDraft(
        receipt.expectedDraftRevision + 1,
        acceptedAt,
      ),
    };
  }

  #deliveryRecovery(
    scope: RequestScope,
    applicationThreadId: string,
    retryable: boolean,
  ): ThreadDeliveryMutationResult {
    return {
      status: "recovery_required",
      retryable,
      draft: authoritativeDeliveryDraft(
        this.input.inventory.getDraft(scope, applicationThreadId),
      ),
    };
  }

  async #perform(
    scope: RequestScope,
    applicationThreadId: string,
    request: PerformRequest | RenameRequest,
    assertRenameAdmission?: () => void,
  ): Promise<ThreadApplicationMutationResult> {
    if (request.kind === "perform" && request.operation.action === "perform_provider_feature") {
      return this.#performProviderFeature(scope, applicationThreadId, {
        ...request,
        operation: request.operation,
      });
    }
    const aggregate = this.input.inventory.getThread(scope, applicationThreadId);
    const operation: BackendActionRequest = request.kind === "rename" ? {
      mutationId: request.mutationId,
      // Native receipts record the observed revision, including for recovery.
      // A title write is independent of that revision.
      expectedThreadRevision: aggregate.thread.revision,
      operation: { action: "rename", title: request.title },
    } : request;
    const priorReceipt = this.input.operations.findBackendAction(
      scope,
      operation.mutationId,
    );
    if (priorReceipt) {
      const replay = this.input.operations.prepareBackendAction(
        scope,
        applicationThreadId,
        {
          mutationId: operation.mutationId,
          expectedThreadRevision: operation.expectedThreadRevision,
          ...(operation.expectedSettingsRevision === undefined
            ? {}
            : {
                expectedSettingsRevision: operation.expectedSettingsRevision,
              }),
          operation: operation.operation,
          now: this.#now(),
        },
      );
      if (replay.state === "accepted") {
        return {
          status: "accepted",
          operationId: replay.applicationOperationId,
        };
      }
    }
    if (
      aggregate.thread.availability !== "available" ||
      aggregate.inventory.inventoryState === "archived"
    ) {
      throw new DomainError(
        "invalid_transition",
        "The requested action is unavailable in the current thread state.",
      );
    }
    const provider = this.input.actionPersistence.get(
      aggregate.thread.backendInstanceId,
    );
    if (
      operation.operation.action === "set_setting" &&
      (aggregate.thread.backingState === "unbound" ||
        provider?.isLocalOperation?.(operation.operation) === true)
    ) {
      if (
        (aggregate.thread.backingState !== "unbound" &&
          aggregate.thread.backingState !== "bound") ||
        this.input.operations.findUncertainThreadOperation(
          scope,
          applicationThreadId,
        ) !== undefined ||
        this.#hasActiveQueuedInput(scope, applicationThreadId)
      ) {
        throw new DomainError(
          "invalid_transition",
          "The setting cannot change while the thread has active durable work.",
        );
      }
      if (aggregate.thread.backingState === "bound") {
        const runtime = await this.#acquireActiveWorkspaceRuntime(
          scope,
          applicationThreadId,
        );
        try {
          if (
            runtime.actor.timeline.runState !== "idle" &&
            runtime.actor.timeline.runState !== "failed"
          ) {
            throw new DomainError(
              "invalid_transition",
              "The setting cannot change while a turn is active.",
            );
          }
        } finally {
          runtime.release();
        }
      }
      if (!provider) {
        throw new DomainError(
          "invalid_transition",
          "The backend setting persistence provider is unavailable.",
        );
      }
      if (operation.expectedSettingsRevision === undefined) {
        throw new DomainError(
          "invalid_transition",
          "The setting mutation requires an expected settings revision.",
        );
      }
      const expectedSettingsRevision = operation.expectedSettingsRevision;
      validateStagedSetting(
        await this.input.presentation.read(scope, applicationThreadId),
        operation.operation,
      );
      const receipt = this.input.operations.prepareBackendAction(
        scope,
        applicationThreadId,
        {
          mutationId: operation.mutationId,
          expectedThreadRevision: operation.expectedThreadRevision,
          expectedSettingsRevision,
          operation: operation.operation,
          now: this.#now(),
        },
      );
      if (receipt.state === "accepted") {
        return {
          status: "accepted",
          operationId: receipt.applicationOperationId,
        };
      }
      if (
        receipt.state !== "prepared" ||
        aggregate.thread.revision !== operation.expectedThreadRevision
      ) {
        if (receipt.state === "prepared") {
          this.input.operations.rejectBackendActionProvenNotApplied(
            scope,
            operation.mutationId,
          );
        }
        throw new DomainError(
          "conflict",
          "The thread changed in another client.",
        );
      }
      try {
        this.input.operations.database.transaction(() => {
          provider.persistAccepted(scope, applicationThreadId, {
            mutationId: operation.mutationId,
            expectedThreadRevision: operation.expectedThreadRevision,
            settingsGuard: {
              kind: "staged",
              expectedRevision: expectedSettingsRevision,
            },
            operation: operation.operation,
            now: this.#now(),
          });
          this.input.operations.acceptBackendAction(
            scope,
            operation.mutationId,
          );
        })();
      } catch (error) {
        this.input.operations.rejectBackendActionProvenNotApplied(
          scope,
          operation.mutationId,
        );
        throw error;
      }
      await provider.afterPersistAccepted(
        scope,
        applicationThreadId,
        operation.operation,
      );
      await this.#publishThreadSnapshot(scope, applicationThreadId);
      return {
        status: "accepted",
        operationId: receipt.applicationOperationId,
      };
    }
    if (
      operation.operation.action === "rename" &&
      provider?.persistLocalRename !== undefined
    ) {
      if (
        aggregate.thread.backingState !== "unbound" &&
        aggregate.thread.backingState !== "bound"
      ) {
        throw new DomainError(
          "invalid_transition",
          "The thread cannot be renamed while its conversation is being created.",
        );
      }
      const receipt = this.input.operations.prepareBackendAction(
        scope,
        applicationThreadId,
        {
          mutationId: operation.mutationId,
          expectedThreadRevision: operation.expectedThreadRevision,
          operation: operation.operation,
          now: this.#now(),
        },
      );
      if (receipt.state === "accepted") {
        return {
          status: "accepted",
          operationId: receipt.applicationOperationId,
        };
      }
      if (receipt.state !== "prepared") {
        return { status: "recovery_required", retryable: true };
      }
      const persistLocalRename = provider.persistLocalRename.bind(provider);
      const title = operation.operation.title;
      try {
        this.input.operations.database.transaction(() => {
          persistLocalRename(scope, applicationThreadId, {
            title,
            now: this.#now(),
          });
          this.input.operations.acceptBackendAction(
            scope,
            operation.mutationId,
          );
        })();
      } catch (error) {
        this.input.operations.rejectBackendActionProvenNotApplied(
          scope,
          operation.mutationId,
        );
        throw error;
      }
      await this.#publishThreadSnapshot(scope, applicationThreadId);
      await this.#changed(scope, applicationThreadId);
      return {
        status: "accepted",
        operationId: receipt.applicationOperationId,
      };
    }
    if (
      operation.operation.action === "rename" &&
      aggregate.thread.backingState === "unbound"
    ) {
      this.input.inventory.renameThread(scope, applicationThreadId, {
        title: operation.operation.title,
        mutationId: operation.mutationId,
        now: this.#now(),
      });
      await this.#publishThreadSnapshot(scope, applicationThreadId);
      return {
        status: "accepted",
        operationId: operation.mutationId,
      };
    } else {
      const receipt = this.input.operations.prepareBackendAction(
        scope,
        applicationThreadId,
        {
          mutationId: operation.mutationId,
          expectedThreadRevision: operation.expectedThreadRevision,
          ...(operation.expectedSettingsRevision === undefined
            ? {}
            : {
                expectedSettingsRevision: operation.expectedSettingsRevision,
              }),
          operation: operation.operation,
          now: this.#now(),
        },
      );
      if (receipt.state === "accepted") {
        return {
          status: "accepted",
          operationId: receipt.applicationOperationId,
        };
      }
      if (
        operation.operation.action !== "rename" &&
        receipt.state === "prepared" &&
        aggregate.thread.revision !== operation.expectedThreadRevision
      ) {
        this.input.operations.rejectBackendActionProvenNotApplied(
          scope,
          operation.mutationId,
        );
        throw new DomainError(
          "conflict",
          "The thread changed in another client.",
        );
      }
      const runtime = await this.#acquireActiveWorkspaceRuntime(
        scope,
        applicationThreadId,
      );
      let crossedBackendBoundary = receipt.state === "uncertain";
      try {
        const provider = this.input.actionPersistence.get(
          aggregate.thread.backendInstanceId,
        );
        if (!provider) {
          throw new DomainError(
            "invalid_transition",
            "The backend action persistence provider is unavailable.",
          );
        }
        const driverAction = provider.driverAction(
          operation.operation,
          receipt.applicationOperationId,
        );
        if (receipt.state === "uncertain") {
          assertRenameAdmission?.();
          let reconciliation;
          try {
            reconciliation = await runtime.actor.reconcileAction(driverAction);
          } catch {
            return { status: "recovery_required", retryable: true };
          }
          if (reconciliation.outcome === "unknown") {
            return { status: "recovery_required", retryable: true };
          }
          if (reconciliation.outcome === "accepted") {
            const acceptedAt = this.#now();
            try {
              this.input.operations.database.transaction(() => {
                provider.persistAccepted(scope, applicationThreadId, {
                  mutationId: operation.mutationId,
                  expectedThreadRevision: aggregate.thread.revision,
                  settingsGuard: appliedSettings(reconciliation),
                  operation: operation.operation,
                  now: acceptedAt,
                });
                this.input.operations.acceptBackendAction(
                  scope,
                  operation.mutationId,
                );
              })();
              await this.input.publishThreadSnapshot(
                scope,
                applicationThreadId,
              );
              await this.#changed(scope, applicationThreadId);
            } catch {
              return { status: "recovery_required", retryable: true };
            }
            return {
              status: "accepted",
              operationId: receipt.applicationOperationId,
            };
          }
          if (operation.operation.action !== "rename" && aggregate.thread.revision !== receipt.expectedThreadRevision) {
            this.input.operations.rejectBackendActionProvenNotApplied(
              scope,
              operation.mutationId,
            );
            throw new DomainError(
              "conflict",
              "The thread changed before the backend action could be retried.",
            );
          }
        }
        const backendCapabilities = await runtime.actor.backendCapabilities();
        if (!backendCapabilities.actions.includes(driverAction.action)) {
          throw new DomainError(
            "invalid_transition",
            "The backend does not support the requested action.",
          );
        }
        if (
          driverAction.action !== "rename" &&
          runtime.actor.timeline.runState !== "idle" &&
          runtime.actor.timeline.runState !== "failed"
        ) {
          throw new DomainError(
            "invalid_transition",
            "The requested action requires an idle thread.",
          );
        }
        assertRenameAdmission?.();
        this.input.operations.markBackendActionStarted(
          scope,
          operation.mutationId,
        );
        crossedBackendBoundary = true;
        let applied;
        try {
          applied = await runtime.actor.perform(driverAction);
        } catch (error) {
          if (
            error instanceof BackendError &&
            !error.crossedSubmissionBoundary
          ) {
            this.input.operations.rejectBackendActionProvenNotApplied(
              scope,
              operation.mutationId,
            );
            throw error;
          }
          if (error instanceof BackendError && error.lateMutationReconciliation) {
            this.#ownLateBackendActionReconciliation(
              scope,
              applicationThreadId,
              receipt,
              aggregate.thread.backendInstanceId,
              provider,
              error.lateMutationReconciliation,
            );
          }
          return { status: "recovery_required", retryable: true };
        }
        const acceptedAt = this.#now();
        try {
          this.input.operations.database.transaction(() => {
            provider.persistAccepted(scope, applicationThreadId, {
              mutationId: operation.mutationId,
              expectedThreadRevision:
                receipt.state === "uncertain"
                  ? aggregate.thread.revision
                  : operation.expectedThreadRevision,
              settingsGuard: appliedSettings(applied),
              operation: operation.operation,
              now: acceptedAt,
            });
            this.input.operations.acceptBackendAction(
              scope,
              operation.mutationId,
            );
          })();
        } catch {
          return { status: "recovery_required", retryable: true };
        }
        await this.#publishThreadSnapshot(scope, applicationThreadId);
      } catch (error) {
        if (!crossedBackendBoundary) {
          this.input.operations.rejectBackendActionProvenNotApplied(
            scope,
            operation.mutationId,
          );
        }
        throw error;
      } finally {
        runtime.release();
      }
    }
    await this.#changed(scope, applicationThreadId);
    return { status: "accepted", operationId: operation.mutationId };
  }

  #ownLateBackendActionReconciliation(
    scope: RequestScope,
    applicationThreadId: string,
    original: BackendActionOperationRecord,
    backendInstanceId: string,
    provider: ThreadActionPersistenceProvider,
    reconciliation: Promise<BackendMutationReconciliation>,
  ): void {
    this.#ownDetachedPublication(async () => {
      if (this.#closing) {
        void reconciliation.catch(() => undefined);
        return;
      }
      const signal = this.#lateActionClosing.signal;
      let stop!: () => void;
      const closing = new Promise<null>((resolve) => {
        stop = () => resolve(null);
        signal.addEventListener("abort", stop, { once: true });
      });
      let result;
      try {
        result = await Promise.race([reconciliation, closing]);
      } finally {
        signal.removeEventListener("abort", stop);
      }
      // Preserve the durable uncertain receipt for startup recovery. Waiting
      // for provider evidence must not delay the later handle shutdown that
      // cancels its observer, or publish against already-closed resources.
      if (result === null || this.#closing) return;
      const publish = this.input.operations.database.transaction(() => {
        const current = this.input.operations.findBackendAction(scope, original.mutationId);
        if (
          !current || current.state !== "uncertain" ||
          current.threadId !== applicationThreadId ||
          current.applicationOperationId !== original.applicationOperationId ||
          current.operationKind !== original.operationKind ||
          current.expectedThreadRevision !== original.expectedThreadRevision ||
          current.expectedSettingsRevision !== original.expectedSettingsRevision ||
          current.createdAt !== original.createdAt ||
          JSON.stringify(current.operation) !== JSON.stringify(original.operation)
        ) return false;
        const aggregate = this.input.inventory.getThread(scope, applicationThreadId);
        if (aggregate.thread.backendInstanceId !== backendInstanceId) return false;
        if (result.outcome === "accepted") {
          provider.persistAccepted(scope, applicationThreadId, {
            mutationId: original.mutationId,
            expectedThreadRevision: aggregate.thread.revision,
            settingsGuard: appliedSettings(result),
            operation: current.operation,
            now: this.#now(),
          });
          this.input.operations.acceptBackendAction(scope, original.mutationId);
        } else if (result.outcome === "not_applied") {
          this.input.operations.rejectBackendActionProvenNotApplied(scope, original.mutationId);
        }
        return true;
      })();
      if (!publish) return;
      await this.#publishThreadSnapshot(scope, applicationThreadId);
      await this.#changed(scope, applicationThreadId);
    });
  }

  #canQueueBehindRecipientSubmit(scope: RequestScope, threadId: string, operationId: string): boolean {
    const row = this.input.operations.database.prepare(`
      SELECT 1 WHERE (
        EXISTS (SELECT 1 FROM queued_inputs WHERE tenant_id = @tenantId AND owner_principal_id = @principalId
          AND application_thread_id = @threadId AND mutation_id = @operationId AND state = 'dispatching' AND delivery_mode = 'submit')
        OR EXISTS (SELECT 1 FROM submission_completion_observations WHERE tenant_id = @tenantId AND owner_principal_id = @principalId
          AND application_thread_id = @threadId AND operation_id = @operationId AND completion_observed_at IS NULL))
        AND NOT EXISTS (SELECT 1 FROM mutation_receipts WHERE tenant_id = @tenantId AND principal_id = @principalId
          AND thread_id = @threadId AND operation_kind = 'conversation_interrupt' AND result_code IN ('prepared', 'uncertain'))
    `).get({ tenantId: scope.tenantId, principalId: scope.principalId, threadId, operationId });
    return row !== undefined;
  }

  #hasActiveQueuedInput(
    scope: RequestScope,
    applicationThreadId: string,
    allowUndispatchedQueue = false,
  ): boolean {
    const row = this.input.operations.database
      .prepare(
        `
          SELECT 1 AS present
          FROM queued_inputs
          WHERE tenant_id = ? AND owner_principal_id = ?
            AND application_thread_id = ?
            AND state IN ('pending', 'retry_wait', 'dispatching', 'uncertain')
            AND (? = 0 OR state IN ('dispatching', 'uncertain'))
          LIMIT 1
        `,
      )
      .get(scope.tenantId, scope.principalId, applicationThreadId, allowUndispatchedQueue ? 1 : 0) as
      { readonly present: 1 } | undefined;
    return row !== undefined;
  }

  #withProviderSessionReleased<Result>(
    scope: RequestScope,
    applicationThreadId: string,
    apply: () => Result | Promise<Result>,
    { allowProviderReplacement, ...releaseOptions }: {
      readonly purpose?: "tool_refresh";
      readonly allowProviderReplacement?: boolean;
    },
  ): Promise<Result> {
    const releaseAndApply = async () => {
      await this.input.runtimes.releaseProviderResidency(scope, applicationThreadId, {
        failurePolicy: "propagate", ...releaseOptions,
      });
      return apply();
    };
    return allowProviderReplacement
      ? this.input.runtimes.runWithRuntimeRetired(scope, applicationThreadId, releaseAndApply, { purpose: "provider_replaced" })
      : this.input.runtimes.runWithRuntimeRetired(scope, applicationThreadId, releaseAndApply);
  }

  async #setAgentToolPolicy(
    scope: RequestScope,
    applicationThreadId: string,
    operation: Extract<
      ThreadApplicationOperation,
      { readonly kind: "set_agent_tool_policy" }
    >,
    assertAuthority?: () => void,
  ): Promise<ThreadApplicationMutationResult> {
    assertAuthority?.();
    const aggregate = this.input.inventory.getThread(
      scope,
      applicationThreadId,
    );
    const currentPolicy = this.input.agentToolPolicies.get(
      scope,
      applicationThreadId,
    );
    const currentIds = [...currentPolicy.enabledToolIds].sort();
    const requestedIds = [...operation.enabledToolIds].sort();
    // Applying an equal set or detaching its label does not change anything
    // captured by the loaded runtime, even while work is queued or running.
    const metadataOnly =
      currentPolicy.enabled === operation.enabled &&
      currentPolicy.presentation.surface === operation.presentation.surface &&
      currentPolicy.presentation.mode === operation.presentation.mode &&
      currentPolicy.resourceScope.allowOtherEnvironments === operation.resourceScope.allowOtherEnvironments &&
      currentPolicy.resourceScope.allowOtherProjects === operation.resourceScope.allowOtherProjects &&
      currentIds.length === requestedIds.length &&
      currentIds.every((id, index) => id === requestedIds[index]);
    // CLI credentials identify the thread, not its grants. Only presentation
    // changes require replacing the runtime that captured its CLI environment.
    const liveCliPolicy =
      currentPolicy.presentation.surface === "cli" &&
      operation.presentation.surface === "cli" &&
      currentPolicy.presentation.mode === operation.presentation.mode;
    const preservesRuntime = metadataOnly || liveCliPolicy;
    if (
      aggregate.thread.availability !== "available" ||
      aggregate.inventory.inventoryState === "archived" ||
      (aggregate.thread.backingState !== "unbound" &&
        aggregate.thread.backingState !== "bound") ||
      (!preservesRuntime && this.#hasActiveQueuedInput(scope, applicationThreadId))
    ) {
      throw new DomainError(
        "invalid_transition",
        "Agent tool exposure can change only while the thread is idle.",
      );
    }
    if (aggregate.thread.backingState === "bound" && !preservesRuntime) {
      try {
        await this.#withProviderSessionReleased(
          scope,
          applicationThreadId,
          () => {
            assertAuthority?.();
            return this.input.agentToolPolicies.update(
              scope,
              applicationThreadId,
              {
                expectedRevision: operation.expectedPolicyRevision,
                enabled: operation.enabled,
                enabledToolIds: operation.enabledToolIds,
                presentation: operation.presentation,
                resourceScope: operation.resourceScope,
                ...(operation.policySet !== undefined
                  ? { policySet: operation.policySet }
                  : {}),
                now: this.#now(),
              },
            );
          },
          { purpose: "tool_refresh" },
        );
      } catch (error) {
        if (error instanceof ThreadRuntimeNotIdleError) {
          throw new DomainError(
            "invalid_transition",
            "Wait for active work to finish and close any open agent terminal for this thread before changing agent tools.",
            false,
            { cause: error },
          );
        }
        if (error instanceof ThreadProviderReleaseFailedError) {
          throw new DomainError(
            "runtime_unavailable",
            "Sedes could not refresh the provider session. The agent tool policy was not changed. Try again when the provider is available.",
            true,
            { cause: error },
          );
        }
        if (error instanceof ThreadProviderOutputUndeliveredError) {
          throw new DomainError(
            "invalid_transition",
            "The thread has agent output that Sedes could not apply yet. Open the thread so its output is applied, then change agent tool exposure.",
            false,
            { cause: error },
          );
        }
        if (error instanceof ThreadRuntimeRetirementUnprovenError) {
          throw new DomainError(
            "operation_outcome_uncertain",
            "Sedes could not prove that the thread runtime stopped before changing agent tool exposure. Restart Sedes before retrying.",
            false,
            { cause: error },
          );
        }
        throw error;
      }
    } else {
      assertAuthority?.();
      this.input.agentToolPolicies.update(scope, applicationThreadId, {
        expectedRevision: operation.expectedPolicyRevision,
        enabled: operation.enabled,
        enabledToolIds: operation.enabledToolIds,
        presentation: operation.presentation,
        resourceScope: operation.resourceScope,
        ...(operation.policySet !== undefined
          ? { policySet: operation.policySet }
          : {}),
        now: this.#now(),
      });
    }
    await this.#publishThreadSnapshot(scope, applicationThreadId);
    return { status: "accepted", operationId: operation.mutationId };
  }

  async #performProviderFeature(
    scope: RequestScope,
    applicationThreadId: string,
    operation: PerformRequest & {
      readonly operation: Extract<
        ThreadPerformAction,
        { readonly action: "perform_provider_feature" }
      >;
    },
  ): Promise<ThreadApplicationMutationResult> {
    const aggregate = this.input.inventory.getThread(
      scope,
      applicationThreadId,
    );
    const provider = this.input.actionPersistence.get(
      aggregate.thread.backendInstanceId,
    );
    const replay = provider?.replayProviderFeature?.(
      scope,
      applicationThreadId,
      {
        mutationId: operation.mutationId,
        expectedThreadRevision: operation.expectedThreadRevision,
        operation: operation.operation,
      },
    );
    if (replay) {
      return "status" in replay ? replay : { status: "accepted", operationId: replay.applicationOperationId };
    }
    // An explicit feature control (including pausing/clearing a native goal)
    // supersedes delayed automatic work before any asynchronous admission.
    this.input.cancelAutomaticModelRetry?.(scope, applicationThreadId, "native_only");
    try {
    const runtimeDisposition = provider?.providerFeatureRuntime?.(operation.operation, aggregate.thread.backingState);
    const concurrency = provider?.providerFeatureConcurrency(
      operation.operation.feature,
      operation.operation.actionId,
    );
    const allowsActiveTurn =
      runtimeDisposition !== "retired" && concurrency?.kind === "concurrent" && concurrency.activeTurn;
    const allowsQueuedInput =
      runtimeDisposition !== "retired" && concurrency?.kind === "concurrent" && concurrency.queuedInput;
    const canRetireDisconnected = runtimeDisposition === "retired" &&
      concurrency?.kind === "quiet_thread" && concurrency.allowDisconnected === true;
    const allowUndispatchedQueue = concurrency?.kind === "quiet_thread" && concurrency.allowUndispatchedQueue === true;
    if (
      aggregate.thread.availability !== "available" ||
      aggregate.inventory.inventoryState === "archived" ||
      (aggregate.thread.backingState !== "unbound" &&
        aggregate.thread.backingState !== "bound") ||
      this.input.operations.findUncertainThreadOperation(
        scope,
        applicationThreadId,
      ) !== undefined ||
      (!allowsQueuedInput &&
        this.#hasActiveQueuedInput(scope, applicationThreadId, allowUndispatchedQueue))
    ) {
      throw new DomainError(
        "invalid_transition",
        "The requested provider feature is unavailable in the current thread state.",
      );
    }
    if (aggregate.thread.backingState === "bound" && !allowsActiveTurn && !canRetireDisconnected) {
      const runtime = await this.#acquireActiveWorkspaceRuntime(
        scope,
        applicationThreadId,
      );
      try {
        if (
          runtime.actor.timeline.runState !== "idle" &&
          runtime.actor.timeline.runState !== "failed"
        ) {
          throw new DomainError(
            "invalid_transition",
            "Provider features cannot change while a turn is active.",
          );
        }
      } finally {
        runtime.release();
      }
    }
    if (runtimeDisposition === "attached" && aggregate.thread.backingState !== "bound") {
      throw new DomainError(
        "invalid_transition",
        "The provider feature requires a bound thread.",
      );
    }
    const assertAdmission = () => {
      const latest = this.input.inventory.getThread(scope, applicationThreadId);
      this.input.inventory.assertWorkspaceActive(scope, latest.thread.workspaceId);
      if (latest.thread.backendInstanceId !== aggregate.thread.backendInstanceId ||
          latest.thread.connectionProfileId !== aggregate.thread.connectionProfileId ||
          latest.thread.backingState !== aggregate.thread.backingState ||
          latest.thread.availability !== "available" || latest.inventory.inventoryState === "archived" ||
          (runtimeDisposition === "retired" && latest.thread.revision !== operation.expectedThreadRevision) ||
          this.input.operations.findUncertainThreadOperation(scope, applicationThreadId) !== undefined ||
          (!allowsQueuedInput && this.#hasActiveQueuedInput(scope, applicationThreadId, allowUndispatchedQueue))) {
        throw new DomainError("invalid_transition", "The provider feature authority changed.");
      }
    };
    const presentation = await this.input.presentation.read(
      scope,
      applicationThreadId,
    );
    const capability = presentation.providerFeatureCapabilities.find(
      ({ ref }) =>
        ref.featureId === operation.operation.feature.featureId &&
        ref.schemaVersion === operation.operation.feature.schemaVersion,
    );
    const action = capability?.operations.find(
      ({ actionId }) => actionId === operation.operation.actionId,
    );
    if (
      capability?.availability !== "available" ||
      capability.mutationRevision !== operation.operation.expectedMutationRevision ||
      !action ||
      (action.confirmation === "explicit" &&
        operation.operation.confirmed !== true)
    ) {
      throw new DomainError(
        "invalid_transition",
        "The requested provider feature action is unavailable or stale.",
      );
    }
    const perform = provider?.performProviderFeature?.bind(provider);
    if (!perform) {
      throw new DomainError(
        "invalid_transition",
        "The provider feature persistence boundary is unavailable.",
      );
    }
    const featureState = presentation.providerFeatureStates.find(({ ref }) =>
      ref.featureId === operation.operation.feature.featureId && ref.schemaVersion === operation.operation.feature.schemaVersion)?.state;
    if (runtimeDisposition === "attached") {
      const runtime = await this.#acquireActiveWorkspaceRuntime(
        scope,
        applicationThreadId,
      );
      try {
        const result = await runtime.actor.runProviderFeatureMutation(async actor => {
          // The first lookup preceded awaits. A duplicate may have committed meanwhile.
          const replay = provider?.replayProviderFeature?.(scope, applicationThreadId, {
            mutationId: operation.mutationId, expectedThreadRevision: operation.expectedThreadRevision, operation: operation.operation,
          });
          if (replay) return replay;
          assertAdmission();
          return await perform(scope, applicationThreadId, {
            mutationId: operation.mutationId, expectedThreadRevision: operation.expectedThreadRevision,
            operation: operation.operation, now: this.#now(), actor, assertAdmission,
            featureState,
            mutateExternal: actor.mutateExternal,
          });
        });
        this.#scheduleSubmissionPublication(scope, applicationThreadId);
        return "status" in result ? result : { status: "accepted", operationId: result.applicationOperationId };
      } finally {
        runtime.release();
      }
    }
    const persist = () => {
      assertAdmission();
      return perform(scope, applicationThreadId, {
        mutationId: operation.mutationId,
        expectedThreadRevision: operation.expectedThreadRevision,
        operation: operation.operation,
        now: this.#now(),
        assertAdmission,
        featureState,
      });
    };
    if (runtimeDisposition === "retired") assertAdmission();
    const result = runtimeDisposition === "retired"
      ? await this.#withProviderSessionReleased(scope, applicationThreadId, persist, { allowProviderReplacement: canRetireDisconnected })
      : await persist();
    this.#scheduleSubmissionPublication(scope, applicationThreadId,
      runtimeDisposition === "retired" ? { reattachViewedThread: true } : undefined);
    return "status" in result ? result : { status: "accepted", operationId: result.applicationOperationId };
    } catch (error) {
      const replay = provider?.replayProviderFeature?.(scope, applicationThreadId, {
        mutationId: operation.mutationId, expectedThreadRevision: operation.expectedThreadRevision, operation: operation.operation,
      });
      if (replay) return "status" in replay ? replay : { status: "accepted", operationId: replay.applicationOperationId };
      if (error instanceof ThreadRuntimeNotIdleError) {
        throw new DomainError("invalid_transition", "Wait for the thread’s active work to finish before changing this setting.", false, { cause: error });
      }
      if (error instanceof ThreadProviderOutputUndeliveredError) {
        throw new DomainError("invalid_transition", "Reopen the thread to apply its retained agent output, then try again.", false, { cause: error });
      }
      if (error instanceof ThreadProviderReleaseFailedError) {
        throw new DomainError("runtime_unavailable", "Sedes could not release the provider session. Reconnect the provider and try again.", true, { cause: error });
      }
      if (error instanceof ThreadRuntimeRetirementUnprovenError) {
        throw new DomainError("operation_outcome_uncertain", "Sedes could not confirm that the thread’s provider process stopped.", false, { cause: error });
      }
      throw error;
    }
  }

  async #changed(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<void> {
    const key = this.#publicationKey(scope, applicationThreadId);
    const pending = this.#pendingPublications.get(key);
    try {
      await this.input.onThreadChanged?.(scope, applicationThreadId);
      if (pending && this.#pendingPublications.get(key) === pending) {
        pending.application = false;
        if (!pending.snapshot) this.#pendingPublications.delete(key);
      }
    } catch (error) {
      this.#pendingPublications.set(key, {
        ...this.#pendingPublications.get(key),
        snapshot: this.#pendingPublications.get(key)?.snapshot ?? false,
        application: true,
      });
      throw error;
    }
  }

  async #publishThreadSnapshot(scope: RequestScope, applicationThreadId: string, options?: ThreadSnapshotPublicationOptions): Promise<void> {
    const key = this.#publicationKey(scope, applicationThreadId);
    const pending = this.#pendingPublications.get(key);
    const requested = options ?? (pending?.snapshot ? pending.options : undefined);
    try {
      if (requested) await this.input.publishThreadSnapshot(scope, applicationThreadId, requested);
      else await this.input.publishThreadSnapshot(scope, applicationThreadId);
      if (pending && this.#pendingPublications.get(key) === pending) {
        pending.snapshot = false;
        if (!pending.application) this.#pendingPublications.delete(key);
      }
    } catch (error) {
      // The durable mutation may already have committed. Preserve its owed
      // publications so a later no-op recovery can retry only unfinished work.
      this.#pendingPublications.set(key, {
        snapshot: true, application: true, ...(requested ? { options: requested } : {}),
      });
      throw error;
    }
  }

  async #retryPendingPublications(scope: RequestScope, applicationThreadId: string): Promise<void> {
    const pending = this.#pendingPublications.get(this.#publicationKey(scope, applicationThreadId));
    if (!pending) return;
    if (pending.snapshot) await this.#publishThreadSnapshot(scope, applicationThreadId);
    if (pending.application) await this.#changed(scope, applicationThreadId);
  }

  #publicationKey(scope: RequestScope, applicationThreadId: string): string {
    return `${scope.tenantId}\0${scope.principalId}\0${applicationThreadId}`;
  }

  #ownDetachedPublication(publication: () => Promise<void>): void {
    let completion!: Promise<void>;
    completion = Promise.resolve()
      .then(publication)
      .catch((error) => this.#reportPublicationError(error))
      .finally(() => this.#detachedPublications.delete(completion));
    this.#detachedPublications.add(completion);
  }

  #reportPublicationError(error: unknown): void {
    try {
      this.input.onPublicationError?.(error);
    } catch {
      // Diagnostics cannot escape or prevent shutdown from draining the
      // accepted publication's owned continuation.
    }
  }

  #now(): number {
    return this.input.now?.() ?? Date.now();
  }
}
