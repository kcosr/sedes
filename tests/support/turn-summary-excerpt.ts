import type { ContextExcerpt } from "../../src/shared/protocol/context-excerpts.js";

export const turnSummaryExcerpt = {
  id: "ae461141-f2ca-44e2-aefd-c629b08e1d50",
  excerpt: "Which deployment should we verify first?",
  note: "Start with this question.",
  source: {
    kind: "turn_summary",
    threadId: "c571a409-42b4-4783-ab73-08e8b551fcd1",
    turnId: "source-turn-3",
    summaryRevision: 3,
    quoteKind: "question",
  },
  locator: { kind: "text_quote", prefix: "Next steps. ", sourceStartLine: 2, sourceEndLine: 2 },
} satisfies ContextExcerpt;
