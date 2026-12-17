import type Database from "better-sqlite3";
import type { Request } from "express";
import type { ThreadRunState } from "../../../shared/protocol/conversation.js";
import type { BackendKind } from "../../backends/contracts.js";
import type { ThreadApplicationService } from "../../conversations/thread-application-service.js";
import type { ThreadAgentToolPolicyRepository } from "../../db/repositories/thread-agent-tool-policy-repository.js";
import type {
  IdentityProvider,
  RequestScope,
} from "../../identity/identity-provider.js";
import { CanonicalAgentToolRequestError } from "../invocation/canonical-inline-agent-tool-service.js";
import { DatabaseAgentToolSourceAuthority } from "./database-agent-tool-source-authority.js";
import type {
  AgentToolSourceContextResolver,
  ResolvedAgentToolSourceCapabilityContext,
} from "../http/agent-tool-http-service.js";
import type {
  AgentToolApplicationReader,
  ThreadStatusResult,
} from "../tools/agent-tool-readers.js";
import {
  requireAdmittedResource,
  type TrustedEnvironmentAuthorityGrant,
} from "../environment/environment-authority.js";
import {
  agentThreadAttentionColumns,
  projectAgentThreadAttention,
  type AgentThreadAttentionRow,
} from "./thread-attention-read.js";
import {
  projectThreadCreation,
  threadCreationColumns,
  threadCreationJoins,
  type AgentThreadCreationRow,
} from "./thread-creation-read.js";
import {
  projectThreadGroup,
  threadGroupMembershipJoins,
  type ThreadGroupMembershipRow,
} from "./thread-group-membership-read.js";
import { projectAgentThreadSnooze } from "./thread-snooze-presentation.js";

function activity(runState: ThreadRunState): ThreadStatusResult["activity"] {
  if (runState === "waiting_for_input" || runState === "waiting_for_approval") {
    return "waiting_for_input";
  }
  if (
    runState === "idle" ||
    runState === "failed" ||
    runState === "disconnected"
  ) {
    return "idle";
  }
  return "running";
}

/**
 * One scoped application reader for transport association and canonical
 * application reads. Thread, workspace, and backend facts come from one
 * server-owned join; no caller-provided scope participates in the lookup.
 */
export class DatabaseAgentToolApplicationReader
  implements AgentToolSourceContextResolver, AgentToolApplicationReader
{
  readonly #sources: DatabaseAgentToolSourceAuthority;

  constructor(
    readonly database: Database.Database,
    readonly identity: IdentityProvider<Request>,
    readonly threads: Pick<ThreadApplicationService, "snapshot">,
    sources: DatabaseAgentToolSourceAuthority,
  ) {
    this.#sources = sources;
  }

  async resolve(
    request: Request,
    sourceCapability: string,
    signal: AbortSignal,
  ): Promise<ResolvedAgentToolSourceCapabilityContext> {
    this.#assertOpen(signal);
    const scope = await this.identity.resolve(request);
    this.#assertOpen(signal);
    return this.#sources.resolveCapabilityInScope(
      scope,
      sourceCapability,
      signal,
    );
  }

  async readThreadStatus(
    scope: RequestScope,
    threadId: string,
    environmentAuthority: TrustedEnvironmentAuthorityGrant,
    signal: AbortSignal,
  ): Promise<ThreadStatusResult | undefined> {
    this.#assertOpen(signal);
    const source = this.#sources.resolveThread(scope, threadId);
    if (!source) return undefined;
    requireAdmittedResource(environmentAuthority, {
      kind: "thread",
      id: source.id,
      environmentId: source.environmentId,
      projectId: source.projectId,
      workspaceId: source.workspaceId,
    });
    const snapshot = await this.threads.snapshot(scope, threadId);
    this.#assertOpen(signal);
    const current = this.#sources.resolveThread(scope, threadId);
    if (!current) return undefined;
    requireAdmittedResource(environmentAuthority, {
      kind: "thread",
      id: current.id,
      environmentId: current.environmentId,
      projectId: current.projectId,
      workspaceId: current.workspaceId,
    });
    const creation = threadCreationJoins(environmentAuthority);
    const row = this.database
      .prepare(
        `
          SELECT backend.kind AS backendKind, principal.pinned,
            thread_group.id AS groupId, thread_group.name AS groupName,
            principal.inventory_state AS inventoryState, principal.turn_action AS pendingAction,
            principal.turn_action_notice AS turnActionNotice,
            principal.snoozed_until AS snoozedUntil,
            ${threadCreationColumns},
            ${agentThreadAttentionColumns}
          FROM application_threads AS thread
          JOIN thread_principal_state AS principal
            ON principal.tenant_id = thread.tenant_id
            AND principal.principal_id = thread.owner_principal_id
            AND principal.thread_id = thread.id
          ${threadGroupMembershipJoins}
          ${creation.sql}
          JOIN agent_backend_instances AS backend
            ON backend.tenant_id = thread.tenant_id
            AND backend.id = thread.backend_instance_id
          WHERE thread.tenant_id = ? AND thread.owner_principal_id = ?
            AND thread.id = ?
        `,
      )
      .get(...creation.parameters, scope.tenantId, scope.principalId, threadId) as
      | (ThreadGroupMembershipRow & AgentThreadAttentionRow & AgentThreadCreationRow & {
          readonly backendKind: BackendKind;
          readonly pinned: 0 | 1;
          readonly pendingAction: "park" | "settle" | null;
          readonly turnActionNotice: string | null;
          readonly inventoryState: ThreadStatusResult["lifecycle"];
          readonly snoozedUntil: number | null;
        })
      | undefined;
    if (!row) return undefined;
    return {
      threadId: source.id,
      backend: row.backendKind,
      pinned: row.pinned === 1,
      group: projectThreadGroup(row),
      lifecycle: row.inventoryState,
      ...(row.pendingAction && { pendingAction: row.pendingAction }),
      ...(row.turnActionNotice && { turnActionNotice: row.turnActionNotice }),
      ...projectAgentThreadSnooze(row),
      ...projectAgentThreadAttention(row),
      ...projectThreadCreation(row),
      activity: activity(snapshot.thread.runState),
    };
  }

  #assertOpen(signal: AbortSignal): void {
    if (signal.aborted) {
      throw new CanonicalAgentToolRequestError(
        "cancelled",
        "The agent-tool request was cancelled.",
      );
    }
  }
}
