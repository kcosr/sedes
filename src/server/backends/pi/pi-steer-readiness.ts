import { BackendError } from "../contracts.js";

/** A known replacement ends the original target even while Pi awaits a
 * response. A pause alone or an unidentified running turn cannot prove it. */
export function piSteerTargetActive(state: {
  readonly interactionPending: boolean;
  readonly isIdle: boolean;
  readonly activeTurnId?: string;
  readonly expectedTurnId: string;
}): boolean {
  if (!state.isIdle && state.activeTurnId && state.activeTurnId !== state.expectedTurnId) return false;
  if (!state.interactionPending && (state.isIdle || state.activeTurnId)) return !state.isIdle;
  throw new BackendError({
    category: "invalid_state",
    retryable: true,
    crossedSubmissionBoundary: false,
    steerRejectionReason: state.interactionPending ? "interaction_pending" : "runtime_transition",
    safeMessage: state.interactionPending
      ? "Pi is waiting for a response."
      : "Pi is still identifying the active turn.",
  });
}
