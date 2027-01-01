// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DesktopActivity, DesktopData, DesktopStatus, DesktopVoice, DesktopWidgetBridge,
} from "../../../../electron/desktop-contract.js";
import { DesktopWidget } from "./DesktopWidget.js";

const status: DesktopStatus = {
  tray: true, closeToTray: true, wayland: false, above: false, reveal: 0,
  preferences: { enabled: true, pinned: true, hideWhenFocused: false, hideTitles: false, voiceExpanded: false },
};
const expanded = { ...status, preferences: { ...status.preferences, voiceExpanded: true } };
const meta = { project: "Sedes", updatedAt: "2026-11-02T12:00:00Z" };
const activity: DesktopActivity = {
  counts: { waiting: 1, failed: 1, unread: 1, running: 1 }, partial: false,
  rows: [
    { ...meta, group: "unread", id: "docs", title: "Review docs", reason: "Finished while you were away" },
    { ...meta, group: "failed", id: "test", title: "Run tests", reason: "Turn failed" },
    { ...meta, group: "waiting", id: "build", title: "Build client", reason: "Waiting for approval" },
    { ...meta, group: "running", id: "lint", title: "Check style", reason: "Running" },
  ],
};
const voice: DesktopVoice = {
  token: "ready", phase: "idle", targetId: "home", title: "Checklist", status: "Ready · Speak",
  actions: ["target", "record"], keepListening: false, muted: false, startedAt: null,
  targets: [
    { id: "home", title: "Checklist", isDefault: true },
    { id: "docs", title: "Review docs", isDefault: false },
  ],
};
const data: DesktopData = { scope: "session", activity, voice };
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));
const escape = () => fireEvent.keyDown(window, { key: "Escape" });

function widget(initial: DesktopStatus = status, payload: DesktopData | null = data) {
  let receive!: Parameters<DesktopWidgetBridge["subscribe"]>[0];
  const unsubscribe = vi.fn();
  const bridge = {
    subscribe(listener) { receive = listener; listener(initial, payload); return unsubscribe; },
    command: vi.fn(), configure: vi.fn(), resize: vi.fn(), openMain: vi.fn(), dismiss: vi.fn(),
  } satisfies DesktopWidgetBridge;
  const { unmount } = render(<DesktopWidget bridge={bridge} />);
  const push = (state: DesktopStatus, next: DesktopData | null) => act(() => receive(state, next));
  return { bridge, push, unmount, unsubscribe };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("desktop activity widget", () => {
  it("keeps the four groups usable and previews read-only until an explicit thread open", () => {
    const { bridge, push } = widget({ ...status, reveal: 1 });
    const panel = screen.getByRole("region", { name: "Needs attention" });
    expect(within(panel).getAllByRole("strong").map(node => node.textContent)).toEqual([
      "Build client", "Run tests", "Review docs",
    ]);
    for (const [counter, title] of [
      ["Running", "Check style"], ["Failed", "Run tests"], ["Waiting on you", "Build client"], ["Unread replies", "Review docs"],
    ] as const) {
      click(counter + " · 1");
      click(new RegExp(title));
      expect(screen.getByRole("heading", { name: title })).toBeVisible();
      expect(screen.getByRole("article").querySelector("time")).toHaveAttribute("datetime", meta.updatedAt);
      if (counter !== "Unread replies") click("Back to " + counter);
    }
    expect(screen.getByRole("article")).toHaveTextContent("Sedes");
    expect(screen.getByRole("article")).toHaveTextContent("Finished while you were away");
    expect(bridge.command).not.toHaveBeenCalled();
    expect(bridge.configure).not.toHaveBeenCalled();
    push({ ...status, reveal: 1 }, data);
    click("Open in Sedes");
    expect(bridge.command).toHaveBeenCalledExactlyOnceWith("session", { kind: "open", threadId: "docs" });
    expect(button("Unread replies · 1")).toHaveAttribute("aria-expanded", "false");
    push({ ...status, reveal: 2 }, data);
    expect(button("Needs attention")).toHaveAttribute("aria-expanded", "true");
  });

  it("reports partial, empty, capped and disconnected activity and clears old peeks on a new scope", () => {
    const { push, bridge } = widget(status, { ...data, voice: null });
    click("Unread replies · 1");
    click(/Review docs/);
    expect(button("Open in Sedes")).toBeEnabled();
    expect(screen.queryByRole("button", { name: /voice/i })).toBeNull();
    push(status, { ...data, scope: "next", voice: null });
    expect(screen.queryByRole("article")).toBeNull();
    push(status, {
      ...data, scope: "next", voice: null,
      activity: { counts: { ...activity.counts, unread: 120, running: 0 }, rows: activity.rows.slice(0, 3), partial: true },
    });
    click("Running · 0");
    expect(screen.getByText(/older forks/)).toBeVisible();
    expect(screen.getByText(/Nothing here/)).toBeVisible();
    expect(button("Unread replies · 120")).toHaveTextContent("99+");
    click("Unread replies · 120");
    click(/Showing 1 of 120/);
    expect(bridge.openMain).toHaveBeenCalledOnce();
    push(status, { ...data, voice: null, activity: null });
    expect(button(/Reconnecting/)).toBeEnabled();
    click("Needs attention");
    expect(screen.getByText(/Activity unavailable/)).toBeVisible();
    expect(screen.queryByText("Review docs")).toBeNull();
  });

  it("pins from the transient tray, closes panels before dismissing and releases subscriptions", () => {
    const transient = { ...status, preferences: { ...status.preferences, pinned: false } };
    const { bridge, push, unmount, unsubscribe } = widget(transient);
    click("Pin widget");
    expect(bridge.configure).toHaveBeenCalledWith({ pinned: true });
    click("Needs attention");
    escape();
    expect(button("Needs attention")).toHaveAttribute("aria-expanded", "false");
    expect(bridge.dismiss).not.toHaveBeenCalled();
    escape();
    push(status, data);
    escape();
    expect(bridge.dismiss).toHaveBeenCalledOnce();
    click("Unpin widget");
    expect(bridge.configure).toHaveBeenCalledWith({ pinned: false });
    unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("sizes the base and drawer separately, caps a long list and recomputes on a shorter peek", () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(366);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(49);
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.querySelector("article") ? 154 : 1200;
    });
    const { bridge } = widget({ ...status, above: true });
    expect(bridge.resize).toHaveBeenCalledWith({ width: 366, baseHeight: 49, drawerHeight: 0 });
    click("Needs attention");
    expect(screen.getByRole("main")).toHaveClass("above");
    expect(bridge.resize).toHaveBeenLastCalledWith({ width: 366, baseHeight: 49, drawerHeight: 370 });
    click(/Review docs/);
    expect(bridge.resize).toHaveBeenLastCalledWith({ width: 366, baseHeight: 49, drawerHeight: 164 });
    click("Close panel");
    expect(bridge.resize).toHaveBeenLastCalledWith({ width: 366, baseHeight: 49, drawerHeight: 0 });
  });
});

describe("desktop voice controls", () => {
  it("selects a reply destination explicitly and waits for a separate Record gesture", () => {
    const { bridge, push } = widget();
    click("Waiting on you · 1");
    click(/Build client/);
    expect(screen.queryByRole("button", { name: "Reply by voice" })).toBeNull();
    click("Unread replies · 1");
    click(/Review docs/);
    click("Reply by voice");
    expect(bridge.command).toHaveBeenCalledExactlyOnceWith("session", {
      kind: "voice", token: "ready", action: "target", targetId: "docs",
    });
    expect(bridge.configure).toHaveBeenCalledWith({ voiceExpanded: true });
    push(expanded, { ...data, voice: { ...voice, title: "Review docs", token: "selected", targetId: "docs" } });
    click("Record to Review docs");
    expect(bridge.command).toHaveBeenLastCalledWith("session", { kind: "voice", token: "selected", action: "record" });
  });

  it("uses published targets and closes the picker as soon as voice switches off", () => {
    const { bridge, push } = widget();
    click("Show voice controls");
    expect(bridge.command).not.toHaveBeenCalled();
    push(expanded, data);
    click(/Choose voice destination/);
    expect(button("Checklist · Default thread")).toHaveAttribute("aria-pressed", "true");
    click("Review docs");
    click("Use the default thread");
    expect(bridge.command.mock.calls.map(([, command]) => command.targetId)).toEqual(["docs", "home"]);
    click(/Choose voice destination/);
    push(expanded, { ...data, voice: null });
    expect(screen.queryByText("Review docs")).toBeNull();
    expect(screen.getByRole("main", { name: "Activity" })).toBeVisible();
  });

  it("filters a long destination list locally, retaining focus until an explicit choice", () => {
    const targets = Array.from({ length: 12 }, (_, i) => ({ id: String(i), title: "Thread " + i, isDefault: false }));
    const { bridge, push } = widget(expanded, { ...data, voice: { ...voice, targets } });
    click(/Choose voice destination/);
    const field = screen.getByRole("searchbox", { name: "Search destinations" });
    expect(field).toHaveFocus();
    fireEvent.change(field, { target: { value: "no match" } });
    expect(screen.getByText("No matching threads")).toBeVisible();
    fireEvent.change(field, { target: { value: " THREAD 11 " } });
    expect(field).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Thread 1" })).toBeNull();
    expect(bridge.command).not.toHaveBeenCalled();
    click("Thread 11");
    expect(bridge.command).toHaveBeenCalledExactlyOnceWith("session", {
      kind: "voice", token: "ready", action: "target", targetId: "11",
    });
    click(/Choose voice destination/);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "project" } });
    push({ ...expanded, preferences: { ...expanded.preferences, hideTitles: true } }, data);
    expect(screen.queryByDisplayValue("project")).toBeNull();
  });

  it("keeps the timer and locked destination during peeks, collapse and voice changes", () => {
    vi.useFakeTimers();
    const recording: DesktopVoice = {
      ...voice, token: "speech", phase: "recording", status: "Listening", actions: ["cancel", "keep", "send"],
      startedAt: Date.now() - 8000, targets: [],
    };
    const payload = { ...data, voice: recording };
    const { bridge, push } = widget(expanded, payload);
    click("Unread replies · 1");
    click(/Review docs/);
    expect(screen.getByText("Recording stays with Checklist.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Reply by voice" })).toBeNull();
    click("Collapse voice controls");
    push(status, payload);
    act(() => vi.advanceTimersByTime(2000));
    expect(screen.getByRole("timer")).toHaveTextContent("0:10");
    expect(bridge.command).not.toHaveBeenCalled();
    push(expanded, payload);
    click("Keep listening through pauses");
    push(expanded, { ...data, voice: { ...recording, keepListening: true, token: "held" } });
    expect(button("Release hold")).toHaveAttribute("aria-pressed", "true");
    click("Send speech");
    expect(bridge.command.mock.calls).toEqual([
      ["session", { kind: "voice", token: "speech", action: "keep" }],
      ["session", { kind: "voice", token: "held", action: "send" }],
    ]);
  });

  it("uses only the current playback, cancellation or call actions", () => {
    const { bridge, push } = widget(expanded);
    const phase = (patch: Partial<DesktopVoice>) => push(expanded, { ...data, voice: { ...voice, ...patch } });
    phase({ phase: "speaking", actions: ["stop", "skip", "interrupt"] });
    click("Stop playback");
    click("Skip");
    click("Record reply to Checklist");
    phase({ phase: "busy", actions: ["cancel"] });
    click("Cancel recording");
    phase({ phase: "call", actions: ["mute", "end"], muted: true });
    click("Unmute");
    click("End call");
    expect(bridge.command.mock.calls.map(([, command]) => command.action))
      .toEqual(["stop", "skip", "interrupt", "cancel", "mute", "end"]);
  });
});
