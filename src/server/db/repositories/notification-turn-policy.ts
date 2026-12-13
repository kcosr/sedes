import type Database from "better-sqlite3";
import { prepareCached } from "../prepared-statements.js";
import type { RequestScope } from "../../identity/identity-provider.js";
import type { ConversationInputRuntimeObservation } from "../../conversations/conversation-actor-manager.js";
import type { ProviderReplyContext, ProviderReplyTurnEvidence } from "../../conversations/provider-started-reply.js";
import { ConversationCreationProvenanceRepository } from "./conversation-creation-provenance-repository.js";

export type RoutedTurnPolicy = {
  readonly routed: boolean;
  readonly quiet: boolean;
  readonly callbackBound?: true;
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
  const policy = classifyInputs(turnInputs(database, scope, threadId, {
    turnId,
    observedTurnId: turnId ?? trusted?.sourceTurnId,
    ids,
    correlations,
    includeUnsettled: !root && !correlations.length,
  }), root);
  // Routing also considers unsettled sends. Only an exact match can silence voice:
  // another callback may be queued for a later turn in this same thread.
  if (!turnId) return policy;
  const callback = prepareCached(database, `
    SELECT 1 FROM thread_completion_callbacks c
    LEFT JOIN submission_completion_observations o
      ON o.tenant_id = c.tenant_id AND o.owner_principal_id = c.owner_principal_id
      AND o.application_thread_id = c.target_thread_id AND o.operation_id = c.target_operation_id
    WHERE c.tenant_id = @tenant AND c.owner_principal_id = @principal AND c.target_thread_id = @thread
      AND c.state IN ('registered', 'materialized')
      AND (o.application_turn_id = @turn OR (o.application_turn_id IS NULL AND (
        c.target_operation_id IN (SELECT value FROM json_each(@ids))
        OR o.backend_correlation IN (SELECT value FROM json_each(@correlations)))))
    LIMIT 1
  `).get({
    tenant: scope.tenantId, principal: scope.principalId, thread: threadId, turn: turnId,
    ids: JSON.stringify(ids), correlations: JSON.stringify(correlations),
  });
  return callback ? { ...policy, callbackBound: true } : policy;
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
  return prepareCached(database, `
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

type ProviderInput = Pick<InputProvenance, "agentControlled" | "origin">;

function inputOrigin(row: ProviderInput) {
  return row.origin ? JSON.parse(row.origin) as {
    readonly kind: string; readonly allowRecipientVoice?: boolean; readonly sourceFailureIdentity?: string;
    readonly routedPolicy?: { readonly quiet: boolean };
  } : undefined;
}

/** The return value is the routed input's voice setting, or undefined for an ordinary input. */
function routedInputQuiet(row: InputProvenance): boolean | undefined {
  const origin = inputOrigin(row);
  if (origin?.kind === "thread_notification") return !origin.allowRecipientVoice;
  if (origin?.kind === "automatic_retry") return origin.routedPolicy?.quiet;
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

/** A retry's stored failed-completion identity points to all accepted inputs on that failed turn,
 * including a Steer under its own operation ID and a first send made before binding. */
function providerInputsAreClean(database: Database.Database, scope: RequestScope, threadId: string, inputs: Iterable<ProviderInput>): boolean {
  let current = inputs;
  // A missing link, cycle or exceptionally deep history cannot grant onward routing.
  for (let depth = 0; depth < 32; depth++) {
    const failures = new Set<string>();
    for (const row of current) {
      const origin = inputOrigin(row);
      if (row.agentControlled || origin?.kind === "thread_notification") return false;
      if (origin?.kind === "automatic_retry") {
        if (origin.routedPolicy || !origin.sourceFailureIdentity) return false;
        failures.add(origin.sourceFailureIdentity);
      }
    }
    if (!failures.size) return true;
    const parents = prepareCached(database, `
      SELECT o.last_completion_identity AS failureIdentity,
        (q.initiating_agent_thread_id IS NOT NULL OR c.initiating_agent_thread_id IS NOT NULL) AS agentControlled,
        coalesce(q.input_origin_json, c.notification_origin_json) AS origin,
        (q.id IS NOT NULL OR c.attempt_id IS NOT NULL OR json_extract(steer.result_json, '$.source') = 'draft') AS identified
      FROM submission_completion_observations o
      LEFT JOIN mutation_receipts steer ON steer.tenant_id = o.tenant_id AND steer.principal_id = o.owner_principal_id
        AND steer.thread_id = o.application_thread_id AND steer.mutation_id = o.operation_id
        AND steer.operation_kind = 'conversation_steer' AND steer.result_code = 'accepted'
      LEFT JOIN queued_inputs q ON q.tenant_id = o.tenant_id AND q.owner_principal_id = o.owner_principal_id
        AND q.application_thread_id = o.application_thread_id AND
        (q.mutation_id = o.operation_id OR q.id = json_extract(steer.result_json, '$.queuedInputId'))
      LEFT JOIN conversation_creation_attempts c ON c.tenant_id = o.tenant_id AND c.owner_principal_id = o.owner_principal_id
        AND c.application_thread_id = o.application_thread_id AND c.phase = 'bound' AND c.force_reset_at IS NULL
        AND (c.mutation_id = o.operation_id OR c.reconciliation_token = o.operation_id OR c.retry_reconciliation_token = o.operation_id)
      WHERE o.tenant_id = ? AND o.owner_principal_id = ? AND o.application_thread_id = ? AND o.completion_outcome = 'failed'
        AND o.last_completion_identity IN (SELECT value FROM json_each(?))
    `).all(scope.tenantId, scope.principalId, threadId, JSON.stringify([...failures])) as
      (ProviderInput & { failureIdentity: string; identified: number | null })[];
    for (const parent of parents) {
      if (!parent.identified) return false;
      failures.delete(parent.failureIdentity);
    }
    if (failures.size) return false;
    current = parents;
  }
  return false;
}

/** A missing launch can only inherit a clean history from the exact, Sedes-created session. */
function hasCleanCreationHistory(database: Database.Database, scope: RequestScope, threadId: string): boolean {
  const provenance = new ConversationCreationProvenanceRepository(database);
  if (!provenance.matchesBinding(scope, threadId) || provenance.get(scope, threadId)?.creationKind !== "first_input")
    return false;
  const args = [scope.tenantId, scope.principalId, threadId] as const;
  const possible = database.prepare(`
    SELECT input_origin_json AS origin, initiating_agent_thread_id IS NOT NULL AS agentControlled
    FROM queued_inputs WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ?
      AND (initiating_agent_thread_id IS NOT NULL OR json_extract(input_origin_json, '$.kind') IN ('thread_notification', 'automatic_retry'))
    UNION ALL
    SELECT notification_origin_json, initiating_agent_thread_id IS NOT NULL
    FROM conversation_creation_attempts WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ?
      AND (initiating_agent_thread_id IS NOT NULL OR notification_origin_json IS NOT NULL)
  `).iterate(...args, ...args) as Iterable<ProviderInput>;
  return providerInputsAreClean(database, scope, threadId, possible);
}

/** Capture before the actor mailbox or recipient admission can let later input cross its dispatch boundary. */
export function captureProviderReplyInputPolicy(database: Database.Database, scope: RequestScope, threadId: string): ProviderReplyContext["inputPolicy"] {
  const possible = turnInputs(database, scope, threadId, {
    ids: [], correlations: [], includeUnsettled: true, providerReply: true,
  });
  return {
    // Keep potentially contributing retries even if their failed source is linked only after capture.
    possibleRoutedOperations: possible.filter(row => row.agentControlled ||
      ["thread_notification", "automatic_retry"].includes(inputOrigin(row)?.kind ?? "")).map(row => row.mutationId),
    cleanCreationHistory: hasCleanCreationHistory(database, scope, threadId),
  };
}

export function providerReplyCanRoute(database: Database.Database, scope: RequestScope, threadId: string,
  observation: Pick<ProviderReplyContext, "inputPolicy"> & {
    readonly source: ProviderReplyTurnEvidence; readonly launches: readonly ProviderReplyTurnEvidence[];
  }): boolean {
  const { source, launches, inputPolicy } = observation;
  if (!source.resolved || !source.settled || !prepareCached(database, `SELECT 1 FROM conversation_bindings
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
    if (!providerInputsAreClean(database, scope, threadId, rows)) return false;
  }
  return true;
}
