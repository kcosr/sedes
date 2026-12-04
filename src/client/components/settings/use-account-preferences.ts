import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ApplicationPreferences,
  UpdateApplicationPreferencesRequest,
} from "../../../shared/protocol/application-preferences.js";

export interface ApplicationPreferenceControls {
  read(): Promise<ApplicationPreferences>;
  update(request: UpdateApplicationPreferencesRequest): Promise<ApplicationPreferences>;
}

interface PreferenceState {
  readonly controls: ApplicationPreferenceControls;
  readonly preferences?: ApplicationPreferences;
  readonly saving?: boolean;
  readonly error?: string;
}

export function useAccountPreferences(controls?: ApplicationPreferenceControls) {
  const [state, setState] = useState<PreferenceState>();
  const pending = useRef<symbol | undefined>(undefined);
  const load = useCallback(async () => {
    if (!controls || pending.current) return;
    const request = Symbol();
    pending.current = request;
    setState({ controls });
    try {
      const preferences = await controls.read();
      if (pending.current === request) setState({ controls, preferences });
    } catch {
      if (pending.current === request) setState({ controls, error: "Could not load account preferences." });
    } finally {
      if (pending.current === request) pending.current = undefined;
    }
  }, [controls]);
  useEffect(() => {
    void load();
    return () => { pending.current = undefined; };
  }, [load]);

  const current = state?.controls === controls ? state : undefined;
  const update = async (change: Partial<Omit<ApplicationPreferences, "revision">>) => {
    const previous = current?.preferences;
    if (!controls || !previous || current?.saving || pending.current) return;
    const request = Symbol();
    pending.current = request;
    const next = { ...previous, ...change };
    const { revision: expectedRevision, ...values } = next;
    setState({ controls, preferences: next, saving: true });
    try {
      const preferences = await controls.update({ ...values, expectedRevision });
      if (pending.current === request) setState({ controls, preferences });
    } catch {
      if (pending.current === request) setState({ controls, preferences: previous, error: "Could not save account preferences." });
    } finally {
      if (pending.current === request) pending.current = undefined;
    }
  };

  return { preferences: current?.preferences, saving: current?.saving ?? false, error: current?.error, load, update };
}
