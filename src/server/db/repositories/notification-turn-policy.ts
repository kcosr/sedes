import type Database from "better-sqlite3";
import type { RequestScope } from "../../identity/identity-provider.js";
import type { ConversationInputRuntimeObservation } from "../../conversations/conversation-actor-manager.js";
import type { ProviderReplyContext, ProviderReplyTurnEvidence } from "../../conversations/provider-started-reply.js";
import { ConversationCreationProvenanceRepository } from "./conversation-creation-provenance-repository.js";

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
  return classifyInputs(turnInputs(database, scope, threadId, {
    turnId,
    observedTurnId: turnId ?? trusted?.sourceTurnId,
    ids,
    correlations,
    includeUnsettled: !root && !correlations.length,
  }), root);
}

type InputProvenance = {
  mutationId: string;
  token: string | null;
  origin: string | null;
  agentControlled: number;
};

function turnInputs(database: Database.Database, scope: RequestScope, threadId: string, input: {
  readonly turnId?: string;
  readonly observedTurnId?: string;
  readonly ids: readonly string[];
  readonly correlations: readonly string[];
  readonly includeUnsettled: boolean;
  readonly providerReply?: boolean;
  readonly possibleRoutedOperations?: readonly string[];
}): InputProvenance[] {
  return database.prepare(`
    WITH possible AS (SELECT value AS id FROM json_each(@possible)),
    exact AS (
      SELECT value AS id FROM json_each(@ids)
      UNION SELECT operation_id FROM submission_completion_observations
      WHERE tenant_id = @tenant AND owner_principal_id = @principal AND application_thread_id = @thread
        AND (application_turn_id = @observedTurn OR backend_correlation IN (SELECT value FROM json_each(@correlations)))
    ), unsettled AS (
      SELECT operation_id FROM submission_completion_observations
      WHERE @includeUnsettled AND tenant_id = @tenant AND owner_principal_id = @principal AND application_thread_id = @thread
        AND completion_observed_at IS NULL
    )
    SELECT q.mutation_id AS mutationId, q.reconciliation_token AS token, q.input_origin_json AS origin,
      q.initiating_agent_thread_id IS NOT NULL AS agentControlled
    FROM queued_inputs q WHERE q.tenant_id = @tenant AND q.owner_principal_id = @principal AND q.application_thread_id = @thread
      AND q.state NOT IN ('failed', 'cancelled')
      AND (q.mutation_id IN exact OR q.reconciliation_token IN exact
        OR ((@possible IS NULL OR q.mutation_id IN possible) AND (
          q.mutation_id IN unsettled OR q.reconciliation_token IN unsettled
          OR (q.state IN ('dispatching','uncertain') AND (q.resolved_delivery_mode <> 'steer'
            OR json_extract(q.resolved_steer_target_json,'$.kind') = 'conversation'
            OR json_extract(q.resolved_steer_target_json,'$.turnId') = @turn OR @turn IS NULL)))))
    UNION ALL SELECT c.mutation_id, c.reconciliation_token, c.notification_origin_json, c.initiating_agent_thread_id IS NOT NULL
    FROM conversation_creation_attempts c WHERE c.tenant_id = @tenant AND c.owner_principal_id = @principal
      AND c.application_thread_id = @thread AND c.force_reset_at IS NULL
      AND (c.mutation_id IN exact OR (@providerReply AND (c.reconciliation_token IN exact OR c.retry_reconciliation_token IN exact))
        OR ((@possible IS NULL OR c.mutation_id IN possible) AND (
          c.mutation_id IN unsettled OR c.phase IN ('first_submission_started','accepted_unpersisted')
          OR (@providerReply AND (c.reconciliation_token IN unsettled OR c.retry_reconciliation_token IN unsettled
            OR (c.phase = 'recovery_required' AND c.reconciliation_token IS NOT NULL))))))
  `).all({
    tenant: scope.tenantId,
    principal: scope.principalId,
    thread: threadId,
    turn: input.turnId ?? null,
    observedTurn: input.observedTurnId ?? null,
    ids: JSON.stringify(input.ids),
    correlations: JSON.stringify(input.correlations),
    includeUnsettled: Number(input.includeUnsettled),
    providerReply: Number(input.providerReply === true),
    possible: input.possibleRoutedOperations ? JSON.stringify(input.possibleRoutedOperations) : null,
  }) as InputProvenance[];
}

/** The return value is the routed input's voice setting, or undefined for an ordinary input. */
function routedInputQuiet(row: InputProvenance): boolean | undefined {
  if (!row.origin) return;
  const origin = JSON.parse(row.origin) as {
    kind: string;
    allowRecipientVoice?: boolean;
    routedPolicy?: { quiet: boolean };
  };
  if (origin.kind === "thread_notification") return !origin.allowRecipientVoice;
  if (origin.kind === "automatic_retry") return origin.routedPolicy?.quiet;
}

function classifyInputs(rows: readonly InputProvenance[], root?: string): RoutedTurnPolicy {
  let routed = false;
  let quiet = false;
  for (const row of rows) {
    const inputQuiet = routedInputQuiet(row);
    if (inputQuiet === undefined) continue;
    routed = true;
    // A steer consumed by a proven different root does not change that root's voice.
    if (!root || root === row.mutationId || root === row.token) quiet ||= inputQuiet;
  }
  return { routed, quiet };
}

/** A missing launch can only inherit a clean history from the exact, Sedes-created session. */
function hasCleanCreationHistory(database: Database.Database, scope: RequestScope, threadId: string): boolean {
  const provenance = new ConversationCreationProvenanceRepository(database);
  if (!provenance.matchesBinding(scope, threadId) || provenance.get(scope, threadId)?.creationKind !== "first_input")
    return false;
  const args = [scope.tenantId, scope.principalId, threadId] as const;
  const possibleOrigin = database.prepare(`
    SELECT 1 FROM queued_inputs WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ?
      AND (initiating_agent_thread_id IS NOT NULL OR json_extract(input_origin_json, '$.kind') = 'thread_notification'
        OR json_type(input_origin_json, '$.routedPolicy') = 'object')
    UNION ALL
    SELECT 1 FROM conversation_creation_attempts WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ?
      AND (initiating_agent_thread_id IS NOT NULL OR notification_origin_json IS NOT NULL)
    LIMIT 1`).get(...args, ...args);
  return !possibleOrigin;
}

/** Capture before the actor mailbox or recipient admission can let later input cross its dispatch boundary. */
export function captureProviderReplyInputPolicy(database: Database.Database, scope: RequestScope, threadId: string): ProviderReplyContext["inputPolicy"] {
  const possible = turnInputs(database, scope, threadId, {
    ids: [], correlations: [], includeUnsettled: true, providerReply: true,
  });
  return {
    possibleRoutedOperations: possible.filter(row => row.agentControlled || routedInputQuiet(row) !== undefined).map(row => row.mutationId),
    cleanCreationHistory: hasCleanCreationHistory(database, scope, threadId),
  };
}

export function providerReplyCanRoute(database: Database.Database, scope: RequestScope, threadId: string,
  observation: Pick<ProviderReplyContext, "inputPolicy"> & {
    readonly source: ProviderReplyTurnEvidence; readonly launches: readonly ProviderReplyTurnEvidence[];
  }): boolean {
  const { source, launches, inputPolicy } = observation;
  if (!source.resolved || !source.settled || !database.prepare(`SELECT 1 FROM conversation_bindings
    WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ?`).get(scope.tenantId, scope.principalId, threadId))
    return false;
  if ((!launches.length || launches.some(launch => !launch.resolved)) && !inputPolicy.cleanCreationHistory)
    return false;
  for (const turn of [source, ...launches]) {
    if (!turn.resolved) continue;
    if (!turn.settled) return false;
    const rows = turnInputs(database, scope, threadId, {
      turnId: turn.applicationTurnId,
      observedTurnId: turn.applicationTurnId,
      ids: turn.inputOperationIds,
      correlations: turn.backendCorrelations,
      includeUnsettled: !turn.firstInputOperationId && !turn.backendCorrelations.length,
      providerReply: true,
      possibleRoutedOperations: inputPolicy.possibleRoutedOperations,
    });
    if (rows.some(row => row.agentControlled) || classifyInputs(rows, turn.firstInputOperationId).routed) return false;
  }
  return true;
}
