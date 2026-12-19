import { useSyncExternalStore } from "react";

// These preferences belong to the Voice bar on this device across Sedes connections.
function deviceToggle(storageKey: string, defaultValue = false) {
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
      try {
        const stored = localStorage.getItem(storageKey);
        cachedValue = stored === "true" || stored === "false" ? stored === "true" : defaultValue;
      } catch { cachedValue = defaultValue; }
    }
    return cachedValue;
  }
  function write(value: boolean): void {
    cachedValue = value;
    try {
      if (value === defaultValue) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, String(value));
    } catch { /* The choice still applies in this session. */ }
    notify();
  }
  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  return function useDeviceToggle(): readonly [boolean, (value: boolean) => void] {
    const value = useSyncExternalStore(subscribe, read, () => defaultValue);
    return [value, write] as const;
  };
}

export const useShowVoiceBarWhenOff = deviceToggle("sedes-device-voice-bar-when-off");
export const useLargeVoiceControls = deviceToggle("sedes-device-large-voice-controls");
export const useShowCallCost = deviceToggle("sedes-device-show-call-cost", true);
export const useRealtimeVideo = deviceToggle("sedes-device-realtime-video");
export const useKeepSharingWithScreenOff = deviceToggle("sedes-device-keep-sharing-with-screen-off");
