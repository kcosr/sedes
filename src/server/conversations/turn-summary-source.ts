import { createHash } from "node:crypto";
import type { ConversationItem, ConversationTurn } from "../../shared/protocol/conversation.js";
import type { BackendItem } from "../../shared/protocol/backend.js";
import { threadReferenceDisplayText } from "../../shared/thread-references.js";
import { batchMemberDisplayText } from "../../shared/delivery-batch.js";
import { boundText } from "./payload-policy.js";

export interface SummarySourceTurn {
  readonly sourceDigest: string;
  readonly userText: string | null;
  readonly userTruncated: boolean;
  readonly replyText: string | null;
  readonly replyTruncated: boolean;
  readonly outcome: "completed" | "interrupted" | "failed";
  readonly failureMessage: string | null;
}

function ordinaryUserText(item: Extract<ConversationItem, { kind: "user_message" }>): string {
  if (item.batchMembers) return item.batchMembers.map(batchMemberDisplayText).join("\n\n");
  return item.content
    .flatMap((part) => {
      if (part.kind === "text") return [part.text.text];
      if (part.kind === "thread_reference_body") return [threadReferenceDisplayText(part.parts)];
      return [];
    })
    .join("\n");
}

/** The normalized message contract preserves full ordinary text. Phase and failure metadata do not identify a different response. */
export function summarySourceDigest(
  turn: ConversationTurn,
  items: Readonly<Record<string, ConversationItem>>,
): string | undefined {
  if (turn.status === "in_progress") return undefined;
  const hash = createHash("sha256");
  for (const id of turn.orderedItemIds) {
    const item = items[id];
    if (!item || item.turnId !== turn.id) return undefined;
    if (item.kind === "user_message" && item.batchMembers) {
      for (const member of item.batchMembers) hash.update(JSON.stringify([item.kind, batchMemberDisplayText(member)]));
    } else if (item.kind === "user_message" || item.kind === "assistant_message") {
      const text = item.kind === "user_message" ? ordinaryUserText(item) : item.markdown.text;
      hash.update(JSON.stringify([item.kind, text]));
    }
  }
  return hash.digest("hex");
}

type SourceAssistantMessage = Pick<
  Extract<BackendItem, { semanticKind: "assistant_message" }>,
  "responsePhase" | "markdown"
>;

/** Choose the ordinary answer before bounding text so progress cannot crowd it out. */
export function selectedReplyMessages<T extends SourceAssistantMessage>(assistant: readonly T[]): readonly T[] {
  const phase = assistant.some(item => item.responsePhase === "final" && item.markdown.text.trim())
    ? "final"
    : "unclassified";
  return assistant.filter(item => (item.responsePhase ?? "unclassified") === phase && item.markdown.text.trim());
}

export function selectedSummarySource(
  turn: ConversationTurn,
  items: Readonly<Record<string, ConversationItem>>,
  assistant: readonly SourceAssistantMessage[],
): SummarySourceTurn | undefined {
  const sourceDigest = summarySourceDigest(turn, items);
  if (!sourceDigest || turn.status === "in_progress") return undefined;
  const user = turn.orderedItemIds.map((id) => items[id]).find((item) => item?.kind === "user_message");
  const userBody = user && boundText(ordinaryUserText(user), 16_384);
  const selected = selectedReplyMessages(assistant).map(item => item.markdown.text);
  const reply = boundText(selected.join("\n\n"), 16_384);
  return {
    sourceDigest,
    outcome: turn.status,
    failureMessage: turn.failure?.message.text ?? null,
    userText: userBody?.text || null,
    userTruncated: userBody?.truncation?.truncated ?? false,
    replyText: reply.text || null,
    replyTruncated: reply.truncation?.truncated ?? false,
  };
}
