import { useSyncExternalStore } from "react";

// These preferences belong to the Voice bar on this device across Sedes connections.
function devicePreference<T extends boolean | string>(
  storageKey: string, defaultValue: T, decode: (stored: string | null) => T, encode: (value: T) => string = String,
) {
  /** The value this device shows until a write or a storage event; a write storage refuses still holds for this session. */
  let cachedValue: T | undefined;
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of listeners) listener(); };
  if (typeof window !== "undefined") window.addEventListener("storage", event => {
    if (event.key !== null && event.key !== storageKey) return;
    cachedValue = undefined;
    notify();
  });

  function read(): T {
    if (cachedValue === undefined) {
      try {
        cachedValue = decode(localStorage.getItem(storageKey));
      } catch { cachedValue = defaultValue; }
    }
    return cachedValue;
  }
  function write(value: T): void {
    cachedValue = value;
    try {
      if (value === defaultValue) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, encode(value));
    } catch { /* The choice still applies in this session. */ }
    notify();
  }
  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  return function useDevicePreference(): readonly [T, (value: T) => void] {
    const value = useSyncExternalStore(subscribe, read, () => defaultValue);
    return [value, write] as const;
  };
}

function deviceToggle(storageKey: string, defaultValue = false) {
  return devicePreference(storageKey, defaultValue, stored => stored === "true" || stored === "false" ? stored === "true" : defaultValue);
}

// Keep one device setting. "true" means Always on both platforms and the default is stored by omission.
export type VoiceBarVisibility = "always" | "enabled" | "floating" | "hidden";
export const useVoiceBarVisibility = devicePreference<VoiceBarVisibility>("sedes-device-voice-bar-when-off", "enabled",
  stored => stored === "true" ? "always" : stored === "floating" || stored === "hidden" ? stored : "enabled",
  value => value === "always" ? "true" : value);
export const useHideFloatingBarInSedes = deviceToggle("sedes-device-hide-floating-bar-in-sedes");
export const useTapFloatingIconToRecord = deviceToggle("sedes-device-tap-floating-icon-to-record");
export const useLargeVoiceControls = deviceToggle("sedes-device-large-voice-controls");
export const useShowCallCost = deviceToggle("sedes-device-show-call-cost", true);
export const useRealtimeVideo = deviceToggle("sedes-device-realtime-video");
export const useKeepSharingWithScreenOff = deviceToggle("sedes-device-keep-sharing-with-screen-off");
