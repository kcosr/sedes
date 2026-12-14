// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({
  android: true, available: true, read: vi.fn(), clear: vi.fn(), setEnabled: vi.fn(),
  addListener: vi.fn(), bootstrap: vi.fn(), mark: vi.fn(), remove: vi.fn(),
}));
vi.mock("@capacitor/core", () => ({
  registerPlugin: (name: string) => name === "StartupDiagnostics" ? bridge : {},
  Capacitor: {
    getPlatform: () => bridge.android ? "android" : "web",
    isNativePlatform: () => bridge.android,
    isPluginAvailable: (name: string) => bridge.available && name === "StartupDiagnostics",
  },
}));
import { installAndroidStartupDiagnostics, readAndroidStartupLog } from "./android-startup-diagnostics.js";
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
