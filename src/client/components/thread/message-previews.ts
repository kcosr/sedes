import type { ConversationItem, UserMessageItem } from "../../../shared/index.js";
import { expandDeliveryBatch } from "../../../shared/delivery-batch.js";
import { splitThreadReferenceText, threadReferenceDisplayText } from "../../../shared/thread-references.js";
import { contextExcerptSourceLabel } from "../../context-excerpts/context-excerpt-source-label.js";
import { stripAgentResultHeader } from "../conversation/input-origin-label.js";

const userPreviewLimit = 220;
export const assistantPreviewLimit = 480;

type UserMessagePreviews = {
  readonly userPreview: string;
  readonly agentPreview?: string;
};

const userPreviewCache = new WeakMap<UserMessageItem, UserMessagePreviews>();
const displayedMessages = new WeakMap<UserMessageItem, UserMessageItem[]>();

/** Keep each message's reference stable while its turn streams. */
export function displayedUserMessages(item: UserMessageItem): readonly UserMessageItem[] {
  const cached = displayedMessages.get(item);
  if (cached) return cached;
  const messages = expandDeliveryBatch(item);
  displayedMessages.set(item, messages);
  return messages;
}

const assistantPreviewCache = new WeakMap<
  Extract<ConversationItem, { kind: "assistant_message" }>,
  string
>();

export function collapsePreview(value: string, limit: number): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length <= limit) return collapsed;
  return `${collapsed.slice(0, limit - 1).trimEnd()}…`;
}

function markdownPreview(value: string): string {
  return value
    .replace(/```[^\n]*\n?/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}|>|[-+*]|\d+[.)])\s+/gm, "")
    .replace(/[*_~`]+/g, "");
}

export function userMessagePreview(item: UserMessageItem): string {
  return userMessagePreviews(item).userPreview;
}

export function userMessagePreviews(item: UserMessageItem): UserMessagePreviews {
  const cached = userPreviewCache.get(item);
  if (cached !== undefined) return cached;
  const text = messageTextForPreview(item);
  const kind = item.origin?.kind;
  // A callback header can exceed the preview limit. Remove it before clipping
  // only where the source is already displayed separately.
  const previews: UserMessagePreviews = {
    userPreview: collapsePreview(text, userPreviewLimit) || "Message",
    ...((kind === "agent_message" || kind === "agent_result" || kind === "agent_request" || kind === "agent_question_response") && {
      agentPreview: collapsePreview(
        markdownPreview(kind === "agent_result" ? stripAgentResultHeader(text) : text),
        userPreviewLimit,
      ) || "No text content",
    }),
  };
  userPreviewCache.set(item, previews);
  return previews;
}

function messageTextForPreview(item: UserMessageItem): string {
  if (item.batchMembers) return displayedUserMessages(item).map(userMessagePreview).join(" · ");
  if (item.origin?.kind === "question_response" || item.origin?.kind === "agent_question_response") {
    return item.origin.answers
      .map(({ question, answer }) => `${question}: ${answer}`)
      .join(" · ");
  }
  return item.content
    .map((part) => {
      if (part.kind === "thread_reference_body") return threadReferenceDisplayText(part.parts);
      if (part.kind === "text") {
        if (item.origin) return part.text.text;
        const { text, references } = splitThreadReferenceText(part.text.text);
        return text.trim() || (references.length > 0
          ? `Thread: ${references[0]!.title}${references.length > 1 ? ` (+${references.length - 1})` : ""}`
          : text);
      }
      if (part.kind === "skill") return `/${part.name.text}`;
      if (part.kind === "context_excerpt") {
        const path = contextExcerptSourceLabel(part.excerpt.source);
        const label = path.split("/").at(-1) ?? path;
        return `Context from ${label}: ${part.excerpt.note ?? part.excerpt.excerpt}`;
      }
      if (part.kind === "attachment") return part.attachment.fileName;
      if (part.kind === "task_context") return `Task: ${part.task.title}`;
      return part.alt?.text ?? part.fileName?.text ?? "Image attachment";
    })
    .join(" ");
}

export function assistantMessagePreview(
  item: Extract<ConversationItem, { kind: "assistant_message" }>,
): string {
  const cached = assistantPreviewCache.get(item);
  if (cached !== undefined) return cached;
  const preview = collapsePreview(
    markdownPreview(item.markdown.text),
    assistantPreviewLimit,
  );
  assistantPreviewCache.set(item, preview);
  return preview;
}
