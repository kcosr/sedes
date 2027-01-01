import { isElectronClient } from "../app/client-platform.js";
import { useSyncExternalStore } from "react";
import type { DesktopStatus } from "../../../electron/desktop-contract.js";

let status: DesktopStatus | undefined;
let focused = false;
const listeners = new Set<() => void>();
let unsubscribe: (() => void) | undefined;

function subscribe(listener: () => void): () => void {
  const host = window.sedesDesktop;
  if (!host) return () => {};
  listeners.add(listener);
  unsubscribe ??= host.subscribe((next, hasFocus) => {
    status = next;
    focused = hasFocus;
    for (const notify of listeners) notify();
  });
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      unsubscribe?.();
      unsubscribe = undefined;
      status = undefined;
      focused = false;
    }
  };
}

export function useDesktopStatus(): DesktopStatus | undefined {
  return useSyncExternalStore(subscribe, () => status);
}

// In Electron Chromium visibility alone is unreliable during audio playback.
export function desktopFocused(): boolean {
  return typeof window === "undefined" || (window.sedesDesktop ? focused : !isElectronClient());
}

export function useDesktopFocused(): boolean {
  return useSyncExternalStore(subscribe, desktopFocused);
}
