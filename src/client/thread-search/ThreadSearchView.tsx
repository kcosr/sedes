import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type MouseEvent, type RefObject } from "react";
import { Archive, ChevronRight, FileText, Search } from "lucide-react";
import { Button } from "@client/components/ui/button";
import { EmptyState } from "@client/components/ui/empty-state";
import { Field } from "@client/components/ui/field";
import { Input } from "@client/components/ui/input";
import { NativeSelect } from "@client/components/ui/native-select";
import {
  MAX_THREAD_SEARCH_QUERY_LENGTH,
  type ThreadSearchInput,
  type ThreadSearchPage,
  type ThreadSearchResultThread,
  type ThreadSearchSummaryMatch,
} from "../../shared/protocol/thread-search.js";
import type { ApiClient } from "../api/ApiClient.js";
import { navigate, threadPath, threadTurnPath } from "../app/router.js";
import type { SidebarScopeCatalog } from "../app/sidebar-scope.js";
import { useMinuteClock } from "../app/use-minute-clock.js";
import type { SidebarInventoryScopeView } from "../app/use-sidebar-inventory-scope.js";
import { BackendBrandIcon } from "../components/brand-icons.js";
import { useEscapeUp } from "../components/settings/settings-escape.js";
import { shortRelativeTime } from "../lib/time.js";
import { isPlainClick } from "../workbench/lib/dom.js";
import { requestThreadChatPanel } from "../workspace-panels/thread-panel-navigation.js";
import type { ThreadSearchSession } from "./thread-search-session.js";
import "./thread-search.css";

const lifecycleLabels = {
  active: "Active",
  snoozed: "Snoozed",
  parked: "Parked",
  settled: "Settled",
  archived: "Archived",
} as const satisfies Record<ThreadSearchResultThread["lifecycle"], string>;

const SEARCH_DELAY_MS = 200;

interface ThreadMatches {
  readonly thread: ThreadSearchResultThread;
  readonly summaries: Map<string, ThreadSearchSummaryMatch>;
}

function groupHits(page?: ThreadSearchPage): readonly ThreadMatches[] {
  const threads = new Map<string, ThreadMatches>();
  for (const hit of page?.items ?? []) {
    let group = threads.get(hit.thread.id);
    if (!group) {
      group = { thread: hit.thread, summaries: new Map() };
      threads.set(hit.thread.id, group);
    }
    const match = hit.summary;
    if (match && (group.summaries.get(match.turnId)?.revision ?? 0) < match.revision) {
      group.summaries.set(match.turnId, match);
    }
  }
  return [...threads.values()];
}

function hitPath(threadId: string, summary: ThreadSearchSummaryMatch | null = null): string {
  return summary ? threadTurnPath(threadId, summary.turnId, "summary") : threadPath(threadId);
}

function highlightDetail(text: string, pattern: RegExp): React.ReactNode {
  const match = pattern.exec(text);
  return match ? <>{text.slice(0, match.index)}<mark>{match[0]}</mark>{text.slice(match.index + match[0].length)}</> : text;
}

export function ThreadSearchView({ api, session, sidebar, projects, onClose, escapeRegion }: {
  readonly api: Pick<ApiClient, "searchThreads">;
  readonly session: ThreadSearchSession;
  readonly sidebar: SidebarInventoryScopeView;
  readonly projects: SidebarScopeCatalog["projects"];
  readonly onClose: () => void;
  readonly escapeRegion: RefObject<HTMLElement | null>;
}): React.JSX.Element {
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  const query = state.query.trim();
  const tooLong = query.length > MAX_THREAD_SEARCH_QUERY_LENGTH;
  const within = state.scope === "current" ? sidebar.scope : undefined;
  const environmentId = within?.environmentId ?? undefined;
  const targetId = within?.targetId ?? undefined;
  const groupId = within?.ungrouped ? null : within?.groupId ?? undefined;
  const scopedProject = within?.projectId ?? undefined;
  const selectedProject = projects.some(project => project.id === state.projectId) ? state.projectId : "";
  const projectId = selectedProject || scopedProject;
  const differentProjects = Boolean(scopedProject && selectedProject && scopedProject !== selectedProject);
  const request = useMemo<ThreadSearchInput | undefined>(() => query && !tooLong && !differentProjects ? {
    query, environmentId, targetId, groupId, projectId, lifecycle: state.lifecycle || undefined,
  } : undefined, [query, tooLong, differentProjects, environmentId, targetId, groupId, projectId, state.lifecycle]);
  const key = request && JSON.stringify(request);
  const result = request && state.result?.key === key ? state.result : undefined;
  const page = result?.page;
  const matches = useMemo(() => groupHits(page), [page]);
  const detailPattern = useMemo(() => new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu"), [query]);
  const queryInput = useRef<HTMLInputElement>(null);
  const scroll = useRef<HTMLElement>(null);
  const pageStart = useRef<number>(undefined);
  const restoredFocus = useRef<HTMLAnchorElement>(null);
  const now = useMinuteClock();

  useEscapeUp(() => {
    if (session.getSnapshot().query) {
      session.updateCriteria({ query: "" });
      queryInput.current?.focus({ preventScroll: true });
    } else {
      onClose();
    }
  }, escapeRegion);

  useEffect(() => {
    if (selectedProject !== state.projectId) session.updateCriteria({ projectId: selectedProject });
  }, [session, selectedProject, state.projectId]);

  useEffect(() => {
    const previous = session.getSnapshot().result;
    if (previous?.key !== key) session.discardResults();
    if (!request) return;
    let timer: number | undefined;
    // A return from a thread can follow a rename, restore, or summary change.
    // Refresh retained results immediately. Only a new query needs debounce.
    if (previous?.key === key && previous?.page) void session.load(api, request);
    else timer = window.setTimeout(() => void session.load(api, request), SEARCH_DELAY_MS);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      session.cancel();
    };
  }, [api, key, request, session]);

  useLayoutEffect(() => {
    const frame = requestAnimationFrame(() => {
      const viewport = scroll.current;
      if (!viewport) return;
      const prior = Array.from(viewport.querySelectorAll<HTMLAnchorElement>("a[href]"))
        .find(link => link.getAttribute("href") === session.focusedHref);
      viewport.scrollTop = session.focusedHref && !prior ? 0 : session.scrollTop;
      restoredFocus.current = prior ?? null;
      (prior ?? queryInput.current)?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [session]);

  useLayoutEffect(() => {
    const prior = restoredFocus.current;
    if (prior && !prior.isConnected) {
      restoredFocus.current = null;
      if (prior.ownerDocument.activeElement === prior.ownerDocument.body) {
        if (scroll.current) scroll.current.scrollTop = 0;
        queryInput.current?.focus({ preventScroll: true });
      }
    }
    if (pageStart.current === undefined || result?.pending) return;
    const first = result?.appended ? page?.items[pageStart.current] : undefined;
    pageStart.current = undefined;
    if (!first) return;
    const path = hitPath(first.thread.id, first.summary);
    Array.from(scroll.current?.querySelectorAll<HTMLAnchorElement>("a[href]") ?? [])
      .find(link => link.getAttribute("href") === path)?.focus();
  }, [page, result?.appended, result?.pending]);

  function openResult(event: MouseEvent<HTMLAnchorElement>, threadId: string, path: string) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    requestThreadChatPanel(threadId);
    navigate(path, { onCommit: () => { session.focusedHref = path; } });
  }

  function loadMore() {
    if (!request || !page?.nextCursor || result?.pending) return;
    pageStart.current = page.items.length;
    void session.load(api, request, true);
  }

  const searching = Boolean(request && (!result || result.pending && !page));
  const hasFilters = state.scope !== "all" || Boolean(selectedProject || state.lifecycle);
  return (
    <section className="thread-search-view" ref={scroll} aria-labelledby="thread-search-heading"
      onScroll={event => { session.scrollTop = event.currentTarget.scrollTop; }}>
      <div className="thread-search-page">
        <h1 id="thread-search-heading">Search all threads</h1>
        <label className="search-box thread-search-input">
          <Search size={16} strokeWidth={1.8} aria-hidden="true" />
          <span className="sr-only">Search titles, labels, and summaries</span>
          <Input ref={queryInput} type="search" enterKeyHint="search" autoComplete="off"
            className="border-0 bg-transparent shadow-none focus-visible:ring-0 dark:bg-transparent"
            placeholder="Search titles, labels, and summaries" maxLength={MAX_THREAD_SEARCH_QUERY_LENGTH}
            value={state.query} onChange={event => session.updateCriteria({ query: event.currentTarget.value })} />
        </label>
        <div className="thread-search-filters" role="group" aria-label="Search filters">
          <Field label="Scope" className="thread-search-scope">
            <NativeSelect value={state.scope} onChange={event => session.updateCriteria({ scope: event.target.value === "current" ? "current" : "all" })}>
              <option value="all">All threads</option>
              <option value="current">Current scope</option>
            </NativeSelect>
          </Field>
          <Field label="Project">
            <NativeSelect value={selectedProject} onChange={event => session.updateCriteria({ projectId: event.target.value })}>
              <option value="">All projects</option>
              {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
            </NativeSelect>
          </Field>
          <Field label="State">
            <NativeSelect value={state.lifecycle} onChange={event => session.updateCriteria({ lifecycle: event.target.value as keyof typeof lifecycleLabels | "" })}>
              <option value="">All states</option>
              {Object.entries(lifecycleLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </NativeSelect>
          </Field>
          {hasFilters && <Button variant="ghost" size="sm" className="thread-search-clear-filters"
            onClick={() => session.updateCriteria({ scope: "all", projectId: "", lifecycle: "" })}>Clear filters</Button>}
        </div>
        <div className="thread-search-status" role="status">
          {searching ? "Searching…" : matches.length > 0
            ? `${matches.length} ${matches.length === 1 ? "thread" : "threads"}${page?.nextCursor ? " shown" : ""}`
            : null}
          {within && sidebar.active && <span>{sidebar.summary.fullLabel}</span>}
        </div>
        {tooLong && <p role="alert">Enter up to {MAX_THREAD_SEARCH_QUERY_LENGTH} characters.</p>}
        {!query && <EmptyState icon={<Search />} title="Enter a search term" />}
        {query && !tooLong && (differentProjects || (page && !matches.length && !result?.pending)) &&
          <EmptyState icon={<Search />} title="No matching threads" />}
        {matches.length > 0 && <ul className="thread-search-results" aria-label="Search results">
          {matches.map(({ thread, summaries }) => {
            const title = thread.title || "Untitled thread";
            const path = hitPath(thread.id);
            const details = [...new Set([thread.projectName, thread.workspaceLabel, thread.environmentLabel, thread.targetLabel, thread.backendLabel].filter(Boolean))];
            return <li key={thread.id} className="thread-search-result">
              <a href={path} className="thread-search-result-link" aria-label={title}
                onClick={event => openResult(event, thread.id, path)}>
                <BackendBrandIcon brand={thread.backendBrand} size={16} />
                <div className="thread-search-result-details">
                  <span className="thread-search-result-title">{highlightDetail(title, detailPattern)}</span>
                  <span className="thread-search-meta">
                    {details.map(detail => <span key={detail}>{highlightDetail(detail, detailPattern)}</span>)}
                  </span>
                </div>
                <span className="thread-search-result-end">
                  <span className="thread-search-lifecycle" data-lifecycle={thread.lifecycle}>
                    {thread.lifecycle === "archived" && <Archive size={12} aria-hidden="true" />}
                    {lifecycleLabels[thread.lifecycle]}
                  </span>
                  <time dateTime={thread.lastActivityAt}>{shortRelativeTime(thread.lastActivityAt, now)}</time>
                  <ChevronRight size={14} aria-hidden="true" />
                </span>
              </a>
              {summaries.size > 0 && <ul className="thread-search-summary-matches" aria-label={`Matching summaries for ${title}`}>
                {[...summaries.values()].map(summary => {
                  const summaryPath = hitPath(thread.id, summary);
                  return <li key={summary.turnId}>
                    <a className="thread-search-summary" href={summaryPath} onClick={event => openResult(event, thread.id, summaryPath)}>
                      <span className="thread-search-summary-label"><FileText size={12} aria-hidden="true" />Turn summary<span className="sr-only"> for {title}</span></span>
                      <span className="thread-search-excerpt">{summary.excerpt.before}<mark>{summary.excerpt.match}</mark>{summary.excerpt.after}</span>
                    </a>
                  </li>;
                })}
              </ul>}
            </li>;
          })}
        </ul>}
        {request && result?.error && <div className="thread-search-error" role="alert">
          <p>{result.error.message}</p>
          <Button variant="outline" size="sm" onClick={() => {
            if (result.error?.retryAppend) loadMore();
            else void session.load(api, request);
          }}>Retry</Button>
        </div>}
        {request && page?.nextCursor && !result?.error && <div className="thread-search-more">
          <Button variant="outline" size="sm" aria-disabled={result?.pending || undefined} onClick={loadMore}>{result?.pending ? "Loading…" : "Show more"}</Button>
        </div>}
      </div>
    </section>
  );
}
