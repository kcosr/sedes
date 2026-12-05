import type {
  ActivityDetailMode,
  ConversationItem,
  HistoryPage,
  NormalizedThreadSnapshot,
  ThreadEventEnvelope,
  ThreadHistorySeekResult,
} from "../../shared/protocol/conversation.js";
import {
  historyPageSchema,
  normalizedThreadSnapshotSchema,
  threadHistorySeekResultSchema,
} from "../../shared/protocol/conversation.js";
import { serializedUtf8Bytes } from "../../shared/protocol/payload.js";

type DetailedActivityItem = Extract<
  ConversationItem,
  {
    readonly kind:
      | "reasoning"
      | "command"
      | "file_read"
      | "file_change"
      | "tool"
      | "mcp"
      | "web_search";
  }
>;

const activityKinds = new Set<ConversationItem["kind"]>([
  "reasoning",
  "command",
  "file_read",
  "file_change",
  "tool",
  "mcp",
  "web_search",
]);

export function isDetailedActivityItem(
  item: ConversationItem,
): item is DetailedActivityItem {
  return activityKinds.has(item.kind);
}

export function projectConversationItemActivity(
  item: ConversationItem,
  detail: ActivityDetailMode,
): ConversationItem {
  if (detail === "full" || !isDetailedActivityItem(item)) return item;
  return {
    id: item.id,
    turnId: item.turnId,
    kind: "activity_summary",
    activityKind: item.kind,
    status: item.status,
    revision: item.revision,
    ...(item.kind === "reasoning" && item.summaryParts
      ? { summaryParts: item.summaryParts }
      : {}),
    ...(item.startedAt ? { startedAt: item.startedAt } : {}),
    ...(item.completedAt ? { completedAt: item.completedAt } : {}),
  };
}

function projectItems(
  items: Readonly<Record<string, ConversationItem>>,
  detail: ActivityDetailMode,
): {
  readonly items: Readonly<Record<string, ConversationItem>>;
  readonly byteDelta: number;
} {
  if (detail === "full") return { items, byteDelta: 0 };
  let changed = false;
  let byteDelta = 0;
  const projected: Record<string, ConversationItem> = {};
  for (const [id, item] of Object.entries(items)) {
    const next = projectConversationItemActivity(item, detail);
    if (next !== item) {
      changed = true;
      byteDelta += serializedUtf8Bytes(next) - serializedUtf8Bytes(item);
    }
    projected[id] = next;
  }
  return { items: changed ? projected : items, byteDelta };
}

/**
 * Projects normalized server-authoritative transcript data for one browser.
 * The input remains untouched so a summary viewer can never poison the shared
 * hub, provider history, replay suffix, or a simultaneous full-detail viewer.
 */
export function projectThreadSnapshotActivity(
  snapshot: NormalizedThreadSnapshot,
  detail: ActivityDetailMode,
): NormalizedThreadSnapshot {
  if (detail === "full") return snapshot;
  return projectThreadSnapshotActivityValue(snapshot, detail);
}

function projectThreadSnapshotActivityValue(
  snapshot: NormalizedThreadSnapshot,
  detail: ActivityDetailMode,
): NormalizedThreadSnapshot {
  const { items: itemsById, byteDelta } = projectItems(snapshot.itemsById, detail);
  if (itemsById === snapshot.itemsById) return snapshot;
  const projected: NormalizedThreadSnapshot = {
    ...snapshot,
    itemsById,
  };
  // A minimal detailed activity item (such as web_search with no optional
  // fields) can grow slightly when converted to activity_summary; re-verify
  // aggregate byte bounds only when the net delta is positive.
  return byteDelta > 0 ? normalizedThreadSnapshotSchema.parse(projected) : projected;
}

function projectHistoryPageActivityValue(
  page: HistoryPage,
  detail: ActivityDetailMode,
): HistoryPage {
  const { items: itemsById, byteDelta } = projectItems(page.itemsById, detail);
  if (itemsById === page.itemsById) return page;
  const projected: HistoryPage = {
    ...page,
    itemsById,
  };
  return byteDelta > 0 ? historyPageSchema.parse(projected) : projected;
}

export function projectThreadEventEnvelopeActivity(
  envelope: ThreadEventEnvelope,
  detail: ActivityDetailMode,
): ThreadEventEnvelope {
  if (detail === "full") return envelope;
  const event = envelope.event;
  switch (event.type) {
    case "snapshot": {
      const snapshot = projectThreadSnapshotActivityValue(event.snapshot, detail);
      if (snapshot === event.snapshot) return envelope;
      return {
        ...envelope,
        event: {
          ...event,
          snapshot,
        },
      };
    }
    case "history_prepend": {
      const page = projectHistoryPageActivityValue(event.page, detail);
      if (page === event.page) return envelope;
      return {
        ...envelope,
        event: {
          ...event,
          page,
        },
      };
    }
    case "item_upsert": {
      const item = projectConversationItemActivity(event.item, detail);
      // Messages and other undetailed items are written unchanged.
      if (item === event.item) return envelope;
      return {
        ...envelope,
        event: { ...event, item },
      };
    }
    default:
      return envelope;
  }
}

export function projectThreadHistorySeekActivity(
  result: ThreadHistorySeekResult,
  detail: ActivityDetailMode,
): ThreadHistorySeekResult {
  if (detail === "full" || result.status !== "found") return result;
  return threadHistorySeekResultSchema.parse({
    ...result,
    page: projectHistoryPageActivityValue(result.page, detail),
  });
}
