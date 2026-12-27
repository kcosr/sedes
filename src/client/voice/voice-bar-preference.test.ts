// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useKeepSharingWithScreenOff, useLargeVoiceControls, useRealtimeVideo, useShowCallCost, useTapFloatingIconToRecord, useVoiceBarVisibility } from "./voice-bar-preference.js";

const key = "sedes-device-voice-bar-when-off";
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  // A cleared store reaches the module as another tab's clear would.
  act(() => { window.dispatchEvent(new StorageEvent("storage", { key: null })); });
});

describe("in-app voice bar", () => {
  it("defaults to When enabled, persists across mounts and updates every device reader at once", () => {
    const settings = renderHook(() => useVoiceBarVisibility());
    const card = renderHook(() => useVoiceBarVisibility());
    expect(settings.result.current[0]).toBe("enabled");
    act(() => settings.result.current[1]("always"));
    expect(card.result.current[0]).toBe("always");
    settings.unmount();
    const reconnected = renderHook(() => useVoiceBarVisibility());
    expect(reconnected.result.current[0]).toBe("always");
    expect(localStorage.getItem(key)).toBe("true");
    act(() => card.result.current[1]("enabled"));
    expect(reconnected.result.current[0]).toBe("enabled");
    expect(localStorage.getItem(key)).toBeNull();
  });
  it("follows a change made in another tab", () => {
    const { result } = renderHook(() => useVoiceBarVisibility());
    localStorage.setItem(key, "true");
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key, newValue: "true" })); });
    expect(result.current[0]).toBe("always");
  });
  it("reads as When enabled when storage is unavailable and keeps a refused write for this session", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("SecurityError"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("QuotaExceededError"); });
    const { result } = renderHook(() => useVoiceBarVisibility());
    expect(result.current[0]).toBe("enabled");
    act(() => result.current[1]("always"));
    expect(result.current[0]).toBe("always");
  });
});

it("shows cost by default and restores a saved opt-out across readers and reloads", () => {
  const costKey = "sedes-device-show-call-cost";
  const sheet = renderHook(() => useShowCallCost());
  const bar = renderHook(() => useShowCallCost());
  expect(sheet.result.current[0]).toBe(true);
  act(() => sheet.result.current[1](false));
  expect(bar.result.current[0]).toBe(false);
  expect(localStorage.getItem(costKey)).toBe("false");
  act(() => window.dispatchEvent(new StorageEvent("storage", { key: costKey })));
  expect(bar.result.current[0]).toBe(false);
  act(() => bar.result.current[1](true));
  expect(sheet.result.current[0]).toBe(true);
  expect(localStorage.getItem(costKey)).toBeNull();
});

it.each([
  ["sedes-device-tap-floating-icon-to-record", useTapFloatingIconToRecord],
  ["sedes-device-realtime-video", useRealtimeVideo],
  ["sedes-device-keep-sharing-with-screen-off", useKeepSharingWithScreenOff],
] as const)("requires an explicit device opt-in for %s", (key, usePreference) => {
  localStorage.setItem(key, "yes");
  const settings = renderHook(() => usePreference());
  expect(settings.result.current[0]).toBe(false);
  act(() => settings.result.current[1](true));
  settings.unmount();
  act(() => window.dispatchEvent(new StorageEvent("storage", { key })));
  const bar = renderHook(() => usePreference());
  expect(bar.result.current[0]).toBe(true);
  act(() => bar.result.current[1](false));
  expect(localStorage.getItem(key)).toBeNull();
});

it("stores the large controls separately and refreshes only the changed preference", () => {
  const largeKey = "sedes-device-large-voice-controls";
  const large = renderHook(() => useLargeVoiceControls());
  const show = renderHook(() => useVoiceBarVisibility());
  act(() => large.result.current[1](true));
  expect(localStorage.getItem(largeKey)).toBe("true");
  expect(localStorage.getItem(key)).toBeNull();
  expect(show.result.current[0]).toBe("enabled");
  act(() => show.result.current[1]("hidden"));
  localStorage.clear();
  act(() => window.dispatchEvent(new StorageEvent("storage", { key: largeKey })));
  expect(large.result.current[0]).toBe(false);
  expect(show.result.current[0]).toBe("hidden");
});
