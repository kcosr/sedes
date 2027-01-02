import {
  requestTools,
  requiredDelegationTools,
  type DelegationMode,
  type DelegationSettings,
  type UpdateDelegation,
} from "../../../shared/protocol/delegation.js";
import type { RequestScope } from "../../identity/identity-provider.js";
import { DomainError } from "../../domain/errors.js";
import { prepareCached } from "../prepared-statements.js";
import type { InventoryRepository } from "./inventory-repository.js";
import type { ThreadAgentToolPolicyRepository } from "./thread-agent-tool-policy-repository.js";
import type { ConversationOperationRepository } from "./conversation-operation-repository.js";

type Grant = { mode: DelegationMode; revision: number };

export class DelegationRepository {
  constructor(
    private readonly inventory: InventoryRepository,
    private readonly policies: Pick<ThreadAgentToolPolicyRepository, "get">,
    private readonly operations: Pick<ConversationOperationRepository, "recentDelegatedResponses">,
    private readonly changed: (scope: RequestScope) => void,
  ) {}

  private get db() {
    return this.inventory.database;
  }

  grant(scope: RequestScope, threadId: string): Grant {
    return (
      (prepareCached(
        this.db,
        `SELECT mode, revision FROM thread_delegation_settings
      WHERE tenant_id=? AND principal_id=? AND thread_id=?`,
      ).get(scope.tenantId, scope.principalId, threadId) as Grant | undefined) ?? { mode: "off", revision: 0 }
    );
  }

  read(scope: RequestScope, threadId: string): DelegationSettings {
    this.inventory.getInventory(scope, threadId);
    const policy = this.policies.get(scope, threadId);
    const missingTools = requestTools.filter((id) => !policy.enabled || !policy.enabledToolIds.includes(id));
    const answers = prepareCached(
      this.db,
      `SELECT application_thread_id AS threadId,
        initiating_agent_thread_id AS responderThreadId, created_at AS createdAt
      FROM queued_inputs
      WHERE tenant_id=? AND owner_principal_id=?
        AND (application_thread_id=? OR initiating_agent_thread_id=?)
        AND initiating_agent_thread_id IS NOT NULL AND json_extract(input_origin_json,'$.kind')='agent_question_response'
      ORDER BY created_at DESC LIMIT 10`,
    ).all(scope.tenantId, scope.principalId, threadId, threadId) as Array<{
      threadId: string;
      responderThreadId: string;
      createdAt: number;
    }>;
    const recent = [
      ...this.operations.recentDelegatedResponses(scope, threadId),
      ...answers.map((entry) => ({ ...entry, decision: "questionnaire" as const, reason: undefined })),
    ];
    const title = (id: string) => this.inventory.getThread(scope, id).thread.title.slice(0, 4096);
    return {
      ...this.grant(scope, threadId),
      missingTools,
      recent: recent
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((entry) => ({
          workerThreadId: entry.threadId,
          workerTitle: title(entry.threadId),
          responderThreadId: entry.responderThreadId,
          responderTitle: title(entry.responderThreadId),
          createdAt: new Date(entry.createdAt).toISOString(),
          decision: entry.decision === "questionnaire" ? "answer" : entry.decision,
          ...(entry.reason ? { reason: entry.reason } : {}),
          status: "accepted",
        })),
    };
  }

  update(scope: RequestScope, threadId: string, input: UpdateDelegation): DelegationSettings {
    const result = this.db.transaction(() => {
      const current = this.read(scope, threadId);
      if (current.revision !== input.expectedRevision) {
        throw new DomainError("conflict", "Worker request settings changed. Reopen the dialog and try again.");
      }
      if (current.mode === input.mode) return current;
      if (requiredDelegationTools(input.mode).some((id) => current.missingTools.includes(id))) {
        throw new DomainError("invalid_transition", "Enable the required Sedes tools on this coordinator first.");
      }
      prepareCached(
        this.db,
        `INSERT INTO thread_delegation_settings (tenant_id,principal_id,thread_id,mode,revision)
        VALUES (?,?,?,?,1) ON CONFLICT(tenant_id,principal_id,thread_id)
        DO UPDATE SET mode=excluded.mode,revision=revision+1`,
      ).run(scope.tenantId, scope.principalId, threadId, input.mode);
      return this.read(scope, threadId);
    })();
    if (result.revision !== input.expectedRevision) this.changed(scope);
    return result;
  }

  /** No grant is inherited from a template, a fork, or a saved policy. */
  workerGrant(scope: RequestScope, workerId: string) {
    const row = prepareCached(
      this.db,
      `SELECT g.thread_id AS callerId,g.mode,g.revision
      FROM thread_tool_creation_origins o JOIN thread_delegation_settings g
        ON g.tenant_id=o.tenant_id AND g.principal_id=o.owner_principal_id
        AND g.thread_id=o.initiating_agent_thread_id
      WHERE o.tenant_id=? AND o.owner_principal_id=? AND o.thread_id=?
        AND o.initiator_kind='thread_agent' AND g.mode<>'off' AND g.thread_id<>o.thread_id`,
    ).get(scope.tenantId, scope.principalId, workerId) as (Grant & { callerId: string }) | undefined;
    if (!row) return;
    const worker = this.inventory.getThread(scope, workerId);
    const caller = this.inventory.getThread(scope, row.callerId);
    if (worker.inventory.inventoryState === "archived" || caller.inventory.inventoryState === "archived") return;
    const policy = this.policies.get(scope, row.callerId);
    if (
      (worker.thread.projectId !== caller.thread.projectId && !policy.resourceScope.allowOtherProjects) ||
      (worker.thread.environmentId !== caller.thread.environmentId && !policy.resourceScope.allowOtherEnvironments)
    )
      return;
    return { ...row, policy, worker: worker.thread, caller: caller.thread };
  }

  /** An admitted Queue or Steer for a different turn cannot claim an open request. */
  consumedCallbacks(
    scope: RequestScope,
    workerId: string,
    callerId: string,
    operationIds: readonly string[],
    kind: "blocking" | "inbox",
  ) {
    return prepareCached(
      this.db,
      `SELECT c.id AS callbackId, c.state, c.target_operation_id AS operationId,
        o.backend_correlation AS correlation, o.application_turn_id AS turnId
      FROM thread_completion_callbacks c
      JOIN submission_completion_observations o
        ON o.tenant_id=c.tenant_id AND o.owner_principal_id=c.owner_principal_id
        AND o.application_thread_id=c.target_thread_id AND o.operation_id=c.target_operation_id
      WHERE c.tenant_id=? AND c.owner_principal_id=? AND c.target_thread_id=? AND c.caller_thread_id=?
        AND c.state IN ('registered','materialized')
        AND (?='inbox' OR (c.state='registered' AND o.completion_observed_at IS NULL))
        AND (o.operation_id IN (SELECT value FROM json_each(?)) OR o.backend_correlation IN (SELECT value FROM json_each(?)))`,
    ).all(
      scope.tenantId,
      scope.principalId,
      workerId,
      callerId,
      kind,
      JSON.stringify(operationIds),
      JSON.stringify(operationIds),
    ) as Array<{
      callbackId: string;
      operationId: string;
      correlation: string | null;
      turnId: string | null;
    }>;
  }

  associateQuestion(
    scope: RequestScope,
    workerId: string,
    requestId: string,
    turnId: string,
    callbackId: string,
    revision: number,
  ) {
    prepareCached(
      this.db,
      `UPDATE question_requests SET delegated_callback_id=?, delegated_revision=?, source_turn_id=?
      WHERE tenant_id=? AND principal_id=? AND thread_id=? AND id=? AND payload_json IS NOT NULL`,
    ).run(callbackId, revision, turnId, scope.tenantId, scope.principalId, workerId, requestId);
  }

  questionGrants(scope: RequestScope, workerId: string, callerId: string, revision: number) {
    return prepareCached(
      this.db,
      `SELECT q.id, q.source_turn_id AS turnId, c.id AS callbackId,
        o.completion_observed_at IS NOT NULL AND o.application_turn_id=q.source_turn_id AS completed
      FROM question_requests q JOIN thread_completion_callbacks c
        ON c.tenant_id=q.tenant_id AND c.owner_principal_id=q.principal_id
        AND c.target_thread_id=q.thread_id AND c.id=q.delegated_callback_id
      JOIN submission_completion_observations o
        ON o.tenant_id=c.tenant_id AND o.owner_principal_id=c.owner_principal_id
        AND o.application_thread_id=c.target_thread_id AND o.operation_id=c.target_operation_id
      WHERE q.tenant_id=? AND q.principal_id=? AND q.thread_id=? AND c.caller_thread_id=?
        AND q.delegated_revision=? AND q.payload_json IS NOT NULL AND c.state<>'cancelled'
        AND (o.application_turn_id IS NULL OR o.application_turn_id=q.source_turn_id)
        AND NOT EXISTS (
          SELECT 1 FROM submission_completion_observations other
          WHERE other.tenant_id=o.tenant_id AND other.owner_principal_id=o.owner_principal_id
            AND other.application_thread_id=q.thread_id AND other.application_turn_id=q.source_turn_id
            AND NOT EXISTS (SELECT 1 FROM thread_completion_callbacks same
              WHERE same.tenant_id=c.tenant_id AND same.owner_principal_id=c.owner_principal_id
                AND same.caller_thread_id=c.caller_thread_id AND same.target_thread_id=q.thread_id
                AND same.target_operation_id=other.operation_id AND same.state<>'cancelled')
        )`,
    ).all(scope.tenantId, scope.principalId, workerId, callerId, revision) as Array<{
      id: string;
      turnId: string;
      callbackId: string;
      completed: number | null;
    }>;
  }
}

export type WorkerGrant = NonNullable<ReturnType<DelegationRepository["workerGrant"]>>;
