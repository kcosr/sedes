import type { ThreadSearchInput, ThreadSearchPage } from "../../shared/protocol/thread-search.js";
import { ApiError, type ApiClient } from "../api/ApiClient.js";

interface SearchCriteria {
  readonly query: string;
  readonly scope: "all" | "current";
  readonly projectId: string;
  readonly lifecycle: NonNullable<ThreadSearchInput["lifecycle"]> | "";
}

interface SearchResult {
  readonly key: string;
  readonly page?: ThreadSearchPage;
  readonly pending: boolean;
  readonly appended?: boolean;
  readonly error?: { readonly message: string; readonly retryAppend: boolean };
}

interface SearchState extends SearchCriteria {
  readonly result?: SearchResult;
}

/** A workbench history entry retains its search in memory while a hit is open. */
export class ThreadSearchSession {
  #state: SearchState;
  readonly #listeners = new Set<() => void>();
  #request?: AbortController;
  scrollTop = 0;
  focusedHref?: string;

  constructor(query = "") {
    this.#state = { query, scope: "all", projectId: "", lifecycle: "" };
  }

  getSnapshot = (): SearchState => this.#state;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  updateCriteria(changes: Partial<SearchCriteria>): void {
    this.#publish({ ...this.#state, ...changes });
  }

  discardResults(): void {
    this.#request?.abort();
    this.#request = undefined;
    this.scrollTop = 0;
    this.focusedHref = undefined;
    if (this.#state.result) this.#publish({ ...this.#state, result: undefined });
  }

  cancel(): void {
    this.#request?.abort();
    this.#request = undefined;
    const result = this.#state.result;
    if (result?.pending) this.#publish({
      ...this.#state, result: result.page ? { ...result, pending: false } : undefined,
    });
  }

  async load(api: Pick<ApiClient, "searchThreads">, input: ThreadSearchInput, append = false): Promise<void> {
    const key = JSON.stringify(input);
    const result = this.#state.result?.key === key ? this.#state.result : undefined;
    const cursor = append ? result?.page?.nextCursor : undefined;
    if (result?.pending || (append && !cursor)) return;

    this.#request?.abort();
    const request = new AbortController();
    this.#request = request;
    const previousPage = result?.page;
    let continuing = Boolean(cursor);
    const readPage = (nextCursor?: string) => {
      request.signal.throwIfAborted();
      return api.searchThreads({ ...input, cursor: nextCursor }, request.signal);
    };
    async function refreshResults(): Promise<ThreadSearchPage> {
      let page = await readPage();
      const items = [...page.items];
      const seen = new Set<string>();
      const previousCount = previousPage?.items.length ?? 0;
      while (page.nextCursor && items.length < previousCount) {
        if (seen.has(page.nextCursor) || page.items.length === 0) {
          throw new Error("Thread search did not advance to the next page.");
        }
        seen.add(page.nextCursor);
        page = await readPage(page.nextCursor);
        items.push(...page.items);
      }
      return { items, nextCursor: page.nextCursor };
    }
    this.#publish({ ...this.#state, result: { key, page: previousPage, pending: true } });
    try {
      let page: ThreadSearchPage;
      try {
        page = cursor ? await readPage(cursor) : await refreshResults();
      } catch (error) {
        if (!cursor || request.signal.aborted || !(error instanceof ApiError) || error.code !== "cursor_invalid") throw error;
        continuing = false;
        page = await refreshResults();
      }
      if (request.signal.aborted) return;
      this.#publish({ ...this.#state, result: {
        key,
        page: continuing && previousPage ? { items: [...previousPage.items, ...page.items], nextCursor: page.nextCursor } : page,
        pending: false,
        appended: continuing,
      } });
    } catch (error) {
      if (request.signal.aborted) return;
      const denied = error instanceof ApiError && (error.status === 401 || error.status === 403);
      this.#publish({ ...this.#state, result: {
        key, page: denied ? undefined : previousPage, pending: false,
        error: {
          message: error instanceof Error ? error.message : "Could not search threads.",
          retryAppend: continuing && !denied,
        },
      } });
    } finally {
      if (this.#request === request) this.#request = undefined;
    }
  }

  #publish(state: SearchState): void {
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }
}
