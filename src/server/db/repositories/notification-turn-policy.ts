import type Database from "better-sqlite3";
import type { RequestScope } from "../../identity/identity-provider.js";
import type { ConversationInputRuntimeObservation } from "../../conversations/conversation-actor-manager.js";

export type RoutedTurnPolicy = {
  readonly routed: boolean;
  readonly quiet: boolean;
};

/** Only server-admitted input evidence can suppress a recipient turn or authorize onward routing. */
export function notificationTurnPolicy(
  database: Database.Database,
  scope: RequestScope,
  threadId: string,
  turnId?: string,
  observed?: ConversationInputRuntimeObservation,
  correlations: readonly string[] = [],
): RoutedTurnPolicy {
  const trusted =
    observed?.authoritative && (!turnId || observed.sourceTurnId === turnId)
      ? observed
      : undefined;
  const ids = trusted?.inputOperationIds ?? [];
  const root = trusted?.firstInput?.operationId;
  const args = [scope.tenantId, scope.principalId, threadId] as const;
  const rows = database
    .prepare(
      `
    WITH operations AS (
      SELECT value AS id FROM json_each(?)
      UNION SELECT operation_id FROM submission_completion_observations
      WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ?
        AND (application_turn_id = ? OR backend_correlation IN (SELECT value FROM json_each(?))
          OR (? = 1 AND completion_observed_at IS NULL))
    )
    SELECT q.mutation_id AS mutationId, q.reconciliation_token AS token, q.input_origin_json AS origin
    FROM queued_inputs q WHERE q.tenant_id = ? AND q.owner_principal_id = ? AND q.application_thread_id = ?
      AND q.state NOT IN ('failed', 'cancelled')
      AND (q.mutation_id IN operations OR q.reconciliation_token IN operations
        OR (q.state IN ('dispatching','uncertain') AND
          (q.resolved_delivery_mode <> 'steer' OR json_extract(q.resolved_steer_target_json,'$.kind') = 'conversation'
           OR json_extract(q.resolved_steer_target_json,'$.turnId') = ? OR ? IS NULL)))
    UNION ALL SELECT c.mutation_id, c.reconciliation_token, c.notification_origin_json
    FROM conversation_creation_attempts c WHERE c.tenant_id = ? AND c.owner_principal_id = ?
      AND c.application_thread_id = ? AND c.force_reset_at IS NULL
      AND (c.mutation_id IN operations OR c.phase IN ('first_submission_started','accepted_unpersisted'))
  `,
    )
    .all(
      JSON.stringify(ids),
      ...args,
      turnId ?? trusted?.sourceTurnId ?? null,
      JSON.stringify(correlations),
      !root && correlations.length === 0 ? 1 : 0,
      ...args,
      turnId ?? null,
      turnId ?? null,
      ...args,
    ) as {
    mutationId: string;
    token: string | null;
    origin: string | null;
  }[];
  let routed = false;
  let quiet = false;
  for (const row of rows) {
    if (!row.origin) continue;
    const origin = JSON.parse(row.origin) as {
      kind: string;
      allowRecipientVoice?: boolean;
      routedPolicy?: { quiet: boolean };
    };
    if (
      origin.kind !== "thread_notification" &&
      !(origin.kind === "automatic_retry" && origin.routedPolicy)
    )
      continue;
    routed = true;
    // A steer consumed by a proven different root does not change that root's voice.
    if (root ? root === row.mutationId || root === row.token : true) {
      quiet ||=
        origin.kind === "thread_notification"
          ? !origin.allowRecipientVoice
          : origin.routedPolicy!.quiet;
    }
  }
  return { routed, quiet };
}
