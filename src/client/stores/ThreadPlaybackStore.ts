import { useEffect, useSyncExternalStore } from "react";
import type { ThreadPlaybackOverride, ThreadPlaybackOverrides } from "../../shared/protocol/thread-playback.js";
import type { ApiClient } from "../api/ApiClient.js";

interface State {
  data?: ThreadPlaybackOverrides;
  loadingError?: string;
}

/** Load on opening a playback control. The live stream only invalidates active readers. */
export class ThreadPlaybackStore {
  readonly #listeners = new Set<() => void>();
  readonly #controller = new AbortController();
  #state: State = {};
  #reading?: Promise<void>;
  #readAgain = false;

  constructor(readonly api: Pick<ApiClient, "readThreadPlaybackOverrides" | "setThreadPlaybackOverride" | "resetThreadPlaybackOverrides">) {}
  getSnapshot = (): State => this.#state;
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  #accept(data: ThreadPlaybackOverrides): void {
    if (this.#controller.signal.aborted || (this.#state.data && data.revision < this.#state.data.revision)) return;
    this.#state = { data };
    this.#listeners.forEach(listener => listener());
  }

  refresh(): Promise<void> {
    if (this.#reading) return this.#reading;
    this.#reading = (async () => {
      do {
        this.#readAgain = false;
        try {
          const data = await this.api.readThreadPlaybackOverrides(this.#controller.signal);
          if (!this.#readAgain) this.#accept(data);
        } catch (cause) {
          if (!this.#controller.signal.aborted) {
            this.#state = { ...this.#state, loadingError: cause instanceof Error ? cause.message : "Could not load thread playback." };
            this.#listeners.forEach(listener => listener());
          }
        }
      } while (this.#readAgain && this.#listeners.size > 0 && !this.#controller.signal.aborted);
    })().finally(() => { this.#reading = undefined; });
    return this.#reading;
  }

  invalidate(): void {
    // A menu can reopen and reuse an in-flight read even if it is closed now.
    if (this.#reading) this.#readAgain = true;
    else if (this.#listeners.size) void this.refresh();
  }

  async set(threadId: string, override: ThreadPlaybackOverride | null, revision: number): Promise<void> {
    await this.#mutate(this.api.setThreadPlaybackOverride(threadId, override, revision));
  }
  async reset(revision: number): Promise<void> {
    await this.#mutate(this.api.resetThreadPlaybackOverrides(revision));
  }
  async #mutate(request: Promise<ThreadPlaybackOverrides>): Promise<void> {
    try {
      this.#accept(await request);
    } catch (cause) {
      this.invalidate();
      throw cause;
    }
  }
  dispose(): void {
    this.#controller.abort();
    this.#listeners.clear();
  }
}

export function useThreadPlayback(store: ThreadPlaybackStore) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  useEffect(() => { void store.refresh(); }, [store]);
  return state;
}
