import type Database from "better-sqlite3";
import type { ConversationBinding } from "./contracts.js";
import { PrincipalApplicationPreferenceRepository } from "../db/repositories/principal-application-preference-repository.js";
import { currentModelRetryBinding, modelRetryBindingFingerprint } from "../db/repositories/model-failure-retry-state.js";
import { prepareCached } from "../db/prepared-statements.js";

export const MODEL_FAILURE_RETRY_DELAY_MS = 10_000;

/** Account policy and per-thread allowance for a new automatic follow-up. */
export interface ModelFailureRetryPolicy {
  enabled(): boolean;
  /** Consumes the one allowance durably before scheduling any provider work. */
  claim(failedTurnId: string): boolean;
  /** Newly observed successful model response, never replayed history. */
  reset(successIdentity: string): void;
  /** A claim lapses when new input is accepted or the binding changes. */
  isClaimed(failedTurnId: string): boolean;
}

export function createModelFailureRetryPolicy(
  database: Database.Database,
  binding: ConversationBinding,
): ModelFailureRetryPolicy {
  const scope = { tenantId: binding.tenantId, principalId: binding.ownerPrincipalId };
  const keys = [binding.tenantId, binding.ownerPrincipalId, binding.applicationThreadId] as const;
  const fingerprint = modelRetryBindingFingerprint(binding);
  const preferences = new PrincipalApplicationPreferenceRepository(database);
  const current = () => currentModelRetryBinding(database, scope, binding.applicationThreadId) === fingerprint;
  const enabled = () => current() && preferences.read(scope).autoRetryModelFailures;
  return {
    enabled,
    isClaimed: failedTurnId => current() && prepareCached(database, `
      SELECT 1 FROM model_failure_retry_state
      WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ?
        AND binding_fingerprint = ? AND retry_used = 1 AND last_failure_identity = ?
    `).get(...keys, fingerprint, failedTurnId) !== undefined,
    claim: database.transaction((failedTurnId: string) => {
      if (!failedTurnId || !enabled()) return false;
      const result = prepareCached(database, `
        INSERT INTO model_failure_retry_state (
          tenant_id, owner_principal_id, application_thread_id,
          binding_fingerprint, retry_used, last_failure_identity, last_success_identity
        ) VALUES (?, ?, ?, ?, 1, ?, NULL)
        ON CONFLICT (tenant_id, owner_principal_id, application_thread_id)
        DO UPDATE SET binding_fingerprint = excluded.binding_fingerprint,
          retry_used = 1, last_failure_identity = excluded.last_failure_identity,
          last_success_identity = CASE
            WHEN model_failure_retry_state.binding_fingerprint = excluded.binding_fingerprint
              THEN model_failure_retry_state.last_success_identity ELSE NULL END
        WHERE model_failure_retry_state.binding_fingerprint <> excluded.binding_fingerprint
          OR (model_failure_retry_state.retry_used = 0
            AND model_failure_retry_state.last_failure_identity IS NOT excluded.last_failure_identity)
      `).run(...keys, fingerprint, failedTurnId);
      return result.changes === 1;
    }),
    reset: database.transaction((successIdentity: string) => {
      if (!successIdentity || !current()) return;
      prepareCached(database, `
        INSERT INTO model_failure_retry_state (
          tenant_id, owner_principal_id, application_thread_id,
          binding_fingerprint, retry_used, last_failure_identity, last_success_identity
        ) VALUES (?, ?, ?, ?, 0, NULL, ?)
        ON CONFLICT (tenant_id, owner_principal_id, application_thread_id)
        DO UPDATE SET binding_fingerprint = excluded.binding_fingerprint,
          retry_used = 0, last_success_identity = excluded.last_success_identity,
          last_failure_identity = CASE
            WHEN model_failure_retry_state.binding_fingerprint = excluded.binding_fingerprint
              THEN model_failure_retry_state.last_failure_identity ELSE NULL END
        WHERE model_failure_retry_state.binding_fingerprint <> excluded.binding_fingerprint
          OR model_failure_retry_state.last_success_identity IS NOT excluded.last_success_identity
      `).run(...keys, fingerprint, successIdentity);
    }),
  };
}
