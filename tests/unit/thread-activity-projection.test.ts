import { describe, expect, it } from "vitest";
import {
  conversationItemSchema,
  historyPageSchema,
  normalizedThreadSnapshotSchema,
  type ConversationItem,
  type HistoryPage,
} from "../../src/shared/protocol/conversation.js";
import {
  projectConversationItemActivity,
  projectThreadEventEnvelopeActivity,
  projectThreadSnapshotActivity,
} from "../../src/server/conversations/thread-activity-projection.js";
import {
  MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES,
  serializedUtf8Bytes,
} from "../../src/shared/protocol/payload.js";
import { normalizedThreadSnapshot } from "../support/normalized-thread-snapshot.js";

const marker = "ACTIVITY_DETAIL_MUST_NOT_REACH_BROWSER";
const reasoningSummary = "Inspecting the server projection";
const base = {
  turnId: "turn-1",
  status: "completed" as const,
  revision: 7,
  startedAt: "2026-08-14T12:00:00.000Z",
  completedAt: "2026-08-14T12:00:01.000Z",
};

function detailedItems(): ConversationItem[] {
  return [
    {
      ...base,
      id: "reasoning",
      kind: "reasoning",
      summaryParts: [{ text: reasoningSummary }],
      markdown: { text: `${marker}:reasoning` },
    },
    {
      ...base,
      id: "command",
      kind: "command",
      phase: "completed",
      command: { text: `${marker}:command` },
      cwd: { text: `/${marker}/cwd` },
      output: { text: `${marker}:output` },
      exitCode: 0,
    },
    {
      ...base,
      id: "file-read",
      kind: "file_read",
      phase: "completed",
      path: { text: `${marker}/read.txt` },
      range: { startLine: 1, endLine: 2 },
      contentPreview: { text: `${marker}:read-preview` },
    },
    {
      ...base,
      id: "file-change-diff",
      kind: "file_change",
      phase: "completed",
      operation: "edit",
      effect: "applied",
      path: { text: `${marker}/before.ts` },
      destinationPath: { text: `${marker}/after.ts` },
      diff: {
        text: {
          text: `@@ -1 +1 @@\n-${marker}:old\n+${marker}:new\n`,
        },
      },
      additions: 1,
      deletions: 1,
    },
    {
      ...base,
      id: "file-change-preview",
      kind: "file_change",
      phase: "completed",
      operation: "write",
      effect: "applied",
      path: { text: `${marker}/written.ts` },
      contentPreview: { text: `${marker}:write-preview` },
    },
    {
      ...base,
      id: "file-change-replacement",
      kind: "file_change",
      phase: "completed",
      operation: "edit",
      effect: "applied",
      path: { text: `${marker}/replacement.ts` },
      replacement: {
        before: { text: `${marker}:replacement-before` },
        after: { text: `${marker}:replacement-after` },
      },
    },
    {
      ...base,
      id: "tool",
      kind: "tool",
      phase: "completed",
      toolName: { text: `${marker}:tool-name` },
      title: { text: `${marker}:tool-title` },
      category: "other",
      arguments: { text: `${marker}:tool-arguments` },
      result: {
        content: [{ kind: "text", value: { text: `${marker}:tool-result` } }],
        isError: false,
      },
    },
    {
      ...base,
      id: "mcp",
      kind: "mcp",
      phase: "completed",
      server: { text: `${marker}:mcp-server` },
      toolName: { text: `${marker}:mcp-tool` },
      arguments: { text: `${marker}:mcp-arguments` },
      result: {
        content: [{ kind: "text", value: { text: `${marker}:mcp-result` } }],
        isError: false,
      },
    },
    {
      ...base,
      id: "web-search",
      kind: "web_search",
      phase: "failed",
      status: "failed",
      query: { text: `${marker}:query` },
      result: {
        content: [{ kind: "text", value: { text: `${marker}:search-result` } }],
        isError: true,
      },
      error: {
        category: "unavailable",
        code: "search_failed",
        message: { text: `${marker}:error` },
      },
    },
  ].map((item) => conversationItemSchema.parse(item));
}

describe("thread activity viewer projection", () => {
  it("replaces every detailed activity kind with bounded metadata only", () => {
    for (const item of detailedItems()) {
      const before = JSON.stringify(item);
      const projected = projectConversationItemActivity(item, "summary");

      expect(projected).toEqual({
        id: item.id,
        turnId: item.turnId,
        kind: "activity_summary",
        activityKind: item.kind,
        status: item.status,
        revision: item.revision,
        ...(item.kind === "reasoning"
          ? { summaryParts: [{ text: reasoningSummary }] }
          : {}),
        startedAt: item.startedAt,
        completedAt: item.completedAt,
      });
      expect(JSON.stringify(projected)).not.toContain(marker);
      expect(JSON.stringify(item)).toBe(before);
      expect(conversationItemSchema.safeParse(projected).success).toBe(true);
    }
  });

  it("copies only explicit reasoning summary parts while omitting detailed content", () => {
    const reasoning = detailedItems()[0]!;
    const projected = projectConversationItemActivity(reasoning, "summary");

    expect(projected).toMatchObject({
      kind: "activity_summary",
      activityKind: "reasoning",
      summaryParts: [{ text: reasoningSummary }],
    });
    expect(projected).not.toHaveProperty("markdown");
    expect(projected).not.toHaveProperty("error");
  });

  it("preserves full activity and non-activity items by identity", () => {
    const activity = detailedItems()[0]!;
    const message = conversationItemSchema.parse({
      ...base,
      id: "assistant",
      kind: "assistant_message",
      markdown: { text: `${marker}:ordinary-message` },
    });

    expect(projectConversationItemActivity(activity, "full")).toBe(activity);
    expect(projectConversationItemActivity(message, "summary")).toBe(message);
  });

  it("is idempotent when a summary descriptor crosses the boundary again", () => {
    const first = projectConversationItemActivity(
      detailedItems()[0]!,
      "summary",
    );
    expect(projectConversationItemActivity(first, "summary")).toBe(first);
  });

  it("revalidates and rejects summary projections when expanding minimal web_search items crosses the 32 MiB limit", () => {
    const fullSnapshot = normalizedThreadSnapshot();
    const turnId = "turn-boundary";
    const searchItems = Array.from({ length: 20 }, (_, index) => ({
      id: `ws-${index}`,
      turnId,
      kind: "web_search" as const,
      status: "completed" as const,
      revision: 0,
      phase: "completed" as const,
    }));
    const orderedItemIds = [
      "pad-1",
      "pad-2",
      "pad-3",
      ...searchItems.map((item) => item.id),
    ];
    fullSnapshot.orderedTurnIds = [turnId];
    fullSnapshot.turnsById = {
      [turnId]: {
        id: turnId,
        status: "completed",
        endedBy: "agent_settled",
        revision: 0,
        orderedItemIds,
      },
    };
    fullSnapshot.forksByTurnId = {
      [turnId]: {
        sourceTurnId: turnId,
        expectedTurnRevision: 0,
        available: false,
        unavailableReason: { text: "Unavailable" },
      },
    };
    fullSnapshot.itemsById = {
      "pad-1": {
        id: "pad-1",
        turnId,
        kind: "assistant_message",
        status: "completed",
        revision: 0,
        markdown: { text: "x".repeat(12_000_000) },
      },
      "pad-2": {
        id: "pad-2",
        turnId,
        kind: "assistant_message",
        status: "completed",
        revision: 0,
        markdown: { text: "w".repeat(12_000_000) },
      },
      "pad-3": {
        id: "pad-3",
        turnId,
        kind: "assistant_message",
        status: "completed",
        revision: 0,
        markdown: { text: "" },
      },
      ...Object.fromEntries(searchItems.map((item) => [item.id, item])),
    };
    const remaining =
      MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES -
      serializedUtf8Bytes(fullSnapshot) -
      64;
    const pad3 = fullSnapshot.itemsById["pad-3"];
    if (pad3?.kind !== "assistant_message" || remaining <= 0) {
      throw new Error("unexpected boundary fixture");
    }
    pad3.markdown.text = "y".repeat(remaining);
    expect(normalizedThreadSnapshotSchema.safeParse(fullSnapshot).success).toBe(
      true,
    );
    expect(() => projectThreadSnapshotActivity(fullSnapshot, "summary")).toThrow(
      /exceeds the serialized byte limit/,
    );

    const page: HistoryPage = {
      orderedTurnIds: fullSnapshot.orderedTurnIds,
      turnsById: fullSnapshot.turnsById,
      itemsById: {
        ...fullSnapshot.itemsById,
        "pad-3": {
          ...pad3,
          markdown: { text: "" },
        },
      },
      summariesByTurnId: {},
      forkSource: fullSnapshot.forkSource,
      forksByTurnId: fullSnapshot.forksByTurnId,
    };
    const pageRemaining =
      MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES -
      serializedUtf8Bytes(page) -
      64;
    const pagePad3 = page.itemsById["pad-3"];
    if (pagePad3?.kind !== "assistant_message" || pageRemaining <= 0) {
      throw new Error("unexpected history page fixture");
    }
    pagePad3.markdown.text = "z".repeat(pageRemaining);
    expect(historyPageSchema.safeParse(page).success).toBe(true);
    expect(() =>
      projectThreadEventEnvelopeActivity(
        {
          eventId: "1",
          projectionGeneration: "gen-boundary",
          event: {
            type: "history_prepend",
            generation: "gen-boundary",
            page,
          },
        },
        "summary",
      ),
    ).toThrow(/exceeds the serialized byte limit/);
  });
});
