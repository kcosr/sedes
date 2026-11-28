import type { ContextExcerpt } from "../../shared/index.js";

export function contextExcerptSourceLabel(source: ContextExcerpt["source"]): string {
  switch (source.kind) {
    case "conversation_diff":
      return source.destinationPath ?? source.path;
    case "workspace_diff":
      return source.newPath ?? source.oldPath ?? "Changed file";
    case "workspace_file":
      return source.path;
    case "conversation_message":
      return "Conversation message";
    case "turn_summary":
      return "Turn summary";
  }
}
