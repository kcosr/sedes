import { AssistantReplyBody } from "../conversation/AssistantReplyBody.js";

export function TurnSummaryRow({ threadId, turnId, revision, text, anchorItemId }: {
  threadId: string; turnId: string; revision: number; text: string; anchorItemId?: string;
}): React.JSX.Element {
  return (
    <div className="conversation-item turn-summary-copy" data-item-id={anchorItemId} aria-label="Turn summary">
      <article className="message-row assistant">
        <AssistantReplyBody
          source={{ kind: "turn_summary", threadId, turnId, summaryRevision: revision }}
          status="completed"
        >
          {text}
        </AssistantReplyBody>
      </article>
    </div>
  );
}
