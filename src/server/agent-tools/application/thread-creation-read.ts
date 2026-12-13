import {
  resourceWithinScope,
  type TrustedEnvironmentAuthorityGrant,
} from "../environment/environment-authority.js";

export interface AgentThreadCreationFields {
  readonly createdBy?:
    | { readonly kind: "thread"; readonly threadId: string; readonly title: string }
    | { readonly kind: "principal_client" };
  readonly savedAgent?: { readonly id: string; readonly name: string };
}

export interface AgentThreadCreationRow {
  readonly initiatorKind: "thread_agent" | "principal_client" | null;
  readonly creatorId: string | null;
  readonly creatorTitle: string | null;
  readonly savedAgentId: string | null;
  readonly savedAgentName: string | null;
}

export const threadCreationColumns = `
  origin.initiator_kind AS initiatorKind,
  creator.id AS creatorId, creator.title AS creatorTitle,
  saved.agent_id AS savedAgentId, saved.agent_name AS savedAgentName`;

/**
 * Both reads use the creator's current location and the caller's full grant.
 * The requested list scope selects children. Keep the child if its creator
 * is hidden and only filter on the scoped creator.id.
 */
export function threadCreationJoins(grant: TrustedEnvironmentAuthorityGrant) {
  const environments = grant.admittedEnvironmentIds.filter((id) =>
    resourceWithinScope({ kind: "environment", id, environmentId: id }, grant),
  );
  const ownProject = grant.defaults.kind === "thread_agent" && !grant.resourceScope?.allowOtherProjects;
  return {
    sql: `
      LEFT JOIN thread_saved_agent_origins AS saved
        ON saved.tenant_id = thread.tenant_id
        AND saved.owner_principal_id = thread.owner_principal_id
        AND saved.thread_id = thread.id
      LEFT JOIN thread_tool_creation_origins AS origin
        ON origin.tenant_id = thread.tenant_id
        AND origin.owner_principal_id = thread.owner_principal_id
        AND origin.thread_id = thread.id
      LEFT JOIN application_threads AS creator
        ON creator.tenant_id = origin.tenant_id
        AND creator.owner_principal_id = origin.owner_principal_id
        AND creator.id = origin.initiating_agent_thread_id
        AND creator.environment_id IN (${environments.map(() => "?").join(", ")})
        ${ownProject ? `AND EXISTS (
          SELECT 1 FROM workspaces AS location
          WHERE location.tenant_id = creator.tenant_id
            AND location.owner_principal_id = creator.owner_principal_id
            AND location.id = creator.workspace_id
            AND location.project_id = ?
        )` : ""}`,
    parameters: ownProject ? [...environments, grant.defaults.projectId] : environments,
  };
}

export function projectThreadCreation(row: AgentThreadCreationRow): AgentThreadCreationFields {
  const saved = row.savedAgentId !== null && row.savedAgentName !== null
    ? { savedAgent: { id: row.savedAgentId, name: row.savedAgentName } }
    : {};
  if (row.initiatorKind === "principal_client") {
    return { ...saved, createdBy: { kind: "principal_client" } };
  }
  if (row.creatorId !== null && row.creatorTitle !== null) {
    return { ...saved, createdBy: { kind: "thread", threadId: row.creatorId, title: row.creatorTitle } };
  }
  return saved;
}
