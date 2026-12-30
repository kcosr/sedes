import type { ClassifiedAssistantResult } from "../../shared/protocol/completion-result.js";
import type { BackendItem } from "../../shared/protocol/backend.js";
import type { BoundedText } from "../../shared/protocol/payload.js";
import { hasVisibleText } from "../../shared/visible-text.js";
import { boundText } from "./payload-policy.js";
import type { ConversationProjector, ProjectedConversationTimeline } from "./conversation-projector.js";

/**
 * Projects the immutable, backend-neutral text carried by an authoritative
 * completion observation. Only ordinary assistant messages are callback
 * output; reasoning, plans, tools, and later tool-only enrichment remain
 * transcript evidence rather than model-visible callback content.
 */
export function projectAuthoritativeCompletionResult(input: {
  readonly backendTurnId: string;
  readonly timeline: ProjectedConversationTimeline;
  readonly matchesApplicationTurnId: (
    backendTurnId: string,
    applicationTurnId: string,
  ) => boolean;
}): {
  readonly applicationTurnId: string;
  readonly result: BoundedText;
} {
  const matchingTurnIds = input.timeline.orderedTurnIds.filter(
    (applicationTurnId) =>
      input.matchesApplicationTurnId(
        input.backendTurnId,
        applicationTurnId,
      ),
  );
  if (matchingTurnIds.length !== 1) {
    throw new Error("authoritative_completion_turn_unresolved");
  }
  const applicationTurnId = matchingTurnIds[0]!;
  const turn = input.timeline.turnsById[applicationTurnId];
  if (!turn) {
    throw new Error("authoritative_completion_turn_unresolved");
  }
  const assistantText = turn.orderedItemIds
    .map((itemId) => input.timeline.itemsById[itemId])
    .filter(
      (item) => item !== undefined && item.kind === "assistant_message",
    )
    .map((item) => item.markdown.text)
    .filter((text) => text.length > 0)
    .join("\n\n");
  return {
    applicationTurnId,
    result: boundText(assistantText),
  };
}

/** Reserve space for the answer before progress, including backends that leave their answer unclassified. */
export function projectClassifiedAssistantResult(
  items: readonly Extract<BackendItem, { semanticKind: "assistant_message" }>[],
): ClassifiedAssistantResult {
  const result: ClassifiedAssistantResult = {
    provisional: null,
    partial: null,
    final: null,
    unclassified: null,
  };
  let remaining = 16_384;
  const hasFinal = items.some(item => item.responsePhase === "final" && hasVisibleText(item.markdown.text));
  const priority = hasFinal
    ? ["final", "partial", "provisional", "unclassified"] as const
    : ["unclassified", "partial", "provisional", "final"] as const;
  for (const phase of priority) {
    const messages = items.filter(
      (item) => (item.responsePhase ?? "unclassified") === phase,
    );
    if (messages.length === 0) continue;
    const text = messages
      .map((item) => item.markdown.text)
      .filter(Boolean)
      .join("\n\n");
    const bounded = boundText(text, remaining);
    // Keep blank text verbatim when it fits. Clipping it must not invent a truncation announcement.
    if (bounded.truncation && !hasVisibleText(text)) {
      result[phase] = { text: "" };
      continue;
    }
    result[phase] = bounded;
    remaining -= Buffer.byteLength(bounded.text, "utf8");
  }
  return result;
}

export function projectedCompletion(projector: ConversationProjector, backendTurnId: string, timeline = projector.timeline()) {
  return {
    ...projectAuthoritativeCompletionResult({
      backendTurnId,
      timeline,
      matchesApplicationTurnId: (backendId, applicationId) => projector.matchesApplicationTurnId(backendId, applicationId),
    }),
    classifiedResult: projectClassifiedAssistantResult(projector.assistantItemsForTurn(backendTurnId)),
  };
}
