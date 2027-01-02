import type { DeliveryInputOrigin } from "../../../shared/protocol/conversation.js";

/** Previews with a separate source label only need the result body. */
export function stripAgentResultHeader(text: string): string {
  return text.replace(/^Agent result from .+? \([^\n)]+\):\s*/iu, "");
}

export function inputOriginLabel(origin: DeliveryInputOrigin, includeSource = true): string {
  if (origin.kind === "automatic_retry") return "Automatic retry";
  if (origin.kind === "realtime_voice") return "Realtime voice";
  if (origin.kind === "question_response") return "Question answered";
  if (origin.kind === "page_response") return `Page response · ${origin.title} · Revision ${origin.revision}`;
  const label = {
    agent_message: "Agent message",
    agent_result: "Agent result",
    agent_request: "Agent needs input",
    agent_question_response: "Agent answer",
    thread_notification: "Thread notification",
  }[origin.kind];
  return includeSource ? `${label} · ${origin.sourceThreadLabel.text}` : label;
}
