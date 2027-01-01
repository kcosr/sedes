// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopCommand, DesktopData, DesktopHostBridge, DesktopStatus } from "../../../electron/desktop-contract.js";
import { normalizedApplicationThreadSummary } from "../../../tests/support/normalized-thread-snapshot.js";
import type { ApplicationClientState, ApplicationClientStore } from "../stores/ApplicationClientStore.js";
import { DesktopCompanion } from "./DesktopCompanion.js";
import { DesktopSettings } from "./DesktopSettings.js";
import { desktopFocused } from "./desktop-status.js";

const route = vi.hoisted(() => vi.fn());
vi.mock("../workspace-panels/thread-panel-navigation.js", () => ({ openThreadRoute: route }));
vi.mock("../app/router.js", () => ({ useRoute: () => ({ name: "home" }) }));

afterEach(() => {
  cleanup();
  delete window.sedesDesktop;
  vi.clearAllMocks();
});

function connect() {
  const status: DesktopStatus = {
    preferences: { enabled: true, pinned: true, voiceExpanded: false, hideTitles: false, hideWhenFocused: false },
    above: false, wayland: false, closeToTray: true, tray: true, reveal: 0,
  };
  let notify!: Parameters<DesktopHostBridge["subscribe"]>[0];
  let command!: (scope: string, command: DesktopCommand) => void;
  const publish = vi.fn<(data: DesktopData | null) => void>();
  const configure = vi.fn();
  const openMain = vi.fn();
  window.sedesDesktop = {
    subscribe(listener) { notify = listener; return vi.fn(); },
    onCommand(listener) { command = listener; return vi.fn(); },
    publish, configure, openMain, canAcknowledge: async () => true,
  };
  const summary = normalizedApplicationThreadSummary();
  const thread = { ...summary, attention: { ...summary.attention, unseenCompletion: true } };
  const state = {
    status: "ready", authoritative: true, connection: "connected",
    snapshot: { threads: [thread], workspaces: [], projects: [], forkOrigins: [], lineageFamilies: [] },
  } as unknown as ApplicationClientState;
  const store = { getSnapshot: () => state } as ApplicationClientStore;
  const renderApp = () => <><DesktopSettings /><DesktopCompanion store={store} state={{ ...state }} /></>;
  const mounted = render(renderApp());
  act(() => notify(status, false));
  return {
    publish, openMain, configure, state, thread,
    update: () => mounted.rerender(renderApp()),
    change: (fields: Partial<DesktopStatus>, focused = false) => act(() => notify({ ...status, ...fields }, focused)),
    open: (scope: string, threadId: string) => act(() => command(scope, { kind: "open", threadId })),
  };
}

describe("authenticated desktop companion", () => {
  it("only restores focus after asking for the exact current thread, without acknowledging on projection", () => {
    const app = connect();
    const first = app.publish.mock.calls[0]![0]!;
    expect(first.voice).toBeNull();
    expect(first.activity?.counts.unread).toBe(1);
    expect(desktopFocused()).toBe(false);
    app.open(first.scope, "different");
    app.open("stale", app.thread.id);
    expect(route).not.toHaveBeenCalled();
    app.open(first.scope, app.thread.id);
    expect(route).toHaveBeenCalledExactlyOnceWith(app.thread.id);
    expect(route).toHaveBeenCalledBefore(app.openMain);
    app.change({}, true);
    expect(desktopFocused()).toBe(true);
    expect(app.publish).toHaveBeenCalledTimes(1);
    cleanup();
    expect(app.publish).toHaveBeenLastCalledWith(null);
  });

  it("invalidates old commands across disconnects even when thread IDs are reused", () => {
    const app = connect();
    const first = app.publish.mock.calls[0]![0]!;
    Object.assign(app.state, { connection: "reconnecting" });
    app.open(first.scope, app.thread.id);
    app.update();
    expect(app.publish).toHaveBeenLastCalledWith(expect.objectContaining({ activity: null, voice: null }));
    Object.assign(app.state, { connection: "connected" });
    app.update();
    app.open(first.scope, app.thread.id);
    expect(app.openMain).not.toHaveBeenCalled();
    expect(app.publish.mock.calls.at(-1)![0]?.scope).not.toEqual(first.scope);
  });

  it("configures device preferences and accounts for desktops without position control", () => {
    const app = connect();
    fireEvent.click(screen.getByRole("switch", { name: "Hide thread titles" }));
    expect(app.configure).toHaveBeenLastCalledWith({ hideTitles: true });
    app.change({ wayland: true, closeToTray: false });
    expect(screen.getByRole("switch", { name: "Show activity window" })).toBeChecked();
    fireEvent.click(screen.getByRole("switch", { name: "Show desktop activity" }));
    expect(app.configure).toHaveBeenLastCalledWith({ enabled: false });
  });
});
