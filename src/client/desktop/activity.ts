import { useEffect, useMemo, useRef, useState } from "react";
import type { DesktopActivity, DesktopGroup, DesktopRow } from "../../../electron/desktop-contract.js";
import type {
  NormalizedApplicationSnapshot,
  NormalizedApplicationThreadSummary as Thread,
  NormalizedThreadLineageFamily,
} from "../../shared/protocol/application.js";
import { resolveStateBucket } from "../lineage/sidebar-flat-projections.js";
import type { ApplicationClientState, ApplicationClientStore } from "../stores/ApplicationClientStore.js";

const GROUPS = ["waiting", "failed", "unread", "running"] as const;
const ROWS_PER_GROUP = 50;

/** Split the sidebar's Needs attention bucket without counting a thread twice. */
export function desktopGroup(thread: Thread): DesktopGroup | undefined {
  if (thread.inventoryState === "archived") return;
  const bucket = resolveStateBucket(thread);
  if (bucket === "running") return "running";
  if (bucket !== "needs-attention") return;
  const { runState, pendingQuestionCount, attention, automations } = thread;
  if (runState === "waiting_for_approval" || runState === "waiting_for_input" ||
    pendingQuestionCount > 0 || attention.wake) return "waiting";
  if (runState === "failed" || attention.queueFailure ||
    attention.automationContext === "failed" || automations.attentionCount > 0) return "failed";
  if (attention.unseenCompletion) return "unread";
}

function reason(thread: Thread, group: DesktopGroup): string {
  const { runState, pendingQuestionCount } = thread;
  switch (group) {
    case "waiting":
      if (runState === "waiting_for_approval") return "Waiting for approval";
      if (runState === "waiting_for_input") return "Waiting for input";
      if (pendingQuestionCount > 0) {
        return `${pendingQuestionCount} unanswered question${pendingQuestionCount === 1 ? "" : "s"}`;
      }
      return thread.attention.wake?.hasReminder ? "Snooze ended · Saved note" : "Snooze ended";
    case "failed":
      if (runState === "failed") return "Turn failed";
      if (thread.attention.queueFailure) return "Queued input failed";
      return "Automation needs attention";
    case "unread":
      return "Finished while you were away";
    case "running":
      if (runState === "starting") return "Starting";
      if (runState === "stopping") return "Stopping";
      if (runState === "reconciling") return "Reconnecting";
      return "Running";
  }
}

export function desktopLabel(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= 160 ? line : line.slice(0, 159).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

export type DesktopMarker =
  | { kind: "unseen_completion"; operationId: string }
  | { kind: "wake"; wokeAt: string };

function desktopInventory(
  threads: readonly Thread[],
  projects: NormalizedApplicationSnapshot["projects"],
  workspaces: NormalizedApplicationSnapshot["workspaces"],
  partial: boolean,
) {
  const names = new Map(projects.map(({ id, name }) => [id, name]));
  const locations = new Map(workspaces.map(({ id, projectId }) => [id, names.get(projectId)]));
  const groups: Record<DesktopGroup, Thread[]> = { waiting: [], failed: [], unread: [], running: [] };
  for (const thread of threads) {
    const group = desktopGroup(thread);
    if (group) groups[group].push(thread);
  }
  const counts = { waiting: 0, failed: 0, unread: 0, running: 0 };
  type Action = NonNullable<DesktopRow["ack"]>["kind"];
  const rows: (Omit<DesktopRow, "ack"> & { action: Action | null })[] = [];
  const markers = new Map<string, DesktopMarker>();
  const ordered = new Set<Thread>();
  for (const group of GROUPS) {
    const members = groups[group];
    counts[group] = members.length;
    members.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt) || a.id.localeCompare(b.id));
    // Include every counted unread thread, even beyond the preview limit.
    if (group === "unread") for (const thread of members) {
      const completion = thread.attention.unseenCompletion!;
      markers.set(thread.id, { kind: "unseen_completion", operationId: completion.operationId });
    }
    for (const thread of members.slice(0, ROWS_PER_GROUP)) {
      ordered.add(thread);
      const { attention, runState, pendingQuestionCount } = thread;
      let action: Action | null = group === "unread" ? "read" : null;
      if (group === "waiting" && attention.wake && !pendingQuestionCount &&
          runState !== "waiting_for_input" && runState !== "waiting_for_approval") {
        markers.set(thread.id, { kind: "wake", wokeAt: attention.wake.wokeAt });
        action = attention.wake.hasReminder ? "wake-note" : "wake";
      }
      rows.push({
        action,
        id: thread.id,
        title: desktopLabel(thread.title.text) || "Untitled thread",
        project: desktopLabel(locations.get(thread.workspaceId) ?? "Project"),
        reason: reason(thread, group),
        group,
        updatedAt: thread.lastActivityAt,
      });
    }
  }
  // The voice picker has its own limit. Give displayed rows first choice.
  for (const thread of threads) ordered.add(thread);
  return { counts, rows, partial, markers, threads: [...ordered] };
}

/** The server counts the entire subtree, including archived and top-level forks. */
function incompleteRoots(
  origins: NormalizedApplicationSnapshot["forkOrigins"],
  families: NormalizedApplicationSnapshot["lineageFamilies"],
): NormalizedThreadLineageFamily[] {
  const children = new Map<string, string[]>();
  const hasParent = new Set<string>();
  for (const { sourceThreadId, childThreadId } of origins) {
    if (!sourceThreadId) continue;
    hasParent.add(childThreadId);
    const ids = children.get(sourceThreadId) ?? [];
    ids.push(childThreadId);
    children.set(sourceThreadId, ids);
  }
  return families.filter(({ sourceThreadId, descendantCount }) => {
    if (hasParent.has(sourceThreadId)) return false;
    const stack = [sourceThreadId];
    let loaded = 0;
    while (stack.length) {
      const ids = children.get(stack.pop()!);
      if (!ids) continue;
      loaded += ids.length;
      stack.push(...ids);
    }
    return loaded < descendantCount;
  });
}

interface ForkRead {
  store: ApplicationClientStore;
  roots: NormalizedThreadLineageFamily[];
}

async function readForks({ store, roots }: ForkRead, signal: AbortSignal) {
  const threads = new Map<string, Thread>();
  let partial = false;
  for (const { sourceThreadId, descendantCount } of roots) {
    const seen = new Set<string>();
    let cursor: string | undefined;
    try {
      do {
        const page = await store.api.listThreadDescendants(
          sourceThreadId, { cursor, pageSize: 100 }, signal,
        );
        if (signal.aborted) return;
        const prior = seen.size;
        for (const { thread } of page.descendants) {
          seen.add(thread.id);
          threads.set(thread.id, thread);
        }
        cursor = page.nextCursor;
        if (cursor && seen.size === prior) {
          partial = true;
          break;
        }
      } while (cursor);
      if (seen.size < descendantCount) partial = true;
    } catch {
      if (signal.aborted) return;
      partial = true;
    }
  }
  return { threads, partial };
}

/** Paging here must not expand the sidebar or reuse its older cached pages. */
function useMissingForks(store: ApplicationClientStore, snapshot?: NormalizedApplicationSnapshot) {
  const { forkOrigins, lineageFamilies } = snapshot ?? {};
  const read = useMemo(() => ({
    store,
    roots: forkOrigins && lineageFamilies ? incompleteRoots(forkOrigins, lineageFamilies) : [],
  }), [store, forkOrigins, lineageFamilies]);
  const [pages, setPages] = useState<{
    read: ForkRead; threads: ReadonlyMap<string, Thread>; partial: boolean;
  }>();
  const pending = useRef(Promise.resolve());
  useEffect(() => {
    if (!read.roots.length) {
      setPages(undefined);
      return;
    }
    let timer: number | undefined;
    let active: AbortController | undefined;
    // A replacement can invalidate every old fork. Coalesce bursts and let
    // the previous page request settle before starting another traversal.
    function refresh() {
      active?.abort();
      setPages(undefined);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const request = new AbortController();
        active = request;
        pending.current = pending.current.then(async () => {
          if (request.signal.aborted) return;
          const result = await readForks(read, request.signal);
          if (result && !request.signal.aborted) setPages({ read, ...result });
        });
      }, 120);
    }
    const unsubscribe = store.subscribeThreadSummaryChanges((id) => {
      if (id === undefined) refresh();
    });
    refresh();
    return () => {
      unsubscribe();
      window.clearTimeout(timer);
      active?.abort();
    };
  }, [read, store]);
  return pages?.read === read ? pages : { threads: undefined, partial: read.roots.length > 0 };
}

export function useDesktopActivity(
  store: ApplicationClientStore,
  state: ApplicationClientState,
  connected: boolean,
): { activity: DesktopActivity | null; threads: readonly Thread[]; markers: ReadonlyMap<string, DesktopMarker> } {
  const snapshot = connected && state.status === "ready" && state.authoritative &&
    state.connection === "connected" ? state.snapshot : undefined;
  const { threads: extra, partial } = useMissingForks(store, snapshot);
  const { threads: live, projects, workspaces } = snapshot ?? {};
  const inventory = useMemo(() => {
    if (!live || !projects || !workspaces) return;
    const threads = live.filter(thread => thread.inventoryState !== "archived");
    if (extra?.size) {
      const held = new Set(live.map(thread => thread.id));
      for (const thread of extra.values()) {
        if (!held.has(thread.id) && thread.inventoryState !== "archived") threads.push(thread);
      }
    }
    return desktopInventory(threads, projects, workspaces, partial);
  }, [live, projects, workspaces, extra, partial]);
  // Bind clicks to the exact displayed occurrences. Never send operation IDs
  // or wake timestamps to the separate widget, even in privacy mode.
  const key = inventory && JSON.stringify([...inventory.markers]);
  const tokens = useMemo(() => ({ row: crypto.randomUUID(), all: crypto.randomUUID() }), [key]);
  return useMemo(() => {
    if (!inventory) return { activity: null, threads: [], markers: new Map<string, DesktopMarker>() };
    const { counts, rows, partial, markers, threads } = inventory;
    const activity: DesktopActivity = {
      counts, partial, ackState: "idle", unreadToken: !partial && counts.unread ? tokens.all : null,
      rows: rows.map(({ action, ...row }, index) => ({
        ...row, ack: action ? { kind: action, token: tokens.row + index } : null,
      })),
    };
    return { activity, threads, markers };
  }, [inventory, tokens]);
}
