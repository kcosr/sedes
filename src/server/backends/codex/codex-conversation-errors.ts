import { codexError, mapCodexReadError } from "./codex-read-errors.js";
/**
 * Normalized BackendError construction and Codex RPC, binding, and
 * interaction error mapping for the Codex conversation handle.
 */
import type { ContextExcerpt } from "../../../shared/protocol/context-excerpts.js";
import { CodexAppServerBindingError } from "../../provider-protocol/bindings/codex-app-server/codex-app-server-binding.js";
import {
  BackendError,
  type SubmitTurnInput,
} from "../contracts.js";
import type { CodexThread } from "./codex-c1-protocol.js";
import {
  codexThreadCompactStartMethod,
  codexThreadSetNameMethod,
  codexTurnInterruptMethod,
  codexTurnStartMethod,
  codexTurnSteerMethod,
} from "./codex-c2-protocol.js";
import { codexContextExcerptFingerprint } from "./codex-context-excerpts.js";
import { CodexInteractionBridgeError } from "./codex-interaction-bridge.js";
import { codexTaskContextFingerprint } from "./codex-task-contexts.js";
import {
  CodexRpcDeliveryError,
  CodexRpcProtocolError,
  CodexRpcRemoteError,
} from "./rpc/errors.js";

export function projectionCancelled(cause: unknown): BackendError {
  return codexError(
    "unavailable",
    "Codex projection establishment was cancelled.",
    "codex_projection_cancelled",
    true,
    cause,
  );
}

export function conversationClosed(): BackendError {
  return codexError(
    "invalid_state",
    "The Codex conversation is closed.",
    "codex_conversation_closed",
  );
}

export function assertCodexHistoryMode(thread: CodexThread): "legacy" | "paginated" {
  switch (thread.historyMode) {
    case "legacy":
    case "paginated":
      return thread.historyMode;
    default:
      throw codexError(
        "incompatible_protocol",
        "Codex returned an unknown history mode.",
        "codex_history_mode_invalid",
      );
  }
}

export function mutationOutcomeUnknown(operation: string, steerOutcomeUnknown?: true): BackendError {
  return new BackendError({
    category: "submission_unknown",
    safeMessage: "Codex may have accepted the mutation. Reconcile authoritative thread state before retrying.",
    backendCode: `codex_${operation}_outcome_unknown`,
    retryable: true,
    crossedSubmissionBoundary: true,
    steerOutcomeUnknown,
  });
}

export function codexContextExcerptMutationFingerprint(
  contextExcerpts: readonly ContextExcerpt[],
  operation: "submit" | "steer",
): string {
  try {
    return codexContextExcerptFingerprint(contextExcerpts);
  } catch (error) {
    throw mapCodexMutationError(error, operation);
  }
}

export function codexTaskContextMutationFingerprint(
  taskContexts: SubmitTurnInput["taskContexts"],
  operation: "submit" | "steer",
): string {
  try {
    return codexTaskContextFingerprint(taskContexts);
  } catch (error) {
    throw mapCodexMutationError(error, operation);
  }
}

export function mapCodexInteractionError(error: unknown): BackendError {
  if (error instanceof BackendError) return error;
  if (error instanceof CodexInteractionBridgeError) {
    return codexError(
      error.outcomeUnknown ? "unavailable" : "rejected",
      error.outcomeUnknown
        ? "The Codex interaction response outcome cannot be determined."
        : "The Codex interaction response is invalid or no longer pending.",
      error.code,
      error.outcomeUnknown,
      error,
      error.outcomeUnknown,
      error.lateMutationReconciliation,
    );
  }
  return codexError(
    "internal",
    "Codex could not complete the interaction response safely.",
    "codex_interaction_internal",
    false,
    error,
  );
}

// Only these transient, proved-unsent paths either precede reservation or
// have a releasable rejection receipt. Reservation failures can include
// identity conflicts or an abandoned operation and must fail closed.
const retryableUnsentSteerCodes = new Set([
  "codex_daemon_not_ready",
  "codex_rpc_client_closed",
  "codex_rpc_connection_lost",
  "codex_rpc_pending_capacity_exceeded",
  "codex_rpc_request_timeout",
  "codex_rpc_transport_write_failed",
  "codex_runtime_dispatch_unavailable",
  "codex_runtime_not_attached",
  "codex_runtime_receipt_capacity_exhausted",
]);

function allowSteerRetry(error: BackendError, steerInputPreparation?: true): BackendError {
  if (!error.retryable || error.crossedSubmissionBoundary ||
      (error.category !== "unavailable" && error.category !== "overloaded")) return error;
  return new BackendError({
    category: error.category,
    retryable: true,
    crossedSubmissionBoundary: false,
    safeMessage: error.safeMessage,
    backendCode: error.backendCode,
    steerRetryAvailable: true,
    steerInputPreparation,
  }, { cause: error });
}

/** A lost response to a read before turn/steer leaves the mutation unsent. */
export function rejectCodexSteerRead(error: unknown, source: "input" | "provider" = "input"): never {
  if (error instanceof Error && error.message === "codex_skill_unavailable") throw error;
  throw allowSteerRetry(mapCodexReadError(error), source === "input" ? true : undefined);
}

export function mapCodexMutationError(
  error: unknown,
  operation: string,
  dispatched = false,
): BackendError {
  if (error instanceof BackendError) return error;
  if (!dispatched && error instanceof Error && error.message === "codex_skill_unavailable") {
    return codexError(
      "rejected",
      "The selected Codex skill is no longer available in this workspace.",
      "codex_skill_unavailable",
    );
  }
  if (error instanceof CodexAppServerBindingError) {
    const expectedMethod = {
      submit: codexTurnStartMethod.method,
      steer: codexTurnSteerMethod.method,
      interrupt: codexTurnInterruptMethod.method,
      rename: codexThreadSetNameMethod.method,
      compact: codexThreadCompactStartMethod.method,
    }[operation];
    if (
      error.method === expectedMethod &&
      error.direction === "client_request_params"
    ) {
      return codexError(
        "rejected",
        "The Codex mutation input is invalid or too large.",
        "codex_mutation_input_invalid",
        false,
        error,
      );
    }
    if (
      error.method === expectedMethod &&
      error.direction === "client_request_result"
    ) {
      return codexError(
        "submission_unknown",
        "Codex returned an invalid mutation response; its outcome is unknown.",
        "codex_mutation_response_invalid",
        true,
        error,
        true,
      );
    }
    if (dispatched) return mutationOutcomeUnknown(operation);
    return codexError(
      "internal",
      "Codex could not complete the mutation safely.",
      "codex_mutation_internal",
      false,
      error,
    );
  }
  if (error instanceof CodexRpcDeliveryError) {
    if (error.delivery !== "not_sent") {
      // Only a timed-out write can be checked for one fresh Steer. A runtime
      // deadline must also have a matching native timeout in the durable ledger.
      const timedOut = dispatched && operation === "steer" && error.method === codexTurnSteerMethod.method &&
        error.delivery === "sent_outcome_unknown" &&
        (error.message === "codex_rpc_request_timeout" || error.message === "codex_runtime_steer_timeout");
      return mutationOutcomeUnknown(operation, timedOut ? true : undefined);
    }
    const failure = codexError(
      "unavailable",
      "The Codex daemon was unavailable before the mutation was sent.",
      error.message,
      true,
      error,
    );
    return operation === "steer" && error.method === codexTurnSteerMethod.method &&
      retryableUnsentSteerCodes.has(error.message) ? allowSteerRetry(failure) : failure;
  }
  if (error instanceof CodexRpcRemoteError) {
    // A daemon can report an internal failure after applying a mutation.
    // Only overload and JSON-RPC request validation prove non-acceptance.
    // A different method's refusal says nothing about the dispatched input.
    const inputMethod = operation === "steer" ? codexTurnSteerMethod.method
      : operation === "submit" ? codexTurnStartMethod.method : undefined;
    if (dispatched && inputMethod && error.method !== inputMethod) {
      return mutationOutcomeUnknown(operation);
    }
    if (dispatched && (inputMethod || operation === "rename") &&
        !(error.code === -32001 && error.disposition === "rejected_not_accepted") &&
        ![-32700, -32600, -32601, -32602].includes(error.code)) {
      return mutationOutcomeUnknown(operation);
    }
    if (operation === "interrupt" && error.disposition !== "rejected_not_accepted") {
      return codexError("submission_unknown", "Codex did not confirm whether Stop was applied.",
        "codex_interrupt_outcome_unknown", false, error, true);
    }
    const staleSteerCode = codexStaleSteerRejectionCode(error, operation);
    if (staleSteerCode) {
      return codexSteerTargetUnavailable(
        "The active Codex turn changed before steering.",
        staleSteerCode,
        error,
      );
    }
    // Only the native overload refusal for this exact mutation proves that
    // Codex never admitted it. The runtime can release this receipt, and
    // turn/start has a separate reservation for the same application input.
    if (operation === "steer" && error.method === codexTurnSteerMethod.method &&
        error.code === -32001 && error.disposition === "rejected_not_accepted") {
      return new BackendError({
        category: "overloaded",
        retryable: true,
        crossedSubmissionBoundary: false,
        safeMessage: "The Codex daemon is overloaded.",
        backendCode: "codex_remote_-32001",
        steerRejectionReason: "queue_fallback_available",
        steerRetryAvailable: true,
      }, { cause: error });
    }
    return codexError(
      error.code === -32001 ? "overloaded" : "rejected",
      error.code === -32001
        ? "The Codex daemon is overloaded."
        : "Codex rejected the mutation.",
      `codex_remote_${error.code}`,
      error.code === -32001,
      error,
    );
  }
  if (error instanceof CodexRpcProtocolError) {
    return codexError(
      "submission_unknown",
      "Codex returned an invalid mutation response; its outcome is unknown.",
      "codex_mutation_response_invalid",
      true,
      error,
      true,
    );
  }
  if (!dispatched && error instanceof Error && error.name === "ZodError") {
    return codexError(
      "rejected",
      "The Codex mutation input is invalid or too large.",
      "codex_mutation_input_invalid",
      false,
      error,
    );
  }
  if (dispatched) return mutationOutcomeUnknown(operation);
  return codexError(
    "internal",
    "Codex could not complete the mutation safely.",
    "codex_mutation_internal",
    false,
    error,
  );
}

function codexStaleSteerRejectionCode(
  error: CodexRpcRemoteError,
  operation: string,
): string | undefined {
  if (
    operation !== "steer" ||
    error.method !== codexTurnSteerMethod.method ||
    error.code !== -32600
  ) {
    return undefined;
  }
  return error.rejectionReason === "no_active_turn" ? "codex_steer_no_active_turn"
    : error.rejectionReason === "expected_turn_mismatch" ? "codex_steer_expected_turn_mismatch" : undefined;
}

export function codexSteerTargetUnavailable(
  safeMessage: string,
  backendCode: string,
  cause?: unknown,
): BackendError {
  return new BackendError(
    {
      category: "invalid_state",
      retryable: false,
      crossedSubmissionBoundary: false,
      safeMessage,
      backendCode,
      steerRejectionReason: "target_no_longer_active",
    },
    cause === undefined ? undefined : { cause },
  );
}
