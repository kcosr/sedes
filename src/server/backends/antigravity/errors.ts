import { BackendError } from "../contracts.js";
import { AntigravityError, type AntigravityFailure } from "./port.js";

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

export function antigravityTransportError(error: unknown): unknown {
  return error instanceof AntigravityError ? antigravityFailureError(error) : error;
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
