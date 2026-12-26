import { BackendError } from "../contracts.js";
import { attachmentDiagnosticError } from "../../diagnostics/attachment-diagnostics.js";
import { AntigravityError, type AntigravityCommand, type AntigravityFailure } from "./port.js";

const runtimeFailureMessages = new Map([
  ["antigravity_configuration_restart_required", "Restart the Antigravity backend to apply its saved launch settings."],
  ["antigravity_skip_tool_permissions_idle_unproven", "Wait for native Antigravity work to settle before resuming this thread with tool permissions skipped."],
  ["antigravity_permission_launch_mismatch", "The Antigravity process is using a different tool permission setting. Reconnect this thread to continue."],
]);

export function antigravitySettingDiagnostic(
  category: "model" | "thought_level" | "mode", requested: string, missing: "selector" | "value",
): string {
  const label = category === "thought_level" ? "thinking level" : category;
  const reason = missing === "selector"
    ? `Antigravity has no ${label} selector for "${requested}".`
    : `Antigravity ${label} "${requested}" is unavailable.`;
  if (category === "mode") return missing === "selector"
    ? `${reason} Choose Keep native mode to continue.`
    : `${reason} Choose an available mode or Keep native mode.`;
  return `${reason} Choose an available model and reasoning effort.`;
}

export function antigravitySettingRejection(safeMessage: string): BackendError {
  return new BackendError({ category: "rejected", retryable: false, crossedSubmissionBoundary: false,
    delivery: "not_sent", safeMessage });
}

export function antigravityFailureError(failure: AntigravityFailure): BackendError {
  return new BackendError({ category: failure.delivery === "sent_outcome_unknown" ? "submission_unknown" : "rejected",
    retryable: failure.delivery === "not_sent",
    ...(failure.delivery === "not_sent" ? { delivery: "not_sent" as const } : {}),
    crossedSubmissionBoundary: failure.delivery === "sent_outcome_unknown",
    safeMessage: failure.delivery === "sent_outcome_unknown"
      ? "The Antigravity operation outcome is unknown. It has not been resent."
      : runtimeFailureMessages.get(failure.code) ?? "Antigravity could not accept the requested operation.", backendCode: failure.code });
}

const steerRefusals = new Map<string, Pick<BackendError, "steerRejectionReason" | "steerRetryAvailable" | "safeMessage">>([
  ["antigravity_steering_permission_pending", {
    steerRejectionReason: "interaction_pending", safeMessage: "Antigravity is waiting for a permission decision.",
  }],
  ["antigravity_session_loading", {
    steerRejectionReason: "runtime_transition", safeMessage: "Antigravity is loading this session.",
  }],
  ["antigravity_cancel_in_progress", {
    steerRejectionReason: "runtime_transition", safeMessage: "Antigravity is stopping the current execution.",
  }],
  ["antigravity_native_state_unavailable", {
    steerRejectionReason: "runtime_transition", safeMessage: "Antigravity cannot yet confirm native activity.",
  }],
  ["antigravity_steering_foreground_ended", {
    steerRejectionReason: "target_no_longer_active", safeMessage: "Antigravity has no active foreground work to steer.",
  }],
  ["antigravity_steering_capacity", {
    steerRejectionReason: "queue_fallback_available", steerRetryAvailable: true,
    safeMessage: "Antigravity has reached its active prompt limit.",
  }],
]);

export function antigravityTransportError(error: unknown, command?: AntigravityCommand): unknown {
  if (!(error instanceof AntigravityError)) return error;
  // Only a direct refusal before the host reserved the operation leaves the
  // identity reusable. A retained failed outcome may already own that ID.
  if (command?.type === "steer" && error.delivery === "not_sent") {
    const refusal = steerRefusals.get(error.code);
    if (refusal) return new BackendError({ category: "rejected", retryable: true, crossedSubmissionBoundary: false,
      delivery: "not_sent", backendCode: error.code, ...refusal });
  }
  return antigravityFailureError(error);
}

/** Preserve bounded release evidence for the lifecycle error reporter without
 * passing raw provider or transport messages through the cause chain. */
export function antigravityReleaseError(error: unknown): BackendError {
  const codes = attachmentDiagnosticError(error).flatMap(({ code }) => code === undefined ? [] : [code]);
  return new BackendError({ category: "unavailable", retryable: true, crossedSubmissionBoundary: false,
    safeMessage: "Antigravity could not confirm release of this session on the execution host.",
    ...(error instanceof AntigravityError && codes.includes(error.code) ? { backendCode: error.code } : {}) },
    codes.length ? { cause: new Error(codes.join(" / ")) } : undefined);
}

/** Read/attachment failures never authorize a new submission or expose native
 * paths, parser diagnostics, or transport details through an Error message. */
export function antigravityReadError(error: unknown, signal?: AbortSignal): BackendError {
  signal?.throwIfAborted();
  if (error instanceof BackendError) return error;
  const code = error instanceof AntigravityError ? error.code : undefined;
  return new BackendError({ category: "unavailable", retryable: true, crossedSubmissionBoundary: false,
    safeMessage: runtimeFailureMessages.get(code ?? "") ??
      "Antigravity could not read or attach this native session. Verify its runtime and native history on the execution host.",
    ...(code ? { backendCode: code } : {}) });
}
