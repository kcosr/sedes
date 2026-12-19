import { useSyncExternalStore } from "react";
import type {
  ApplicationPreferences,
  UpdateApplicationPreferencesRequest,
} from "../../../shared/protocol/application-preferences.js";

interface PreferenceState {
  readonly preferences?: ApplicationPreferences;
  readonly pending?: "read" | "write";
  readonly error?: string;
}

const empty: PreferenceState = {};

/** One revision per authenticated application shell. The Voice sheet can be
 * open over either settings page, and a save can outlive the sheet. */
export function createApplicationPreferenceControls(api: {
  read(): Promise<ApplicationPreferences>;
  update(request: UpdateApplicationPreferencesRequest): Promise<ApplicationPreferences>;
}) {
  let state = empty;
  const listeners = new Set<() => void>();

  function publish(next: PreferenceState) {
    state = listeners.size ? next : empty;
    listeners.forEach(listener => listener());
  }
  async function load() {
    if (state.pending) return;
    // Keep any confirmed preferences visible on retry. The snapshot also identifies
    // this read, which can be superseded if the last editor closes and reopens.
    const reading: PreferenceState = { preferences: state.preferences, pending: "read" };
    publish(reading);
    try {
      const preferences = await api.read();
      if (state === reading) publish({ preferences });
    } catch {
      if (state === reading) publish({ preferences: reading.preferences, error: "Could not load account preferences." });
    }
  }
  async function update(change: Partial<Omit<ApplicationPreferences, "revision">>) {
    const previous = state.preferences;
    if (!previous || state.pending) return;
    const next = { ...previous, ...change };
    const { revision: expectedRevision, ...values } = next;
    publish({ preferences: next, pending: "write" });
    try {
      publish({ preferences: await api.update({ ...values, expectedRevision }) });
    } catch {
      publish({ preferences: previous, error: "Could not save account preferences." });
    }
  }
  function subscribe(listener: () => void) {
    listeners.add(listener);
    if (!state.preferences) void load();
    return () => {
      listeners.delete(listener);
      // Abandon reads, but a write may already have committed on the server.
      if (!listeners.size && state.pending !== "write") state = empty;
    };
  }
  return { subscribe, getSnapshot: () => state, load, update };
}

export type ApplicationPreferenceControls = ReturnType<typeof createApplicationPreferenceControls>;

const noSubscription = () => () => {};
const noSnapshot = () => empty;

export function useAccountPreferences(controls?: ApplicationPreferenceControls) {
  const current = useSyncExternalStore(controls?.subscribe ?? noSubscription, controls?.getSnapshot ?? noSnapshot);
  return {
    preferences: current.preferences,
    saving: current.pending !== undefined,
    error: current.error,
    load: () => controls?.load(),
    update: async (change: Partial<Omit<ApplicationPreferences, "revision">>) => { await controls?.update(change); },
  };
}
