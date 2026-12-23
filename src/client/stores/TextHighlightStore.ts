import { useSyncExternalStore } from "react";
import type { TextHighlightSettings, UpdateTextHighlightsRequest } from "../../shared/protocol/text-highlights.js";
import type { ApiClient } from "../api/ApiClient.js";

interface State {
  readonly settings?: TextHighlightSettings;
  readonly error?: string;
  readonly saving: boolean;
}

/** One confirmed rule library per authenticated shell. The editor owns its draft. */
export class TextHighlightStore {
  #state: State = { saving: false };
  readonly #listeners = new Set<() => void>();
  #controller = new AbortController();
  #loading?: Promise<void>;
  #readAgain = false;

  constructor(readonly api: Pick<ApiClient, "readTextHighlights" | "updateTextHighlights">) {}

  getSnapshot = (): State => this.#state;
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  #publish(state: State): void {
    if (this.#controller.signal.aborted) return;
    this.#state = state;
    this.#listeners.forEach(listener => listener());
  }

  #accept(settings: TextHighlightSettings): void {
    // SSE can trigger a read before the corresponding PUT returns. Keep the
    // object stable for an unchanged revision so replies keep their parser.
    const current = this.#state.settings;
    if (current && current.revision >= settings.revision) {
      if (this.#state.error) this.#publish({ saving: this.#state.saving, settings: current });
      return;
    }
    this.#publish({ saving: this.#state.saving, settings });
  }

  refresh({ replace = false } = {}): Promise<void> {
    if (this.#controller.signal.aborted) return Promise.resolve();
    if (this.#loading && !replace) {
      // A hint can arrive after the server took the snapshot for the active
      // read. Coalesce a burst into one follow-up before exposing the result.
      this.#readAgain = true;
      return this.#loading;
    }
    // Reads from a lost connection may never settle. Supersede them on a
    // new connection, snapshot or failed write, even if fetch ignores abort.
    if (this.#loading) {
      this.#controller.abort();
      this.#controller = new AbortController();
      this.#readAgain = false;
    }
    const { signal } = this.#controller;
    this.#loading = this.#read(signal).finally(() => {
      if (signal.aborted) return;
      this.#loading = undefined;
      if (this.#readAgain) {
        this.#readAgain = false;
        return this.refresh();
      }
    });
    return this.#loading;
  }

  async #read(signal: AbortSignal): Promise<void> {
    try {
      const settings = await this.api.readTextHighlights(signal);
      if (!signal.aborted && !this.#readAgain) this.#accept(settings);
    } catch {
      if (!signal.aborted && !this.#readAgain) {
        this.#publish({ ...this.#state, error: "Could not load text highlights." });
      }
    }
  }

  async save(request: UpdateTextHighlightsRequest): Promise<TextHighlightSettings> {
    if (this.#controller.signal.aborted || this.#state.saving) throw new Error("Cannot save text highlights right now.");
    this.#publish({ ...this.#state, saving: true });
    try {
      const settings = await this.api.updateTextHighlights(request);
      this.#accept(settings);
      return settings;
    } catch (error) {
      // A different client may have saved, or our response may have been lost.
      void this.refresh({ replace: true });
      throw error;
    } finally {
      this.#publish({ ...this.#state, saving: false });
    }
  }

  dispose(): void {
    this.#controller.abort();
    this.#listeners.clear();
  }
}

export function useTextHighlights(store: TextHighlightStore) {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
