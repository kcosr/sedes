// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({
  android: true, available: true, read: vi.fn(), clear: vi.fn(), setEnabled: vi.fn(),
  addListener: vi.fn(), bootstrap: vi.fn(), mark: vi.fn(), report: vi.fn(), remove: vi.fn(),
}));
vi.mock("@capacitor/core", () => ({
  registerPlugin: (name: string) => name === "StartupDiagnostics" ? bridge : {},
  Capacitor: {
    getPlatform: () => bridge.android ? "android" : "web",
    isNativePlatform: () => bridge.android,
    isPluginAvailable: (name: string) => bridge.available && name === "StartupDiagnostics",
  },
}));
import {
  clearAndroidStartupLog, installAndroidStartupDiagnostics, readAndroidStartupLog, setAndroidStartupEnabled,
} from "./android-startup-diagnostics.js";
import { beginResumeWork, markResumeSignal, useResumeCommit } from "./android-resume-timing.js";
import { BrowserEventStreamTransport } from "../api/EventStreamTransport.js";
import { DiagnosticsSettingsPage } from "../components/settings/pages/DiagnosticsSettingsPage.js";

const entry = {
  kind: "restart", wallTimeMilliseconds: 1710453500000, processAgeMilliseconds: 100000,
  sincePauseMilliseconds: 5000, milestonesMilliseconds: { resumeStart: 1, frameSubmitted: 150, webFrames: 351 },
};
const snapshot = { enabled: true, maximumEntries: 20, entries: [entry] };
beforeEach(() => {
  bridge.android = bridge.available = true;
  bridge.addListener.mockResolvedValue({ remove: bridge.remove });
  bridge.bootstrap.mockResolvedValue({ id: 1 });
  bridge.read.mockResolvedValue(snapshot);
  bridge.mark.mockResolvedValue(undefined);
  bridge.report.mockResolvedValue(undefined);
  bridge.clear.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it("observes cold commit and subsequent foreground frames, superseding stale callbacks", async () => {
  vi.useFakeTimers();
  const observer = installAndroidStartupDiagnostics()!;
  observer.reactCommitted();
  await vi.advanceTimersByTimeAsync(40);
  const foreground = bridge.addListener.mock.calls[0]![1];
  foreground({ id: 2 });
  await vi.advanceTimersByTimeAsync(16);
  foreground({ id: 3 });
  foreground({ id: 2 });
  await vi.advanceTimersByTimeAsync(40);
  observer.dispose();
  foreground({ id: 4 });
  await vi.advanceTimersByTimeAsync(40);
  expect(bridge.remove).toHaveBeenCalledOnce();
  expect(bridge.mark.mock.calls.map(([args]) => args)).toEqual([
    { id: 1, event: "reactCommit" }, { id: 1, event: "webVisible" }, { id: 1, event: "webFrames" },
    { id: 2, event: "webResumed" }, { id: 2, event: "webVisible" },
    { id: 3, event: "webResumed" }, { id: 3, event: "webVisible" }, { id: 3, event: "webFrames" },
  ]);
});

it("waits for document visibility if the native resume comes first", async () => {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const observer = installAndroidStartupDiagnostics()!;
  bridge.addListener.mock.calls[0]![1]({ id: 3 });
  await vi.advanceTimersByTimeAsync(48);
  expect(bridge.mark.mock.calls).toEqual([[{ id: 3, event: "webResumed" }]]);
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(48);
  expect(bridge.mark).toHaveBeenLastCalledWith({ id: 3, event: "webFrames" });
  observer.dispose();
});

it("keeps disabled launches quiet and does not block React on bridge failures", async () => {
  bridge.bootstrap.mockResolvedValueOnce({ id: 0 }).mockRejectedValueOnce(new Error("native failure"));
  for (let i = 0; i < 2; i++) {
    const observer = installAndroidStartupDiagnostics()!;
    observer.reactCommitted();
    await Promise.resolve();
    await Promise.resolve();
    observer.dispose();
  }
  expect(bridge.mark).not.toHaveBeenCalled();
});

it("uses Android's saved switch, copies stopped traces and clears them independently of voice", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  bridge.setEnabled.mockResolvedValue({ ...snapshot, enabled: false });
  render(<DiagnosticsSettingsPage />);
  const toggle = screen.getByTestId("startup-diagnostics-toggle");
  await waitFor(() => expect(toggle).toHaveAttribute("data-state", "checked"));
  fireEvent.click(toggle);
  expect(bridge.setEnabled).toHaveBeenCalledWith({ enabled: false });
  await waitFor(() => expect(toggle).toHaveAttribute("data-state", "unchecked"));
  bridge.read.mockResolvedValue({ ...snapshot, enabled: false, secret: "private", entries: [{ ...entry, title: "private" }] });
  fireEvent.click(screen.getByRole("button", { name: "Copy log" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
  expect(JSON.parse(writeText.mock.calls[0]![0]).androidStartup).toEqual({ ...snapshot, enabled: false });
  fireEvent.click(screen.getByRole("button", { name: "Clear copy buffer" }));
  await screen.findByText("Copy buffer cleared.");
  expect(bridge.clear).toHaveBeenCalledOnce();
  bridge.setEnabled.mockRejectedValue(new Error("private"));
  fireEvent.click(toggle);
  await screen.findByText(/Could not save the startup/);
  expect(toggle).toHaveAttribute("data-state", "unchecked");
});

it("rejects unbounded or unrecognized trace data without forwarding native exceptions", async () => {
  for (const entries of [Array(21).fill(entry), [{ ...entry, kind: "private" }],
    [{ ...entry, milestonesMilliseconds: { webFrames: -1 } }],
    [{ ...entry, milestonesMilliseconds: { private: 10 } }]]) {
    bridge.read.mockResolvedValueOnce({ ...snapshot, entries });
    expect(await readAndroidStartupLog()).toEqual({ status: "unavailable" });
  }
  bridge.read.mockRejectedValueOnce(new Error("private"));
  expect(await readAndroidStartupLog()).toEqual({ status: "unavailable" });
});

it("makes no bridge calls without the packaged Android plugin", async () => {
  bridge.android = false;
  expect(installAndroidStartupDiagnostics()).toBeUndefined();
  bridge.android = true;
  bridge.available = false;
  expect(await readAndroidStartupLog()).toBeUndefined();
  expect(bridge.bootstrap).not.toHaveBeenCalled();
  expect(bridge.read).not.toHaveBeenCalled();
});

function probe(id: number, age = 20) {
  window.dispatchEvent(new CustomEvent("sedes:resume-probe", { detail: { id, wallTimeMilliseconds: Date.now() - age } }));
}

it("aligns pre-bridge work, React commits and browser entries with the native attempt", async () => {
  vi.useFakeTimers();
  const callbacks = new Map<string, (entries: object[]) => void>();
  const disconnect = vi.fn();
  vi.stubGlobal("PerformanceObserver", class {
    static supportedEntryTypes = ["longtask", "long-animation-frame"];
    constructor(readonly callback: (list: unknown) => void) {}
    observe({ type }: { type: string }) {
      callbacks.set(type, entries => this.callback({ getEntries: () => entries }));
    }
    takeRecords() { return []; }
    disconnect = disconnect;
  });
  const observer = installAndroidStartupDiagnostics()!;
  function Render() {
    useResumeCommit("threadRenderToCommit");
    return null;
  }
  try {
    expect(beginResumeWork("voiceUpdate")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(500);
    const now = performance.now();
    probe(2);
    markResumeSignal("appActive");
    const finish = beginResumeWork("sessionRefresh");
    new BrowserEventStreamTransport().reconnectAll();
    render(<Render />);
    await vi.advanceTimersByTimeAsync(85);
    finish!();
    bridge.addListener.mock.calls[0]![1]({ id: 2 });
    callbacks.get("longtask")!([
      { entryType: "longtask", startTime: now - 400, duration: 60 },
      { entryType: "longtask", startTime: now + 5, duration: 78, attribution: ["secret"] },
    ]);
    callbacks.get("long-animation-frame")!([
      { entryType: "long-animation-frame", startTime: now + 2, duration: 80, styleAndLayoutStart: now + 72, scripts: ["secret"] },
    ]);
    await vi.advanceTimersByTimeAsync(1600);
    expect(bridge.report).toHaveBeenCalledOnce();
    const report = bridge.report.mock.calls[0]![0];
    expect(report).toMatchObject({ id: 2, longTasksSupported: true, longFramesSupported: true, truncated: false });
    expect(report.events).toEqual(expect.arrayContaining([
      { name: "probe", startMilliseconds: 20 },
      { name: "appActive", startMilliseconds: 20 },
      { name: "reconnectStreams", startMilliseconds: 20, durationMilliseconds: 0, count: 0 },
      { name: "sessionRefresh", startMilliseconds: 20, durationMilliseconds: 85 },
      { name: "threadRenderToCommit", startMilliseconds: 20, durationMilliseconds: 0 },
      { name: "longTask", startMilliseconds: 25, durationMilliseconds: 78 },
      { name: "longFrame", startMilliseconds: 22, durationMilliseconds: 80 },
      { name: "styleAndLayout", startMilliseconds: 92, durationMilliseconds: 10 },
      { name: "foreground", startMilliseconds: 105 },
      expect.objectContaining({ name: "firstFrame" }), expect.objectContaining({ name: "frameTwo" }),
    ]));
    expect(report.events.filter((e: { name: string }) => e.name === "longTask")).toHaveLength(1);
    expect(JSON.stringify(report)).not.toContain("secret");
    expect(disconnect).toHaveBeenCalledTimes(2);
    expect(beginResumeWork("voiceUpdate")).toBeUndefined();
  } finally { observer.dispose(); }
});

it("fences old completions, bounds repeated events and flushes on copy, timeout and opt-out", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("PerformanceObserver", undefined);
  const observer = installAndroidStartupDiagnostics()!;
  try {
    probe(2);
    const stale = beginResumeWork("voiceRefresh");
    probe(3);
    probe(2);
    stale!();
    for (let i = 0; i < 50; i++) markResumeSignal("appVisible");
    await readAndroidStartupLog();
    const report = bridge.report.mock.calls[0]![0];
    expect(report).toMatchObject({ id: 3, longTasksSupported: false, truncated: true });
    expect(report.events).toHaveLength(7);
    await vi.advanceTimersByTimeAsync(12_001);
    expect(bridge.report).toHaveBeenCalledTimes(2);
    probe(4);
    await clearAndroidStartupLog();
    await vi.advanceTimersByTimeAsync(12_001);
    expect(bridge.report).toHaveBeenCalledTimes(2);
    probe(5);
    bridge.setEnabled.mockResolvedValueOnce({ ...snapshot, enabled: false });
    await setAndroidStartupEnabled(false);
    expect(bridge.report.mock.calls[2]![0].id).toBe(5);
    expect(beginResumeWork("threadEvent")).toBeUndefined();
  } finally { observer.dispose(); }
});

it("accepts bounded resume reports, rejects malformed rows and strips extra attribution", async () => {
  const event = { name: "probe", startMilliseconds: 50 };
  function feed(events: unknown[]) {
    bridge.read.mockResolvedValueOnce({ ...snapshot, entries: [{ ...entry,
      milestonesMilliseconds: { probeSent: 10, probeReturned: 65, resumeVisualReady: 82, foregroundSent: 12 },
      webWork: { longTasksSupported: false, longFramesSupported: true, truncated: false, events },
    }] });
  }
  feed([{ ...event, url: "secret" }]);
  expect(await readAndroidStartupLog()).toMatchObject({ entries: [{ webWork: { events: [event] } }] });
  for (const rows of [Array(49).fill(event), [{ ...event, name: "private" }], [{ ...event, durationMilliseconds: -1 }]]) {
    feed(rows);
    expect(await readAndroidStartupLog()).toEqual({ status: "unavailable" });
  }
});
