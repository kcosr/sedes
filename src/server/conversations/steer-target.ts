import type { BackendCapabilityDocument } from "../../shared/protocol/backend.js";
import type { SteerTarget, ThreadRunState } from "../../shared/protocol/conversation.js";
import { BackendError } from "../backends/contracts.js";

/** Use the actor's current observation, never a delayed capability publication. */
export function runningSteerTarget(observed: {
  readonly backendCapabilities: BackendCapabilityDocument;
  readonly runState: ThreadRunState;
  readonly activeTurnId?: string;
  readonly blockingInteractionIds: readonly string[];
}): SteerTarget | undefined {
  const backend = observed.backendCapabilities;
  if (observed.runState !== "running" || observed.blockingInteractionIds.length ||
      !backend.deliveryModes.includes("steer")) return undefined;
  if (backend.steerTarget === "conversation") return { kind: "conversation" };
  return backend.steerTarget === "turn" && observed.activeTurnId
    ? { kind: "turn", turnId: observed.activeTurnId }
    : undefined;
}

/** Background approvals can outlive the main turn. Only an explicit capability
 * permits an already admitted Steer to start work from this settled state. */
export function canSteerSettledConversation(
  actor: { readonly authoritativelySettled: boolean; readonly supportsSettledConversationSteer: boolean },
  targetKind: BackendCapabilityDocument["steerTarget"],
): boolean {
  return targetKind === "conversation" && actor.supportsSettledConversationSteer && actor.authoritativelySettled;
}

/** Only a definite end of the target permits fallback to ordinary work. */
export function checkSteerDispatch(
  actor: {
    readonly timeline: { readonly runState: ThreadRunState; readonly activeTurnId?: string };
    readonly hasPendingInteraction: boolean;
    readonly authoritativelySettled: boolean;
    readonly supportsSettledConversationSteer: boolean;
  },
  targetKind: BackendCapabilityDocument["steerTarget"],
  admittedTarget: SteerTarget | undefined,
): void {
  const { runState: state, activeTurnId } = actor.timeline;
  if (admittedTarget?.kind === "conversation" && canSteerSettledConversation(actor, targetKind)) return;
  // A replacement turn's approval cannot make the original turn eligible again.
  if (admittedTarget?.kind === "turn" && activeTurnId && activeTurnId !== admittedTarget.turnId &&
      (state === "running" || state === "waiting_for_approval" || state === "waiting_for_input")) {
    throw staleSteerTarget();
  }
  if (actor.hasPendingInteraction || state === "waiting_for_approval" || state === "waiting_for_input") {
    throw new BackendError({
      category: "invalid_state", crossedSubmissionBoundary: false, retryable: true,
      steerRejectionReason: "interaction_pending",
      safeMessage: "Steering is waiting for the current interaction.",
    });
  }
  // A running projection can precede its exact turn identity. This also
  // applies inside the mailbox after attachment preparation has yielded.
  if (state === "running" && (targetKind !== "turn" || activeTurnId)) return;
  if (!actor.authoritativelySettled) {
    throw new BackendError({
      category: "invalid_state", crossedSubmissionBoundary: false, retryable: true,
      steerRejectionReason: "runtime_transition",
      safeMessage: "Steering is waiting for the conversation state to settle.",
    });
  }
  throw staleSteerTarget();
}

function staleSteerTarget(): BackendError {
  return new BackendError({
    category: "invalid_state", crossedSubmissionBoundary: false, retryable: false,
    steerRejectionReason: "target_no_longer_active",
    safeMessage: "The targeted turn is no longer active.",
  });
}
