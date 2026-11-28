import { MessageSquareText } from "lucide-react";
import { useMemo, useSyncExternalStore, type ReactNode } from "react";
import { getHighlightQuestions, subscribeHighlightQuestions } from "../../app/settings.js";
import {
  ConversationMessageSelectionSurface, conversationMessageSelectableTextProps,
} from "../../context-excerpts/ConversationMessageSelectionSurface.js";
import { assistantQuestionNoteLabel, assistantQuestionRanges } from "../conversation/assistant-questions.js";

export function TurnSummaryRow({ threadId, turnId, revision, text, anchorItemId }: {
  threadId: string; turnId: string; revision: number; text: string; anchorItemId?: string;
}): React.JSX.Element {
  const highlightQuestions = useSyncExternalStore(subscribeHighlightQuestions, getHighlightQuestions);
  const content = useMemo(() => {
    if (!highlightQuestions) return text;
    const nodes: ReactNode[] = [];
    let from = 0;
    for (const { start, end } of assistantQuestionRanges(text)) {
      const question = text.slice(start, end);
      nodes.push(text.slice(from, start), <span key={start} data-assistant-question={start}>
        <span data-assistant-question-text="">{question}</span>
        <button type="button" data-assistant-question-note="" aria-label={assistantQuestionNoteLabel(question)} title="Add note">
          <MessageSquareText size={13} aria-hidden="true" />
        </button>
      </span>);
      from = end;
    }
    nodes.push(text.slice(from));
    return nodes;
  }, [highlightQuestions, text]);

  return <div className="conversation-item turn-summary-copy" data-item-id={anchorItemId} aria-label="Turn summary">
    <article className="message-row assistant">
      <ConversationMessageSelectionSurface className="message-body"
        source={{ kind: "turn_summary", threadId, turnId, summaryRevision: revision }}
        enabled selectionKind="plain_text" questionNotes={highlightQuestions}>
        <div className="streaming-text turn-summary-text" {...conversationMessageSelectableTextProps}>{content}</div>
      </ConversationMessageSelectionSurface>
    </article>
  </div>;
}
