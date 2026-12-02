import type { InventoryRepository } from "../../db/repositories/inventory-repository.js";
import type { RequestScope } from "../../identity/identity-provider.js";
import {
  requireAdmittedResource,
  type TrustedEnvironmentAuthorityGrant,
} from "../environment/environment-authority.js";
import { CanonicalAgentToolRequestError } from "../invocation/canonical-agent-tool-request-error.js";

export function requireAdmittedThread(
  threads: Pick<InventoryRepository, "getThread">,
  scope: RequestScope,
  requestedThreadId: string | undefined,
  environmentAuthority: TrustedEnvironmentAuthorityGrant,
): string {
  const threadId = requestedThreadId ?? environmentAuthority.defaults.threadId;
  if (threadId === undefined) {
    throw new CanonicalAgentToolRequestError(
      "invalid_input",
      "Provide threadId when the caller has no default thread.",
    );
  }
  const thread = threads.getThread(scope, threadId).thread;
  requireAdmittedResource(environmentAuthority, {
    kind: "thread",
    id: thread.id,
    environmentId: thread.environmentId,
    projectId: thread.projectId,
    workspaceId: thread.workspaceId,
  });
  return threadId;
}
