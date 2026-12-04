// @vitest-environment jsdom

import { useRef, type ComponentProps } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadSearchPage, ThreadSearchResultThread } from "../../shared/protocol/thread-search.js";
import { ApiError, type ApiClient } from "../api/ApiClient.js";
import { deriveSidebarInventoryScope } from "../app/sidebar-scope.js";
import { SIDEBAR_VIEW_DEFAULTS } from "../app/sidebar-view-model.js";
import { ThreadSearchView as SearchView } from "./ThreadSearchView.js";
import { ThreadSearchSession } from "./thread-search-session.js";

const catalog = { projects: [], workspaces: [], environments: [], executionTargets: [], groups: [] };
const sidebar = {
  scope: deriveSidebarInventoryScope(catalog, SIDEBAR_VIEW_DEFAULTS),
  preferences: SIDEBAR_VIEW_DEFAULTS,
  active: false,
  summary: { fullLabel: "", visibleLabel: "All threads" },
  clearScope: () => undefined,
};
const ignoreClose = () => undefined;

function ThreadSearchView(props: Omit<ComponentProps<typeof SearchView>, "escapeRegion">) {
  const escapeRegion = useRef<HTMLElement>(null);
  return <main ref={escapeRegion}><SearchView {...props} escapeRegion={escapeRegion} /></main>;
}

function thread(id: string, title: string): ThreadSearchResultThread {
  return {
    id, title, projectId: "project", projectName: "Sedes", workspaceId: "workspace",
    workspaceLabel: "Sedes", environmentId: "local", environmentLabel: "Local", targetLabel: "Codex",
    backendBrand: "codex", backendLabel: "Codex", lastActivityAt: "2026-12-04T12:00:00.000Z",
    lifecycle: "archived",
  };
}

async function debounce(): Promise<void> {
  await act(async () => vi.advanceTimersByTimeAsync(250));
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("thread search workbench", () => {
  it("clears the query and closes search on separate Escape presses", () => {
    const searchThreads = vi.fn<ApiClient["searchThreads"]>();
    const onClose = vi.fn();
    const session = new ThreadSearchSession("timeout");
    session.updateCriteria({ lifecycle: "archived" });
    render(<>
      <button type="button">Sidebar thread</button>
      <ThreadSearchView api={{ searchThreads }} session={session} sidebar={sidebar} projects={[]} onClose={onClose} />
    </>);
    const query = screen.getByRole("searchbox", { name: "Search titles, labels, and summaries" });
    query.focus();

    fireEvent.keyDown(query, { key: "Escape", isComposing: true });
    expect(query).toHaveValue("timeout");
    expect(onClose).not.toHaveBeenCalled();

    const sidebarThread = screen.getByRole("button", { name: "Sidebar thread" });
    sidebarThread.focus();
    fireEvent.keyDown(sidebarThread, { key: "Escape" });
    expect(query).toHaveValue("timeout");
    expect(sidebarThread).toHaveFocus();

    const state = screen.getByRole("combobox", { name: "State" });
    state.focus();
    fireEvent.keyDown(state, { key: "Escape" });
    expect(query).toHaveValue("");
    expect(query).toHaveFocus();
    expect(state).toHaveValue("archived");
    sidebarThread.focus();
    fireEvent.keyDown(sidebarThread, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    query.focus();
    fireEvent.keyDown(query, { key: "Escape", repeat: true });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(query, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("cancels a superseded read and ignores its stale results", async () => {
    let settleFirst: (page: ThreadSearchPage) => void = () => undefined;
    const searchThreads = vi.fn<ApiClient["searchThreads"]>()
      .mockImplementationOnce(() => new Promise(resolve => { settleFirst = resolve; }))
      .mockResolvedValueOnce({ items: [{ thread: thread("new", "New result"), summary: null }] });
    render(<ThreadSearchView api={{ searchThreads }} session={new ThreadSearchSession("old")} sidebar={sidebar} projects={[]} onClose={ignoreClose} />);
    await debounce();
    const firstSignal = searchThreads.mock.calls[0]![1];
    fireEvent.change(screen.getByRole("searchbox", { name: "Search titles, labels, and summaries" }), { target: { value: "new" } });
    expect(firstSignal.aborted).toBe(true);
    await debounce();
    expect(screen.getByRole("link", { name: "New result" })).toBeVisible();

    await act(async () => settleFirst({ items: [{ thread: thread("old", "Old result"), summary: null }] }));
    expect(screen.queryByRole("link", { name: "Old result" })).toBeNull();
    expect(screen.getByRole("link", { name: "New result" })).toBeVisible();
  });

  it("keeps one thread row across pages and preserves results for the same effective query", async () => {
    const archived = thread("archive", "Archive recovery");
    const hit = (turnId: string) => ({ thread: archived, summary: {
      turnId, revision: 1, excerpt: { before: "Archive ", match: "timeout", after: ` in ${turnId}` },
    } });
    const searchThreads = vi.fn<ApiClient["searchThreads"]>()
      .mockResolvedValueOnce({ items: [hit("first")], nextCursor: "next" })
      .mockResolvedValueOnce({ items: [hit("second")] });
    render(<ThreadSearchView api={{ searchThreads }} session={new ThreadSearchSession("timeout")} sidebar={sidebar} projects={[]} onClose={ignoreClose} />);
    await debounce();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Show more" })));
    expect(searchThreads.mock.calls[1]?.[0]).toMatchObject({ query: "timeout", cursor: "next" });
    expect(screen.getAllByRole("link", { name: "Archive recovery" })).toHaveLength(1);
    const matches = screen.getByRole("list", { name: "Matching summaries for Archive recovery" });
    expect(within(matches).getAllByRole("link").map(link => link.getAttribute("href"))).toEqual([
      "/threads/archive#turn=first&summary", "/threads/archive#turn=second&summary",
    ]);

    fireEvent.change(screen.getByRole("searchbox", { name: "Search titles, labels, and summaries" }), { target: { value: " timeout " } });
    fireEvent.change(screen.getByRole("combobox", { name: "Scope" }), { target: { value: "current" } });
    await debounce();
    expect(searchThreads).toHaveBeenCalledTimes(2);
    expect(within(matches).getAllByRole("link")).toHaveLength(2);
  });

  it("refreshes retained results on return and gives focus back to the query when the hit disappeared", async () => {
    const archived = thread("archive", "Timeout investigation");
    const hit = { thread: archived, summary: {
      turnId: "cleared-turn", revision: 1, excerpt: { before: "Investigated the ", match: "timeout", after: " in the queue." },
    } };
    let finishRefresh: (page: ThreadSearchPage) => void = () => undefined;
    const searchThreads = vi.fn<ApiClient["searchThreads"]>()
      .mockResolvedValueOnce({ items: [hit], nextCursor: "old-cursor" })
      .mockImplementationOnce(() => new Promise(resolve => { finishRefresh = resolve; }));
    const session = new ThreadSearchSession("timeout");
    session.updateCriteria({ lifecycle: "archived" });
    const view = () => <ThreadSearchView api={{ searchThreads }} session={session} sidebar={sidebar} projects={[]} onClose={ignoreClose} />;
    const firstVisit = render(view());
    await debounce();
    const summaries = () => screen.getByRole("list", { name: "Matching summaries for Timeout investigation" });
    session.focusedHref = within(summaries()).getByRole("link").getAttribute("href")!;
    firstVisit.unmount();

    render(view());
    await debounce();
    expect(searchThreads.mock.calls[1]?.[0]).toMatchObject({ query: "timeout", lifecycle: "archived", cursor: undefined });
    expect(within(summaries()).getByRole("link")).toHaveFocus();

    await act(async () => finishRefresh({ items: [{ thread: archived, summary: null }] }));
    expect(screen.queryByRole("list", { name: "Matching summaries for Timeout investigation" })).toBeNull();
    expect(screen.getByRole("link", { name: "Timeout investigation" })).toBeVisible();
    expect(screen.getByRole("combobox", { name: "State" })).toHaveValue("archived");
    const queryInput = screen.getByRole("searchbox", { name: "Search titles, labels, and summaries" });
    expect(queryInput).toHaveValue("timeout");
    expect(queryInput).toHaveFocus();
  });

  it("retries a refresh from the first page instead of its former continuation", async () => {
    const searchThreads = vi.fn<ApiClient["searchThreads"]>()
      .mockResolvedValueOnce({ items: [{ thread: thread("archive", "Timeout investigation"), summary: null }], nextCursor: "old-cursor" })
      .mockRejectedValueOnce(new Error("Search was interrupted"))
      .mockResolvedValueOnce({ items: [] });
    const session = new ThreadSearchSession("timeout");
    const view = () => <ThreadSearchView api={{ searchThreads }} session={session} sidebar={sidebar} projects={[]} onClose={ignoreClose} />;
    const firstVisit = render(view());
    await debounce();
    firstVisit.unmount();

    render(view());
    await debounce();
    expect(screen.getByRole("alert")).toHaveTextContent("Search was interrupted");
    expect(screen.getByRole("link", { name: "Timeout investigation" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry" })));
    expect(searchThreads.mock.calls.map(([input]) => input.cursor)).toEqual([undefined, undefined, undefined]);
    expect(screen.getByText("No matching threads")).toBeVisible();
  });

  it("revalidates all loaded pages together and restores focus to a hit beyond the first page", async () => {
    const oldHead = { thread: thread("head", "Timeout in queue"), summary: null };
    const newHead = { thread: thread("head", "Timeout in worker"), summary: null };
    const olderHit = { thread: thread("older", "Archived recovery"), summary: {
      turnId: "old-turn", revision: 1, excerpt: { before: "Recovery for ", match: "timeout", after: " completed." },
    } };
    let finishOlderPage: (page: ThreadSearchPage) => void = () => undefined;
    const searchThreads = vi.fn<ApiClient["searchThreads"]>()
      .mockResolvedValueOnce({ items: [oldHead], nextCursor: "old-next" })
      .mockResolvedValueOnce({ items: [olderHit] })
      .mockResolvedValueOnce({ items: [newHead], nextCursor: "new-next" })
      .mockImplementationOnce(() => new Promise(resolve => { finishOlderPage = resolve; }));
    const session = new ThreadSearchSession("timeout");
    const view = () => <ThreadSearchView api={{ searchThreads }} session={session} sidebar={sidebar} projects={[]} onClose={ignoreClose} />;
    const firstVisit = render(view());
    await debounce();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Show more" })));
    const olderLink = () => within(screen.getByRole("list", { name: "Matching summaries for Archived recovery" })).getByRole("link");
    session.focusedHref = olderLink().getAttribute("href")!;
    firstVisit.unmount();

    render(view());
    await debounce();
    expect(searchThreads.mock.calls.map(([request]) => request.cursor)).toEqual([undefined, "old-next", undefined, "new-next"]);
    expect(screen.getByRole("link", { name: "Timeout in queue" })).toBeVisible();
    expect(olderLink()).toHaveFocus();

    await act(async () => finishOlderPage({ items: [olderHit] }));
    expect(screen.getByRole("link", { name: "Timeout in worker" })).toBeVisible();
    expect(olderLink()).toHaveFocus();
  });

  it("clears a removed project selection from the controls and request", async () => {
    const searchThreads = vi.fn<ApiClient["searchThreads"]>().mockResolvedValue({ items: [] });
    const api = { searchThreads };
    const session = new ThreadSearchSession("timeout");
    session.updateCriteria({ projectId: "removed" });
    const view = render(<ThreadSearchView api={api} session={session} sidebar={sidebar}
      projects={[{ id: "removed", name: "Retired project", revision: 1 }]} onClose={ignoreClose} />);
    await debounce();
    expect(searchThreads.mock.calls[0]?.[0].projectId).toBe("removed");
    expect(screen.getByRole("combobox", { name: "Project" })).toHaveValue("removed");

    view.rerender(<ThreadSearchView api={api} session={session} sidebar={sidebar} projects={[]} onClose={ignoreClose} />);
    expect(screen.getByRole("combobox", { name: "Project" })).toHaveValue("");
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
    await debounce();
    expect(searchThreads.mock.calls[1]?.[0].projectId).toBeUndefined();
  });

  it("shows searching again after an initial read was cancelled", async () => {
    const searchThreads = vi.fn<ApiClient["searchThreads"]>()
      .mockImplementationOnce(() => new Promise(() => undefined))
      .mockResolvedValueOnce({ items: [] });
    const session = new ThreadSearchSession("timeout");
    const view = () => <ThreadSearchView api={{ searchThreads }} session={session} sidebar={sidebar} projects={[]} onClose={ignoreClose} />;
    const firstVisit = render(view());
    await debounce();
    firstVisit.unmount();
    expect(searchThreads.mock.calls[0]?.[1].aborted).toBe(true);

    render(view());
    expect(screen.getByRole("status")).toHaveTextContent("Searching…");
    await debounce();
    expect(screen.getByText("No matching threads")).toBeVisible();
  });

  it("focuses the first added hit when retrying pagination", async () => {
    const searchThreads = vi.fn<ApiClient["searchThreads"]>()
      .mockResolvedValueOnce({ items: [{ thread: thread("head", "First result"), summary: null }], nextCursor: "next" })
      .mockRejectedValueOnce(new Error("Search was interrupted"))
      .mockResolvedValueOnce({ items: [{ thread: thread("next", "Second result"), summary: null }] });
    render(<ThreadSearchView api={{ searchThreads }} session={new ThreadSearchSession("result")} sidebar={sidebar} projects={[]} onClose={ignoreClose} />);
    await debounce();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Show more" })));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry" })));
    expect(searchThreads.mock.calls.map(([request]) => request.cursor)).toEqual([undefined, "next", "next"]);
    expect(screen.getByRole("link", { name: "Second result" })).toHaveFocus();
  });

  it("starts from a new first page when a continuation no longer applies", async () => {
    const searchThreads = vi.fn<ApiClient["searchThreads"]>()
      .mockResolvedValueOnce({ items: [{ thread: thread("old", "Old result"), summary: null }], nextCursor: "expired" })
      .mockRejectedValueOnce(new ApiError(400, "cursor_invalid", "Invalid cursor", false))
      .mockResolvedValueOnce({ items: [{ thread: thread("new", "New result"), summary: null }] });
    const session = new ThreadSearchSession("result");
    session.updateCriteria({ lifecycle: "archived" });
    render(<ThreadSearchView api={{ searchThreads }} session={session} sidebar={sidebar} projects={[]} onClose={ignoreClose} />);
    await debounce();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Show more" })));
    expect(searchThreads.mock.calls.map(([{ cursor, query, lifecycle }]) => ({ cursor, query, lifecycle }))).toEqual([
      { cursor: undefined, query: "result", lifecycle: "archived" },
      { cursor: "expired", query: "result", lifecycle: "archived" },
      { cursor: undefined, query: "result", lifecycle: "archived" },
    ]);
    expect(screen.queryByRole("link", { name: "Old result" })).toBeNull();
    expect(screen.getByRole("link", { name: "New result" })).toBeVisible();
  });
});
