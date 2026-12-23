import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { ConversationBinding } from "../../backends/contracts.js";
import type { RequestScope } from "../../identity/identity-provider.js";
import { prepareCached } from "../prepared-statements.js";
import type { ConversationBindingRecord } from "./conversation-binding-repository.js";
import type { QueuedInputRecord } from "./queued-input-repository.js";

export function modelRetryBindingFingerprint(binding: ConversationBinding): string {
  return createHash("sha256").update(JSON.stringify([
    binding.backendInstanceId, binding.connectionProfileId,
    binding.executionEnvironmentId, binding.backendConversationId, binding.createdAt,
  ])).digest("hex");
}

export function currentModelRetryBinding(
  database: Database.Database,
  scope: RequestScope,
  threadId: string,
): string | undefined {
  const binding = prepareCached(database, `
    SELECT binding.backend_instance_id AS backendInstanceId,
      binding.connection_profile_id AS connectionProfileId,
      binding.execution_environment_id AS executionEnvironmentId,
      binding.backend_conversation_id AS backendConversationId,
      binding.created_at AS createdAt
    FROM conversation_bindings AS binding
    JOIN application_threads AS thread
      ON thread.tenant_id = binding.tenant_id
      AND thread.owner_principal_id = binding.owner_principal_id
      AND thread.id = binding.application_thread_id
    JOIN thread_principal_state AS state
      ON state.tenant_id = binding.tenant_id
      AND state.principal_id = binding.owner_principal_id
      AND state.thread_id = binding.application_thread_id
    WHERE binding.tenant_id = ? AND binding.owner_principal_id = ?
      AND binding.application_thread_id = ?
      AND thread.backing_state IN ('creating', 'bound') AND thread.availability = 'available'
      AND state.inventory_state NOT IN ('archived', 'snoozed')
  `).get(scope.tenantId, scope.principalId, threadId) as
    Omit<ConversationBindingRecord, "tenantId" | "ownerPrincipalId" | "applicationThreadId"> | undefined;
  return binding && modelRetryBindingFingerprint({
    ...binding, tenantId: scope.tenantId, ownerPrincipalId: scope.principalId,
    applicationThreadId: threadId, createdAt: new Date(binding.createdAt).toISOString(),
  });
}

/** Called only on the guarded transition to accepted, inside its transaction.
 * A Steer can be accepted before an older Send. Neither queue sequence nor
 * replay of retained rows tells us whether an input was newly accepted. */
export function resetModelFailureRetryOnAcceptance(
  database: Database.Database,
  scope: RequestScope,
  threadId: string,
  item: QueuedInputRecord,
): void {
  if (!database.inTransaction || item.state !== "accepted" || item.tenantId !== scope.tenantId ||
      item.ownerPrincipalId !== scope.principalId || item.applicationThreadId !== threadId) {
    throw new Error("invalid_retry_acceptance_transition");
  }
  if (item.inputOrigin?.kind === "automatic_retry") return;
  const fingerprint = currentModelRetryBinding(database, scope, threadId);
  if (!fingerprint) return;
  prepareCached(database, `
    UPDATE model_failure_retry_state SET retry_used = 0
    WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ?
      AND binding_fingerprint = ? AND retry_used = 1
  `).run(scope.tenantId, scope.principalId, threadId, fingerprint);
}
