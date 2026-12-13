import { useSyncExternalStore } from "react";

// Both preferences belong to this device across Sedes connections. Native
// voice settings are shared with Android and do not own the web layout.
function deviceToggle(storageKey: string) {
  /** The value this device shows until a write or a storage event; a write storage refuses still holds for this session. */
  let cachedValue: boolean | undefined;
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of listeners) listener(); };
  if (typeof window !== "undefined") window.addEventListener("storage", event => {
    if (event.key !== null && event.key !== storageKey) return;
    cachedValue = undefined;
    notify();
  });

  function read(): boolean {
    if (cachedValue === undefined) {
      try { cachedValue = localStorage.getItem(storageKey) === "true"; } catch { cachedValue = false; }
    }
    return cachedValue;
  }
  function write(value: boolean): void {
    cachedValue = value;
    try { if (value) localStorage.setItem(storageKey, "true"); else localStorage.removeItem(storageKey); } catch { /* The choice still applies in this session. */ }
    notify();
  }
  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  return function useDeviceToggle(): readonly [boolean, (value: boolean) => void] {
    const value = useSyncExternalStore(subscribe, read, () => false);
    return [value, write] as const;
  };
}

export const useShowVoiceBarWhenOff = deviceToggle("sedes-device-voice-bar-when-off");
export const useLargeVoiceControls = deviceToggle("sedes-device-large-voice-controls");
