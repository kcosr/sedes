import type { CodexSharedClientFacade } from "./codex-client-facade.js";
import { type CodexThreadStatus, codexThreadReadMethod, codexThreadTurnsListMethod, codexThreadUnsubscribeMethod } from "./codex-c1-protocol.js";
import { hasActiveCodexGoal } from "./codex-goal-activity.js";
import { CODEX_HISTORY_TIMEOUT_MILLISECONDS } from "./codex-history-timeouts.js";
import { codexError, mapCodexReadError } from "./codex-read-errors.js";
import { assertThreadBinding, isEmptyPaginatedRoot } from "./codex-thread-binding.js";
import { isCodexNativeArchiveThreadMissing } from "./codex-native-archive.js";
import { CodexRpcRemoteError } from "./rpc/errors.js";

export async function releaseCodexThreadResidency(
  client: Pick<CodexSharedClientFacade, "requestWithReceipt">, lifecycle: CodexSharedClientFacade["lifecycleSnapshot"],
  threadId: string, workspace: string, request: { purpose: "cleanup" | "tool_refresh" } | {
    purpose: "archive";
    signal: AbortSignal; inspectionOnly?: boolean; markObserved(): void; beforeUnsubscribe?(): void; onUnsubscribe?(generation: number): void;
  },
): Promise<"released" | "busy"> {
  const archive = request.purpose === "archive" ? request : undefined;
  const options = { timeoutMilliseconds: CODEX_HISTORY_TIMEOUT_MILLISECONDS, signal: archive?.signal };
  try {
    const inspected = await client.requestWithReceipt(
      codexThreadReadMethod,
      { threadId, includeTurns: false },
      options,
    ).catch(error => {
      if (archive && error instanceof CodexRpcRemoteError && isCodexNativeArchiveThreadMissing(error, threadId) &&
          lifecycle().state === "ready" &&
          error.generation === lifecycle().generation) return undefined;
      throw error;
    });
    if (!inspected) return "released";
    assertThreadBinding(inspected.result.thread, threadId, workspace);
    archive?.markObserved();
    const generation = inspected.generation;
    const assertGeneration = (received: number) => {
      const current = lifecycle();
      if (received !== generation || current.generation !== generation || current.state !== "ready") {
        throw codexError("unavailable", "Codex changed connection while releasing the thread's tool configuration.",
          "codex_residency_release_generation_changed", true);
      }
    };
    assertGeneration(generation);
    // A loaded systemError thread accepts unsubscribe but ignores config on
    // resume. Archive and location removal only need to release the thread.
    const canRelease = (status: CodexThreadStatus) => {
      if (request.purpose === "tool_refresh" && status.type === "systemError") {
        throw codexError("invalid_state",
          "Codex retained this thread after a failed turn. Tool settings were not saved. Retry after a successful turn or after Codex unloads the thread.",
          "codex_residency_refresh_after_failure", true);
      }
      return status.type !== "active";
    };
    if (!canRelease(inspected.result.thread.status)) return "busy";
    // A newly created native thread may still exist only in memory. Prove
    // that its history is materialized before dropping the subscription;
    // otherwise the next resume can fail with "no rollout found".
    let materialized = true;
    try {
      if (inspected.result.thread.historyMode === "paginated") {
        const history = await client.requestWithReceipt(
          codexThreadTurnsListMethod,
          { threadId, limit: 1, sortDirection: "desc", itemsView: "notLoaded" },
          options,
        );
        assertGeneration(history.generation);
      } else {
        const history = await client.requestWithReceipt(
          codexThreadReadMethod,
          { threadId, includeTurns: true },
          options,
        );
        assertGeneration(history.generation);
        assertThreadBinding(history.result.thread, threadId, workspace);
        if (!canRelease(history.result.thread.status)) return "busy";
      }
    } catch (error) {
      const thread = inspected.result.thread;
      // Codex's paginated store can report an unsupported list while an empty
      // thread is still in memory. Keep its subscription and inspect goal activity.
      if (archive && isEmptyPaginatedRoot(thread) && error instanceof CodexRpcRemoteError &&
          error.method === "thread/turns/list" && error.code === -32601 && error.message === "list_turns is not supported yet") {
        assertGeneration(error.generation);
        const confirmed = await client.requestWithReceipt(codexThreadReadMethod, { threadId, includeTurns: false }, options);
        assertGeneration(confirmed.generation);
        assertThreadBinding(confirmed.result.thread, threadId, workspace);
        if (confirmed.result.thread.status.type === "active") return "busy";
        if (!isEmptyPaginatedRoot(confirmed.result.thread)) throw error;
        materialized = false;
      } else if (error instanceof CodexRpcRemoteError && /(?:not materialized yet|no rollout found)/iu.test(error.message)) {
        if (!archive) throw codexError("invalid_state", "Send the first message before changing tools on this Codex conversation.",
          "codex_residency_history_unmaterialized", false, error);
        const historyMethod = inspected.result.thread.historyMode === "paginated" ? "thread/turns/list" : "thread/read";
        if (error.method !== historyMethod || ![-32600, -32603].includes(error.code) || ![
          "thread not materialized yet",
          `no rollout found for thread id ${threadId}`,
          `thread ${threadId} is not materialized yet; ${historyMethod} is unavailable before first user message`,
        ].includes(error.message)) throw error;
        assertGeneration(error.generation);
        materialized = false;
      } else throw error;
    }
    if (await hasActiveCodexGoal(client, threadId, options, assertGeneration)) return "busy";
    if (!materialized || archive?.inspectionOnly) return "released";
    archive?.signal.throwIfAborted();
    archive?.beforeUnsubscribe?.();
    const unsubscribed = await client.requestWithReceipt(
      codexThreadUnsubscribeMethod,
      { threadId },
      options,
    );
    assertGeneration(unsubscribed.generation);
    archive?.onUnsubscribe?.(unsubscribed.generation);
    // This releases Sedes's subscription only. Codex can retain an idle
    // thread after unsubscribe; the next native resume rebuilds its config
    // unless a separate native client is still subscribed to the same thread.
    // Persistent hosts invalidate their cached configuration on this receipt.
    return "released";
  } catch (error) {
    throw mapCodexReadError(error);
  }
}
