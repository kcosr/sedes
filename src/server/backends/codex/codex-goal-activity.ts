import type { CodexSharedClientFacade } from "./codex-client-facade.js";
import { codexThreadGoalGetMethod } from "./codex-goal-protocol.js";
import { bindingMismatch } from "./codex-read-errors.js";
import type { CodexRpcRequestOptions } from "./rpc/codex-rpc-client.js";
import { CodexRpcRemoteError } from "./rpc/errors.js";

export function isCodexGoalReadDisabled(error: unknown): error is CodexRpcRemoteError {
  return error instanceof CodexRpcRemoteError && error.method === "thread/goal/get" &&
    error.code === -32600 && error.message === "goals feature is disabled";
}

/** A disabled goals feature cannot execute a goal on this server generation. */
export async function hasActiveCodexGoal(
  client: Pick<CodexSharedClientFacade, "requestWithReceipt">, threadId: string,
  options: CodexRpcRequestOptions, assertGeneration: (generation: number) => void,
): Promise<boolean> {
  try {
    const receipt = await client.requestWithReceipt(codexThreadGoalGetMethod, { threadId }, options);
    assertGeneration(receipt.generation);
    const goal = receipt.result.goal;
    if (goal && goal.threadId !== threadId) throw bindingMismatch();
    return goal?.status === "active";
  } catch (error) {
    if (!isCodexGoalReadDisabled(error)) throw error;
    assertGeneration(error.generation);
    return false;
  }
}
