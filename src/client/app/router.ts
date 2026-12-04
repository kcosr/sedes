import { useSyncExternalStore } from "react";
import { beginThreadLoadAttempt } from "./thread-load-diagnostics.js";
import {
  isSettingsResourcePage,
  parseSettingsResource,
  settingsPageSlugs,
  settingsResourceSuffix,
  type SettingsPage,
  type SettingsResourceRoute,
} from "./settings-route.js";

export type Route =
  | { name: "home" }
  | {
      name: "thread";
      threadId: string;
      focusTurnId?: string;
      focusResponse?: boolean;
      focusSummary?: boolean;
      autoFocus?: false;
    }
  | { name: "archived" }
  | { name: "thread-search" }
  | { name: "usage" }
  | { name: "automations"; threadId?: string }
  | { name: "automation-create"; threadId: string }
  | { name: "automation"; automationId: string; edit: boolean }
  | ({ name: "settings"; page?: SettingsPage } & SettingsResourceRoute);

let currentRoute = parseRoute(window.location.pathname, window.location.hash);
if (currentRoute.name === "thread") {
  beginThreadLoadAttempt(currentRoute.threadId, "initial_route");
}
let currentLocation = `${window.location.pathname}${window.location.search}${window.location.hash}`;
const listeners = new Set<() => void>();
export type NavigationBlocker = (current: Route, next: Route, proceed: () => void) => boolean;
const blockers = new Set<NavigationBlocker>();
const historyIndexKey = "__sedesHistoryIndex";
let currentIndex = historyIndex(window.history.state) ?? 0;
window.history.replaceState(indexedState(window.history.state, currentIndex), "", window.location.href);
/** The location of each app history entry this document has seen, by
 * position, so an in-app "up" link can tell where Back leads. */
const entryLocations = new Map<number, string>([[currentIndex, currentLocation]]);

interface NavigationCommitOptions {
  /** Runs after this navigation has passed all guards and published its route. */
  readonly onCommit?: () => void;
  /** The caller restores focus while the destination thread opens and scrolls. */
  readonly autoFocus?: false;
}

interface NavigateOptions extends NavigationCommitOptions {
  readonly replace?: boolean;
}

interface NavigationIntent {
  readonly onCommit?: () => void;
  readonly current: Route;
  readonly originLocation: string;
  readonly originIndex: number;
  readonly next: Route;
  readonly path: string;
  readonly mode: "push" | "replace" | "traverse";
  readonly targetIndex?: number;
  readonly approved: Set<NavigationBlocker>;
  ready: boolean;
}
let pendingIntent: NavigationIntent | undefined;
let restoringIndex: number | undefined;
let resumedTraversal: NavigationIntent | undefined;

export function parseRoute(pathname: string, hash = ""): Route {
  if (pathname === "/settings") return { name: "settings" };
  const settingsPage = (Object.keys(settingsPageSlugs) as SettingsPage[])
    .find(page => pathname === `/settings/${settingsPageSlugs[page]}`);
  if (settingsPage) return { name: "settings", page: settingsPage };
  const resourcePage = (Object.keys(settingsPageSlugs) as SettingsPage[])
    .filter(isSettingsResourcePage)
    .find(page => pathname.startsWith(`/settings/${settingsPageSlugs[page]}/`));
  if (resourcePage) {
    const segments = pathname.slice(`/settings/${settingsPageSlugs[resourcePage]}/`.length).split("/");
    const resource = parseSettingsResource(resourcePage, segments);
    if (resource) return { name: "settings", page: resourcePage, ...resource };
  }
  if (pathname === "/archived") return { name: "archived" };
  if (pathname === threadSearchPath()) return { name: "thread-search" };
  if (pathname === "/usage") return { name: "usage" };
  if (pathname === "/automations") return { name: "automations" };
  const automationPageMatch = /^\/automations\/([^/]+)(\/edit)?$/.exec(pathname);
  if (automationPageMatch?.[1]) {
    try {
      return {
        name: "automation",
        automationId: decodeURIComponent(automationPageMatch[1]),
        edit: automationPageMatch[2] !== undefined,
      };
    } catch {
      return { name: "home" };
    }
  }
  const threadAutomations = /^\/threads\/([^/]+)\/automations(\/new)?$/.exec(pathname);
  if (threadAutomations?.[1]) {
    try {
      const threadId = decodeURIComponent(threadAutomations[1]);
      return threadAutomations[2] ? { name: "automation-create", threadId } : { name: "automations", threadId };
    } catch { return { name: "home" }; }
  }
  const match = /^\/threads\/([^/]+)$/.exec(pathname);
  if (match?.[1]) {
    try {
      const focus = parseTurnHash(hash);
      return {
        name: "thread",
        threadId: decodeURIComponent(match[1]),
        ...focus,
      };
    } catch {
      return { name: "home" };
    }
  }
  return { name: "home" };
}

function historyIndex(state: unknown): number | undefined {
  if (!state || typeof state !== "object") return undefined;
  const index = (state as Record<string, unknown>)[historyIndexKey];
  return typeof index === "number" && Number.isSafeInteger(index) && index >= 0 ? index : undefined;
}

function indexedState(state: unknown, index: number): Record<string, unknown> {
  return { ...(state && typeof state === "object" ? state : {}), [historyIndexKey]: index };
}

function locationPath(): string {
  return `${window.location.pathname}${window.location.search}${window.location.hash}`;
}

/** App-owned same-document entries, including same-URL mobile panel entries,
 * share the router's position tracking. Preserve all caller-owned state fields. */
export function pushHistoryEntry(state: unknown, path: string): void {
  const index = (historyIndex(window.history.state) ?? currentIndex) + 1;
  window.history.pushState(indexedState(state, index), "", path);
  // A push discards the forward entries.
  for (const position of entryLocations.keys()) if (position > index) entryLocations.delete(position);
  entryLocations.set(index, locationPath());
  if (locationPath() === currentLocation) {
    currentIndex = index;
    pendingIntent = undefined;
  }
}

export function replaceHistoryEntry(state: unknown, path: string): void {
  const index = historyIndex(window.history.state) ?? currentIndex;
  window.history.replaceState(indexedState(state, index), "", path);
  entryLocations.set(index, locationPath());
}

function publish(next: Route): void {
  currentRoute = next;
  currentLocation = locationPath();
  currentIndex = historyIndex(window.history.state) ?? currentIndex;
  entryLocations.set(currentIndex, currentLocation);
  for (const listener of listeners) listener();
}

function currentIntent(intent: NavigationIntent): boolean {
  return pendingIntent === intent && intent.originIndex === currentIndex && intent.originLocation === currentLocation;
}

function commit(intent: NavigationIntent): void {
  if (!currentIntent(intent) || !intent.ready || restoringIndex !== undefined || resumedTraversal !== undefined) return;
  if (intent.mode === "traverse" && historyIndex(window.history.state) !== intent.targetIndex) {
    resumedTraversal = intent;
    window.history.go(intent.targetIndex! - intent.originIndex);
    return;
  }
  pendingIntent = undefined;
  if (intent.next.name === "thread" && (currentRoute.name !== "thread" || currentRoute.threadId !== intent.next.threadId)) {
    beginThreadLoadAttempt(intent.next.threadId, intent.mode === "traverse" ? "history" : "navigation");
  }
  if (intent.mode === "replace") replaceHistoryEntry(null, intent.path);
  else if (intent.mode === "push") pushHistoryEntry(null, intent.path);
  publish(intent.next);
  intent.onCommit?.();
}

function admit(intent: NavigationIntent): void {
  if (!currentIntent(intent)) return;
  intent.ready = false;
  for (const blocker of [...blockers]) {
    if (intent.approved.has(blocker)) continue;
    let checking = true;
    let resumed = false;
    const proceed = () => {
      if (resumed || !currentIntent(intent)) return;
      resumed = true;
      intent.approved.add(blocker);
      // A guard may approve synchronously (for example a clean editor).
      // Finish this admission pass before mutating history in that case.
      if (!checking) admit(intent);
    };
    const allowed = blocker(intent.current, intent.next, proceed);
    checking = false;
    if (!currentIntent(intent)) return;
    if (!allowed && !resumed) return;
  }
  intent.ready = true;
  commit(intent);
}

function locationRoute(location: string): Route {
  const parsed = new URL(location, window.location.href);
  return parseRoute(parsed.pathname, parsed.hash);
}

function intentFor(
  path: string,
  mode: NavigationIntent["mode"],
  targetIndex?: number,
  options?: NavigationCommitOptions,
): NavigationIntent {
  const next = locationRoute(path);
  return {
    current: currentRoute, originLocation: currentLocation, originIndex: currentIndex,
    next: next.name === "thread" && options?.autoFocus === false ? { ...next, autoFocus: false } : next,
    path, mode, targetIndex, onCommit: options?.onCommit,
    approved: new Set(), ready: false,
  };
}

window.addEventListener("popstate", (event: PopStateEvent) => {
  const targetIndex = historyIndex(window.history.state);
  if (restoringIndex !== undefined && targetIndex === restoringIndex) {
    event.stopImmediatePropagation();
    restoringIndex = undefined;
    if (pendingIntent?.ready) commit(pendingIntent);
    return;
  }
  if (resumedTraversal && targetIndex !== undefined && targetIndex === resumedTraversal.targetIndex) {
    const intent = resumedTraversal;
    resumedTraversal = undefined;
    if (currentIntent(intent)) { commit(intent); return; }
    // A newer navigation superseded the approved traversal while it was in
    // flight. Return to the still-published entry before committing that intent.
    event.stopImmediatePropagation();
    restoringIndex = currentIndex;
    window.history.go(currentIndex - targetIndex);
    return;
  }
  const path = locationPath();
  if (targetIndex === undefined) {
    // A caller that changes the URL outside the router and dispatches a
    // synthetic popstate has no traversal position. Treat that as a replace
    // request; real app history entries always use the indexed helpers above.
    replaceHistoryEntry(null, currentLocation);
    pendingIntent = intentFor(path, "replace");
    admit(pendingIntent);
    return;
  }
  const intent = intentFor(path, "traverse", targetIndex);
  pendingIntent = intent;
  admit(intent);
  if (pendingIntent === intent && !intent.ready) {
    event.stopImmediatePropagation();
    const delta = intent.originIndex - targetIndex;
    if (delta !== 0) {
      restoringIndex = intent.originIndex;
      window.history.go(delta);
    }
  }
});

export function navigate(path: string, options?: NavigateOptions): void {
  pendingIntent = intentFor(path, options?.replace ? "replace" : "push", undefined, options);
  admit(pendingIntent);
}

/**
 * The (negative) number of entries Back must go to reach `path`, when the
 * history came down from it: every entry between it and this one lies below
 * it (`path/…`). Undefined when Back does not lead there, including entries
 * from before a reload.
 */
export function historyStepsBackTo(path: string): number | undefined {
  for (let index = currentIndex - 1; index >= 0; index--) {
    const location = entryLocations.get(index);
    if (location === path) return index - currentIndex;
    if (location === undefined || !location.startsWith(`${path}/`)) return undefined;
  }
  return undefined;
}

/**
 * Goes up to `path` (a "‹ Settings" style link): back through the entries
 * that came down from it, so the link and browser or Android Back walk the
 * same stack; otherwise this entry is replaced. Guards run either way.
 */
export function navigateUp(path: string): void {
  const steps = historyStepsBackTo(path);
  if (steps === undefined) navigate(path, { replace: true });
  else window.history.go(steps);
}

/**
 * Goes back to wherever the user came from: the previous entry when this
 * document opened it, otherwise (a deep link or a reload) this entry is
 * replaced with `fallback`. Guards run either way.
 */
export function navigateBack(fallback: string, options?: NavigationCommitOptions): void {
  const targetIndex = currentIndex - 1;
  const location = entryLocations.get(targetIndex);
  if (location === undefined) {
    navigate(fallback, { ...options, replace: true });
  } else if (options) {
    pendingIntent = intentFor(location, "traverse", targetIndex, options);
    admit(pendingIntent);
  } else {
    window.history.back();
  }
}

/**
 * The entry Back reaches on leaving `path` and the entries below it (such as
 * an automation's page and its editor): its route, and the (negative) number
 * of entries Back must go. Undefined when this document did not open it,
 * as after a deep link or a reload.
 */
export function historyEntryBefore(path: string): { readonly route: Route; readonly steps: number } | undefined {
  for (let index = currentIndex - 1; index >= 0; index--) {
    const location = entryLocations.get(index);
    if (location === undefined) return undefined;
    if (location === path || location.startsWith(`${path}/`)) continue;
    return { route: locationRoute(location), steps: index - currentIndex };
  }
  return undefined;
}

/**
 * Leaves `path` and the entries below it: back to the entry before them when
 * `accept` takes its route, so the destination keeps its state and Back never
 * lands on a page that is gone (a deleted automation's); otherwise this entry
 * is replaced with `fallback`. Guards run either way.
 */
export function navigateOut(path: string, accept: (route: Route) => boolean, fallback: string): void {
  const before = historyEntryBefore(path);
  if (before && accept(before.route)) window.history.go(before.steps);
  else navigate(fallback, { replace: true });
}

export function installNavigationBlocker(blocker: NavigationBlocker): () => void {
  blockers.add(blocker);
  return () => blockers.delete(blocker);
}

export function threadPath(threadId: string): string {
  return `/threads/${encodeURIComponent(threadId)}`;
}

export function threadSearchPath(): string {
  return "/search";
}

/** Identity of the current same-document entry for transient view state. */
export function routeHistoryIndex(): number {
  return currentIndex;
}

export function settingsPath(page?: SettingsPage, resource: SettingsResourceRoute = {}): string {
  if (!page) return "/settings";
  const base = `/settings/${settingsPageSlugs[page]}`;
  return isSettingsResourcePage(page) ? `${base}${settingsResourceSuffix(resource)}` : base;
}

export function usagePath(): string {
  return "/usage";
}

export function automationsPath(threadId?: string): string {
  return threadId ? `/threads/${encodeURIComponent(threadId)}/automations` : "/automations";
}

export function automationCreatePath(threadId: string): string {
  return `${automationsPath(threadId)}/new`;
}

export function automationPath(automationId: string): string {
  return `/automations/${encodeURIComponent(automationId)}`;
}

export function automationEditPath(automationId: string): string {
  return `${automationPath(automationId)}/edit`;
}

export function threadTurnPath(threadId: string, turnId: string, target: "turn" | "response" | "summary" = "turn"): string {
  return `${threadPath(threadId)}#turn=${encodeURIComponent(turnId)}${target === "turn" ? "" : `&${target}`}`;
}

/** Serialize a route back to the path navigate()/history expect. */
export function routePath(route: Route): string {
  if (route.name === "home") return "/";
  if (route.name === "archived") return "/archived";
  if (route.name === "thread-search") return threadSearchPath();
  if (route.name === "usage") return usagePath();
  if (route.name === "automations") return automationsPath(route.threadId);
  if (route.name === "automation-create") return automationCreatePath(route.threadId);
  if (route.name === "automation") {
    return route.edit ? automationEditPath(route.automationId) : automationPath(route.automationId);
  }
  if (route.name === "settings") return settingsPath(route.page, route);
  if (route.focusTurnId) return threadTurnPath(route.threadId, route.focusTurnId, route.focusSummary ? "summary" : route.focusResponse ? "response" : "turn");
  return threadPath(route.threadId);
}

export function sameRoute(a: Route, b: Route): boolean {
  return routePath(a) === routePath(b);
}

export function subscribeRoute(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useRoute(): Route {
  return useSyncExternalStore(
    subscribeRoute,
    () => currentRoute,
    () => currentRoute,
  );
}

export function openExternal(url: string): void {
  const parsed = new URL(url, window.location.href);
  if (!["http:", "https:", "mailto:"].includes(parsed.protocol)) return;
  window.open(parsed.href, "_blank", "noopener,noreferrer");
}

function parseTurnHash(hash: string): { focusTurnId: string; focusResponse?: boolean; focusSummary?: boolean } | undefined {
  const match = /^#turn=([^&]+)(?:&(response|summary))?$/.exec(hash);
  if (!match?.[1]) return undefined;
  try {
    const turnId = decodeURIComponent(match[1]);
    return turnId.length >= 1 && turnId.length <= 160
      ? {
          focusTurnId: turnId,
          ...(match[2] ? { focusResponse: true } : {}),
          ...(match[2] === "summary" ? { focusSummary: true } : {}),
        }
      : undefined;
  } catch {
    return undefined;
  }
}
