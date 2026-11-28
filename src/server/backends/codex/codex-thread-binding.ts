import { bindingMismatch } from "./codex-read-errors.js";
import type { CodexThread } from "./codex-c1-protocol.js";

export const CODEX_DISCOVERY_SOURCE_KINDS = [
  "cli",
  "vscode",
  "exec",
  "appServer",
  "unknown",
] as const;

export function isCodexDiscoverableThread(
  thread: CodexThread,
  canonicalWorkspacePath: string,
): boolean {
  return (
    thread.cwd === canonicalWorkspacePath &&
    !thread.ephemeral &&
    thread.parentThreadId === null &&
    typeof thread.source === "string" &&
    CODEX_DISCOVERY_SOURCE_KINDS.includes(
      thread.source as (typeof CODEX_DISCOVERY_SOURCE_KINDS)[number],
    )
  );
}

export function assertThreadBinding(
  thread: CodexThread,
  threadId: string,
  canonicalWorkspacePath: string,
): void {
  if (
    thread.id !== threadId ||
    !isCodexDiscoverableThread(thread, canonicalWorkspacePath)
  ) {
    throw bindingMismatch();
  }
}

export function isEmptyPaginatedRoot(thread: CodexThread): boolean {
  return (
    thread.historyMode === "paginated" &&
    thread.status.type === "idle" &&
    thread.preview === "" &&
    thread.turns.length === 0 &&
    thread.forkedFromId === null &&
    thread.parentThreadId === null
  );
}
