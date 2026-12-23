import { useContext, useState, useSyncExternalStore } from "react";
import type { AssistantMessageItem } from "../../../shared/index.js";
import { getHighlightQuestions, subscribeHighlightQuestions } from "../../app/settings.js";
import {
  ConversationMessageSelectionSurface,
  type ConversationMessageSelectionSource,
} from "../../context-excerpts/ConversationMessageSelectionSurface.js";
import { ProgressiveMarkdown } from "./ProgressiveMarkdown.js";
import { TextHighlightContext } from "./text-highlights.js";

export function AssistantReplyBody({ children, source, status }: {
  readonly children: string;
  readonly source: ConversationMessageSelectionSource;
  readonly status: AssistantMessageItem["status"];
}): React.JSX.Element {
  const streaming = status === "streaming";
  const [presentationActive, setPresentationActive] = useState(streaming);
  const highlightQuestionsEnabled = useSyncExternalStore(subscribeHighlightQuestions, getHighlightQuestions);
  const highlightQuestions = highlightQuestionsEnabled && status === "completed";
  const textHighlights = useContext(TextHighlightContext);

  return (
    <ConversationMessageSelectionSurface
      className="message-body"
      enabled={!streaming && !presentationActive}
      source={source}
      selectionKind="markdown"
      questionNotes={highlightQuestions}
    >
      <ProgressiveMarkdown
        copyCodeBlocks
        copyFileReferences
        highlightQuestions={highlightQuestions}
        textHighlights={status === "completed" ? textHighlights : undefined}
        onPresentationActiveChange={setPresentationActive}
        sourcePositionMetadata={!streaming}
        streaming={streaming}
      >
        {children}
      </ProgressiveMarkdown>
    </ConversationMessageSelectionSurface>
  );
}
