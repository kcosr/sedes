import { threadTitleInputSchema } from "../../../shared/protocol/api.js";
import { mutationIdSchema } from "../../../shared/protocol/domain.js";
import type { ThreadMutationGateway } from "../../conversations/thread-mutation-gateway.js";
import type { AgentThreadDirectSendResult } from "../../conversations/thread-mutation-gateway.js";
import type { RequestScope } from "../../identity/identity-provider.js";
import type { InventoryRepository } from "../../db/repositories/inventory-repository.js";
import type { TrustedEnvironmentAuthorityGrant } from "../environment/environment-authority.js";
import type { ToolInitiator } from "../contracts/tool-initiator.js";
import { CanonicalAgentToolRequestError } from "../invocation/canonical-agent-tool-request-error.js";
import { requireAdmittedThread } from "./require-admitted-thread.js";

export type AgentThreadDirectSendInput = {
  readonly initiator: ToolInitiator;
  readonly targetThreadId: string;
  readonly message: string;
  readonly callback?: boolean;
  readonly mutationId: string;
  readonly environmentAuthority: TrustedEnvironmentAuthorityGrant;
};

export interface ThreadRenameToolInput {
  readonly threadId?: string;
  readonly title: string;
  readonly mutationId: string;
}

export type ThreadRenameToolResult = {
  readonly threadId: string;
  readonly mutationId: string;
} & (
  | { readonly status: "accepted" }
  | { readonly status: "recovery_required"; readonly retryable: boolean }
);

/** Canonical-tool application facade; provider and HTTP details stay below it. */
export class AgentThreadControlService {
  constructor(
    readonly gateway: Pick<ThreadMutationGateway, "sendDirect" | "renameForAgent">,
    readonly inventory: Pick<InventoryRepository, "getThread">,
  ) {}

  sendDirect(
    scope: RequestScope,
    input: AgentThreadDirectSendInput,
  ): Promise<AgentThreadDirectSendResult> {
    if (input.callback === true && input.initiator.kind !== "thread_agent") {
      throw new CanonicalAgentToolRequestError(
        "permission_denied",
        "Completion callbacks are available only to thread-agent callers.",
      );
    }
    requireAdmittedThread(this.inventory, scope, input.targetThreadId, input.environmentAuthority);
    return this.gateway.sendDirect(scope, {
      initiator: input.initiator,
      targetThreadId: input.targetThreadId,
      message: input.message,
      callback: input.callback === true,
      mutationId: input.mutationId,
    });
  }

  async rename(
    scope: RequestScope,
    input: ThreadRenameToolInput & {
      readonly environmentAuthority: TrustedEnvironmentAuthorityGrant;
      readonly abortSignal: AbortSignal;
    },
  ): Promise<ThreadRenameToolResult> {
    const mutationId = mutationIdSchema.parse(input.mutationId);
    const title = threadTitleInputSchema.parse(input.title);
    const threadId = requireAdmittedThread(this.inventory, scope, input.threadId, input.environmentAuthority);
    const result = await this.gateway.renameForAgent(scope, threadId, { kind: "rename", mutationId, title }, () => {
      input.abortSignal.throwIfAborted();
      requireAdmittedThread(this.inventory, scope, threadId, input.environmentAuthority);
    });
    return result.status === "accepted"
      ? { threadId, mutationId, status: "accepted" }
      : { threadId, mutationId, status: "recovery_required", retryable: result.retryable };
  }
}

export type { AgentThreadDirectSendResult };
