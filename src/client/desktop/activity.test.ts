// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { normalizedApplicationThreadSummary, normalizedThreadSnapshot } from "../../../tests/support/normalized-thread-snapshot.js";
import type {
  NormalizedApplicationSnapshot,
  NormalizedApplicationThreadSummary as Thread,
  NormalizedThreadDescendant,
  NormalizedThreadDescendantsPage,
} from "../../shared/protocol/application.js";
import type { ApplicationClientState, ApplicationClientStore } from "../stores/ApplicationClientStore.js";
import { desktopGroup, useDesktopActivity } from "./activity.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const base = normalizedApplicationThreadSummary();
const unread = { ...base.attention, unseenCompletion: { operationId: "op-1" } };
const thread = (id: string, overrides: Partial<Thread> = {}): Thread => ({ ...base, id, ...overrides });

function fork(sourceThreadId: string, child: Thread): NormalizedThreadDescendant {
  return {
    thread: child,
    origin: {
      childThreadId: child.id, sourceThreadId, sourceTurnId: "turn", sourceTurnCompletedAt: null,
      boundaryKind: "completed_turn_inclusive", originKind: "user_fork",
      initiatingAgentThreadId: null, initiatingToolClientId: null,
      branchMethod: "provider_native", createdAt: child.lastActivityAt,
    },
    placement: { childThreadId: child.id, mode: "top_level", revision: 1, updatedAt: child.lastActivityAt },
  };
}

function inventory(
  threads: Thread[],
  families: Record<string, number> = {},
  forks: NormalizedThreadDescendant[] = [],
): ApplicationClientState {
  const { workspace, environment } = normalizedThreadSnapshot();
  const snapshot: NormalizedApplicationSnapshot = {
    advisories: [], accountUsages: [], environments: [environment], workspaces: [workspace],
    projects: [{ id: workspace.projectId, name: "Sedes", revision: 1 }],
    threads: [...threads, ...forks.map(child => child.thread)], groups: [], tasks: [],
    forkOrigins: forks.map(child => child.origin), lineagePlacements: forks.map(child => child.placement),
    lineageFamilies: Object.entries(families).map(([sourceThreadId, descendantCount]) => ({ sourceThreadId, descendantCount })),
    executionTargets: [], defaultNewThreadTargetId: null,
  };
  return {
    status: "ready", authoritative: true, connection: "connected", snapshot,
    visibleThreads: [], search: "no matches", descendantPages: {}, pendingThreadConfigurationCopySourceIds: [],
    providerPulseEnabled: false, experimentalUsageEnabled: false,
  };
}

function fixture() {
  const list = vi.fn<ApplicationClientStore["api"]["listThreadDescendants"]>();
  const listeners = new Set<(id: string | undefined) => void>();
  const store = {
    api: { listThreadDescendants: list },
    subscribeThreadSummaryChanges(listener: (id: string | undefined) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as ApplicationClientStore;
  const change = (id?: string) => act(() => listeners.forEach(listener => listener(id)));
  return { store, list, change };
}

const flush = () => act(async () => { await vi.runOnlyPendingTimersAsync(); });

it("splits attention by priority, preserving the sidebar's settlement and run rules", () => {
  const failed = { ...unread, queueFailure: true };
  expect(desktopGroup(thread("a", { runState: "waiting_for_approval", attention: failed }))).toBe("waiting");
  expect(desktopGroup(thread("b", { runState: "running", pendingQuestionCount: 2 }))).toBe("waiting");
  expect(desktopGroup(thread("c", { attention: { ...failed, wake: { wokeAt: "2026-01-01T12:00:00.000Z" } } }))).toBe("waiting");
  expect(desktopGroup(thread("d", { attention: failed }))).toBe("failed");
  expect(desktopGroup(thread("e", { attention: { ...unread, automationContext: "failed" } }))).toBe("failed");
  expect(desktopGroup(thread("f", { automations: { ...base.automations, attentionCount: 1 } }))).toBe("failed");
  expect(desktopGroup(thread("g", { attention: unread, runState: "running" }))).toBe("unread");
  expect(desktopGroup(thread("h", { inventoryState: "settled", attention: failed }))).toBeUndefined();
  expect(desktopGroup(thread("i", { inventoryState: "settled", runState: "waiting_for_input" }))).toBe("waiting");
  expect(desktopGroup(thread("j", { runState: "starting" }))).toBe("running");
  expect(desktopGroup(thread("k", { inventoryState: "archived", runState: "failed" }))).toBeUndefined();
});

it("flags saved reminders without passing their contents or a wake marker to the widget", () => {
  const { store } = fixture();
  const wokeAt = "2026-01-01T12:00:00.000Z";
  const attention = { ...base.attention, wake: { wokeAt, hasReminder: true as const } };
  const state = inventory([
    thread("note", { attention }),
    thread("waiting", { attention, runState: "waiting_for_approval" }),
  ]);
  const { result } = renderHook(() => useDesktopActivity(store, state, true));
  expect(result.current.activity?.rows).toMatchObject([
    { id: "note", reason: "Snooze ended · Saved note", ack: { kind: "wake-note" } },
    { id: "waiting", ack: null },
  ]);
  expect(JSON.stringify(result.current.activity)).not.toContain(wokeAt);
  expect(result.current.markers).toEqual(new Map([["note", { kind: "wake", wokeAt }]]));
});

it("counts all matching threads, limits only the rows, and prioritizes their IDs for voice", () => {
  const { store, list } = fixture();
  const state = inventory([
    thread("idle"), thread("archived", { inventoryState: "archived", attention: unread }),
    ...Array.from({ length: 54 }, (_, i) => thread(`unread-${i}`, {
      lastActivityAt: new Date(i * 1000).toISOString(), attention: unread, pinned: true,
    })),
    thread("waiting", { pendingQuestionCount: 2, title: { text: "x".repeat(158) + "👋!" } }),
    thread("failed", { runState: "failed" }), thread("run", { runState: "running" }),
  ]);
  const { result } = renderHook(() => useDesktopActivity(store, state, true));
  const { activity, threads } = result.current;
  expect(activity?.counts).toEqual({ waiting: 1, failed: 1, unread: 54, running: 1 });
  expect(activity?.partial).toBe(false);
  expect(activity?.rows).toHaveLength(53);
  expect(activity?.rows[0]).toEqual({
    id: "waiting", title: "x".repeat(158) + "…", reason: "2 unanswered questions",
    project: "Sedes", group: "waiting", updatedAt: base.lastActivityAt, ack: null,
  });
  expect(activity?.rows[2]?.id).toBe("unread-53");
  expect(activity?.rows[51]?.id).toBe("unread-4");
  expect(threads).toHaveLength(58);
  expect(threads.slice(0, 53).map(t => t.id)).toEqual(activity?.rows.map(row => row.id));
  expect(threads.some(t => t.id === "idle")).toBe(true);
  expect(list).not.toHaveBeenCalled();
});

it("pages only incomplete top-level families, ignores sidebar pages and prefers live summaries", async () => {
  vi.useFakeTimers();
  const { store, list, change } = fixture();
  const child = fork("root", thread("child", { runState: "running" }));
  const stale = fork("root", thread("child", { runState: "failed" }));
  const extra = fork("child", thread("extra", { attention: unread }));
  const state = {
    ...inventory(
      [thread("root", { inventoryState: "archived" }), thread("complete")],
      { root: 2, child: 1, complete: 1 },
      [child, fork("complete", thread("archived", { inventoryState: "archived" }))],
    ),
    descendantPages: {
      root: { loaded: true, loading: false, descendants: [fork("root", thread("past", { runState: "failed" }))] },
    },
  };
  list.mockResolvedValueOnce({ descendants: [stale], nextCursor: "next" })
    .mockResolvedValueOnce({ descendants: [extra] });
  const view = renderHook((state: ApplicationClientState) => useDesktopActivity(store, state, true), { initialProps: state });
  expect(view.result.current.activity?.partial).toBe(true);
  await flush();
  expect(list.mock.calls.map(([id, options]) => [id, options])).toEqual([
    ["root", { pageSize: 100 }], ["root", { pageSize: 100, cursor: "next" }],
  ]);
  expect(view.result.current.activity).toMatchObject({
    counts: { waiting: 0, failed: 0, unread: 1, running: 1 }, partial: false,
  });
  expect(view.result.current.threads.map(t => t.id)).toEqual(["extra", "child", "complete"]);
  const snapshot = state.snapshot!;
  view.rerender({ ...state, snapshot: { ...snapshot, threads: [...snapshot.threads, thread("extra", { inventoryState: "archived" })] } });
  change("extra");
  await flush();
  expect(view.result.current.activity?.counts.unread).toBe(0);
  expect(list).toHaveBeenCalledTimes(2);
});

it("coalesces replacements, drops superseded responses and clears cached pages on disconnect", async () => {
  vi.useFakeTimers();
  const { store, list, change } = fixture();
  const state = inventory([thread("root")], { root: 1 });
  let complete!: (page: NormalizedThreadDescendantsPage) => void;
  list.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }))
    .mockResolvedValueOnce({ descendants: [fork("root", thread("current", { attention: unread }))] })
    .mockRejectedValueOnce(new Error("offline"));
  const view = renderHook((connected: boolean) => useDesktopActivity(store, state, connected), { initialProps: true });
  await flush();
  change();
  change();
  change();
  await flush();
  expect(list.mock.calls[0]?.[2]?.aborted).toBe(true);
  expect(list).toHaveBeenCalledTimes(1);
  await act(async () => complete({ descendants: [fork("root", thread("stale", { runState: "failed" }))], nextCursor: "old" }));
  expect(list).toHaveBeenCalledTimes(2);
  expect(view.result.current.activity?.rows.map(row => row.id)).toEqual(["current"]);
  change();
  expect(view.result.current.activity?.partial).toBe(true);
  expect(view.result.current.activity?.rows).toEqual([]);
  await flush();
  expect(view.result.current.activity?.partial).toBe(true);
  view.rerender(false);
  expect(view.result.current).toEqual({ activity: null, threads: [], markers: new Map() });
  change();
  await flush();
  expect(list).toHaveBeenCalledTimes(3);
});

it("keeps other families visible after a page failure and refuses a stale inventory", async () => {
  vi.useFakeTimers();
  const { store, list } = fixture();
  const state = inventory([thread("broken"), thread("ok")], { broken: 1, ok: 1 });
  list.mockRejectedValueOnce(new Error("unable to load descendants"))
    .mockResolvedValueOnce({ descendants: [fork("ok", thread("reachable", { runState: "waiting_for_input" }))] });
  const view = renderHook((state: ApplicationClientState) => useDesktopActivity(store, state, true), { initialProps: state });
  await flush();
  expect(view.result.current.activity).toMatchObject({ partial: true, counts: { waiting: 1 } });
  view.rerender({ ...state, connection: "reconnecting" });
  expect(view.result.current).toEqual({ activity: null, threads: [], markers: new Map() });
  view.rerender({ ...state, authoritative: false });
  expect(view.result.current).toEqual({ activity: null, threads: [], markers: new Map() });
});
