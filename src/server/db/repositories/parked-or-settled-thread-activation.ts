import type Database from "better-sqlite3";
import { DomainError } from "../../domain/errors.js";
import type { RequestScope } from "../../identity/identity-provider.js";
import { prepareCached } from "../prepared-statements.js";

/**
 * Returns a Parked or Settled thread to Active on fresh work or attention.
 * Callers verify the triggering fact inside the same transaction so replay
 * cannot undo a later manual state change.
 */
export function activateParkedOrSettledThread(
  database: Database.Database,
  scope: RequestScope,
  applicationThreadId: string,
  activatedAt: number,
): boolean {
  const changed = prepareCached(
    database,
    `
      UPDATE thread_principal_state
      SET inventory_state = 'active',
        inventory_revision = inventory_revision + 1,
        state_changed_at = ?
      WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
        AND inventory_state IN ('parked', 'settled')
    `,
  ).run(activatedAt, scope.tenantId, scope.principalId, applicationThreadId);
  if (changed.changes === 0) return false;
  if (changed.changes !== 1) {
    throw new DomainError(
      "conflict",
      "Thread activation matched more than one scoped inventory record.",
    );
  }
  bumpGeneration(database, scope);
  return true;
}

/** Only a new submission (including a Steer demoted to Queue) supersedes
 * the decision. An accepted Steer still belongs to the selected turn. */
export function supersedeTurnAction(database: Database.Database, scope: RequestScope, threadId: string, reason: string): void {
  const changed = prepareCached(database, `
    UPDATE thread_principal_state SET inventory_turn_id = NULL, turn_action_stash_count = NULL,
      turn_action_notice = CASE turn_action WHEN 'park' THEN 'Park canceled · ' || @reason
        WHEN 'settle' THEN 'Settle canceled · ' || @reason END,
      turn_action = NULL, inventory_revision = inventory_revision + 1
    WHERE tenant_id = @tenant AND principal_id = @principal AND thread_id = @thread
      AND (turn_action IS NOT NULL OR turn_action_notice IS NOT NULL)
  `).run({tenant: scope.tenantId, principal: scope.principalId, thread: threadId, reason});
  if (changed.changes) bumpGeneration(database, scope);
}

function bumpGeneration(database: Database.Database, scope: RequestScope): void {
  const generation = prepareCached(
    database,
    `
      UPDATE principal_generations
      SET inventory_generation = inventory_generation + 1
      WHERE tenant_id = ? AND principal_id = ?
    `,
  ).run(scope.tenantId, scope.principalId);
  if (generation.changes !== 1) {
    throw new DomainError(
      "conflict",
      "The principal inventory generation is missing.",
    );
  }
}
