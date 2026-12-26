import type { SteerTarget, ThreadRunState } from "../../shared/protocol/conversation.js";
import { BackendError } from "../backends/contracts.js";
import { canSteerSettledConversation, checkSteerDispatch, runningSteerTarget } from "./steer-target.js";
import type {
  SteerTurnInput,
  SteerTurnResult,
  SubmissionReconciliation,
  SubmitTurnInput,
  SubmitTurnResult,
} from "../backends/contracts.js";
import type { MaterializedComposerAttachmentDelivery } from "../composer-attachments/composer-attachment-delivery-service.js";
import type { ComposerAttachmentDescriptor } from "../../shared/protocol/composer-attachments.js";
import type { ComposerAttachmentDeliveryService } from "../composer-attachments/composer-attachment-delivery-service.js";
import type { RequestScope } from "../identity/identity-provider.js";
import { type AcquireConversationActorInput } from "./conversation-actor-manager.js";
import type { ConversationActor } from "./conversation-actor.js";
import { applicationTurnIdForBackendTurn } from "./conversation-projector.js";
import type {
  ApplicationSteerTurnInput,
  ApplicationSubmitTurnInput,
} from "./delivery-input-projection.js";

export interface QueuedInputConversation {
  readonly generation: string;
  readonly authoritativelySettled: boolean;
  /** Only a backend that explicitly permits it may keep a conversation
   * Steer eligible after the original turn has ended. */
  readonly supportsSettledConversationSteer?: boolean;
  inputState?(): Promise<{
    readonly authoritative: boolean;
    readonly runState: ThreadRunState;
    readonly steerSupported: boolean;
    readonly startingSubmitId?: string;
    readonly ownerGeneration: string;
  }>;
  captureSubmissionRetryAnchor(): Promise<string>;
  materializeAttachments(
    attachments: readonly ComposerAttachmentDescriptor[],
  ): Promise<MaterializedComposerAttachmentDelivery>;
  /** Recheck the durable Stop hold inside the native effect fence, after any preparation. */
  submit(input: ApplicationSubmitTurnInput, canSubmitImmediately?: () => boolean, assertQueueOpen?: () => void): Promise<SubmitTurnResult>;
  /**
   * Returns the backend's currently available normalized steering target, or
   * null when backend/runtime/shared run-state does not allow new Steer intent.
   * Supplying options rechecks a dispatch. Temporary blocks then have distinct
   * pre-admission errors, so the dispatcher can wait without losing the target.
   */
  steerTarget?(options?: {
    /** Manual promotion has no admitted target yet. */
    readonly admittedTarget: SteerTarget | undefined;
  }): Promise<SteerTarget | null>;
  steer?(
    input: ApplicationSteerTurnInput,
    assertQueueOpen?: () => void,
  ): Promise<SteerTurnResult>;
  replayAuthoritativeCompletions(acceptedCorrelations?: ReadonlySet<string>): Promise<void>;
}

/**
 * Backend-neutral actor boundary used by the durable queue. Implementations
 * resolve application threads to backend bindings; the dispatcher never sees
 * native conversation paths, Pi settings, or provider error types.
 */
export interface QueuedInputConversationGateway {
  withConversation<T>(
    scope: RequestScope,
    applicationThreadId: string,
    operation: (conversation: QueuedInputConversation) => Promise<T> | T,
  ): Promise<T>;
  reconcileSubmission(
    scope: RequestScope,
    applicationThreadId: string,
    input: {
      readonly applicationOperationId: string;
      readonly preserveUnknownOutcome?: true;
      readonly checkSteerResend?: true;
      readonly reconciliationToken?: string;
      readonly retryAnchor?: string;
      readonly attachments?: readonly ComposerAttachmentDescriptor[];
      readonly steerTarget?: SteerTarget;
    },
  ): Promise<SubmissionReconciliation>;
}

export interface QueuedInputActorTargetResolver {
  resolve(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<AcquireConversationActorInput>;
}

export interface QueuedInputRuntimeOwner {
  acquire(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<{
    readonly actor: ConversationActor;
    release(): void;
  }>;
}

/**
 * The production-neutral adapter from application thread IDs to their
 * process-wide runtime owner.
 *
 * Background submissions must acquire the same runtime that owns browser
 * projection and application-summary publication. Going directly to the actor
 * manager would execute correctly but leave unselected threads invisible to
 * the application-wide activity stream.
 */
export class RuntimeBackedQueuedInputConversationGateway implements QueuedInputConversationGateway {
  readonly #runtimes: QueuedInputRuntimeOwner;
  readonly #targets: QueuedInputActorTargetResolver;
  readonly #attachmentDelivery?: ComposerAttachmentDeliveryService;

  constructor(input: {
    readonly runtimes: QueuedInputRuntimeOwner;
    readonly targets: QueuedInputActorTargetResolver;
    readonly attachmentDelivery?: ComposerAttachmentDeliveryService;
  }) {
    this.#runtimes = input.runtimes;
    this.#targets = input.targets;
    this.#attachmentDelivery = input.attachmentDelivery;
  }

  async withConversation<T>(
    scope: RequestScope,
    applicationThreadId: string,
    operation: (conversation: QueuedInputConversation) => Promise<T> | T,
  ): Promise<T> {
    const acquired = await this.#runtimes.acquire(scope, applicationThreadId);
    try {
      return await operation({
        get generation() {
          return acquired.actor.timeline.generation;
        },
        get authoritativelySettled() {
          return acquired.actor.authoritativelySettled;
        },
        get supportsSettledConversationSteer() {
          return acquired.actor.supportsSettledConversationSteer;
        },
        inputState: async () => {
          const observed = acquired.actor.peekInputRuntime();
          if (!observed) throw new Error("conversation_input_state_unavailable");
          const startingSubmitId = acquired.actor.startingSubmitId;
          const blocked = observed.blockingInteractionIds.length > 0 &&
            !canSteerSettledConversation(acquired.actor, observed.backendCapabilities.steerTarget);
          return {
            authoritative: observed.authoritative,
            runState: blocked ? "waiting_for_input" : observed.runState,
            steerSupported: observed.backendCapabilities.deliveryModes.includes("steer"),
            ownerGeneration: acquired.actor.ownerGeneration,
            ...(startingSubmitId ? { startingSubmitId } : {}),
          };
        },
        captureSubmissionRetryAnchor: () =>
          acquired.actor.captureSubmissionRetryAnchor(),
        materializeAttachments: (attachments) =>
          acquired.actor.materializeAttachments(attachments),
        submit: (input, canSubmitImmediately, assertQueueOpen) =>
          acquired.actor.submit(input, canSubmitImmediately, assertQueueOpen),
        steerTarget: async (options) => {
          const actor = acquired.actor;
          const observed = actor.peekInputRuntime();
          if (!observed?.authoritative) {
            if (!options) return null;
            throw new BackendError({
              category: "unavailable", crossedSubmissionBoundary: false, retryable: true,
              steerRejectionReason: "runtime_transition",
              safeMessage: "The current conversation state is unavailable.",
            });
          }
          if (!options) return runningSteerTarget(observed) ?? null;
          const backend = observed.backendCapabilities;
          checkSteerDispatch(actor, backend.steerTarget, options.admittedTarget);
          if (observed.settled && backend.deliveryModes.includes("steer") && backend.steerTarget === "conversation") {
            return { kind: "conversation" };
          }
          const target = runningSteerTarget(observed);
          if (!target) {
            throw new BackendError({
              category: "invalid_state", crossedSubmissionBoundary: false, retryable: false,
              safeMessage: "The backend cannot accept this steering target.",
            });
          }
          return target;
        },
        steer: (input, assertQueueOpen) => acquired.actor.steer(input, assertQueueOpen),
        replayAuthoritativeCompletions: correlations =>
          acquired.actor.replayAuthoritativeCompletions(correlations),
      });
    } finally {
      acquired.release();
    }
  }

  async reconcileSubmission(
    scope: RequestScope,
    applicationThreadId: string,
    input: {
      readonly applicationOperationId: string;
      readonly preserveUnknownOutcome?: true;
      readonly checkSteerResend?: true;
      readonly reconciliationToken?: string;
      readonly retryAnchor?: string;
      readonly attachments?: readonly ComposerAttachmentDescriptor[];
      readonly steerTarget?: SteerTarget;
    },
  ): Promise<SubmissionReconciliation> {
    const target = await this.#targets.resolve(scope, applicationThreadId);
    this.#assertTarget(scope, applicationThreadId, target);
    const descriptors = input.attachments ?? [];
    const attachmentEvidence =
      descriptors.length === 0
        ? []
        : this.#attachmentDelivery?.resolveCanonicalEvidence(
            scope,
            applicationThreadId,
            descriptors,
          );
    if (attachmentEvidence === undefined) {
      throw new Error("composer_attachment_reconciliation_unavailable");
    }
    const steerTarget = input.steerTarget;
    const reconciliation = await target.driver.reconcileSubmission({
      scope,
      binding: target.binding,
      opaqueBindingDetail: target.opaqueBindingDetail,
      workspace: target.workspace,
      applicationOperationId: input.applicationOperationId,
      ...(input.preserveUnknownOutcome ? { preserveUnknownOutcome: true } : {}),
      ...(input.checkSteerResend ? { checkSteerResend: true } : {}),
      ...(input.reconciliationToken
        ? { reconciliationToken: input.reconciliationToken }
        : {}),
      ...(input.retryAnchor ? { retryAnchor: input.retryAnchor } : {}),
      ...(attachmentEvidence.length > 0 ? { attachmentEvidence } : {}),
      ...(steerTarget ? {
        steerTarget: steerTarget.kind === "conversation" ? steerTarget : {
          kind: "turn",
          matchesBackendTurnId: (backendTurnId: string) => applicationTurnIdForBackendTurn({
            backendInstanceId: target.binding.backendInstanceId,
            sourceApplicationThreadId: target.binding.applicationThreadId,
            backendTurnId,
          }) === steerTarget.turnId,
        },
      } : {}),
    });
    if (reconciliation.status === "not_accepted" ||
        (reconciliation.status === "failed_unknown" && !input.steerTarget && !input.preserveUnknownOutcome)) {
      try {
        const acquired = await this.#runtimes.acquire(
          scope,
          applicationThreadId,
        );
        try {
          if (reconciliation.status === "not_accepted") {
            await acquired.actor.reconcileSubmissionNotAccepted(input.applicationOperationId);
          } else {
            await acquired.actor.reconcileSubmissionTrackingEnded(input.applicationOperationId);
          }
        } finally {
          acquired.release();
        }
      } catch {
        // The durable reconciliation result remains authoritative. A later
        // actor establishment starts from backend state and clears the
        // process-local submission latch.
      }
    }
    return reconciliation;
  }

  #assertTarget(
    scope: RequestScope,
    applicationThreadId: string,
    target: AcquireConversationActorInput,
  ): void {
    if (
      target.scope.tenantId !== scope.tenantId ||
      target.scope.principalId !== scope.principalId ||
      target.binding.applicationThreadId !== applicationThreadId ||
      target.binding.tenantId !== scope.tenantId ||
      target.binding.ownerPrincipalId !== scope.principalId
    ) {
      throw new Error("queued_input_actor_target_scope_mismatch");
    }
  }
}
