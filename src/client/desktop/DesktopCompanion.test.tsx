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

function pauseRequests() {
  let resolve!: () => void;
  const promise = new Promise<void>(release => { resolve = release; });
  return { promise, resolve };
}

function connect() {
  const status: DesktopStatus = {
    preferences: { enabled: true, pinned: true, voiceExpanded: false, hideTitles: false, hideWhenFocused: false },
    above: false, wayland: false, closeToTray: true, tray: true, reveal: 0, widgetVisible: false,
  };
  let notify!: Parameters<DesktopHostBridge["subscribe"]>[0];
  let command!: (scope: string, command: DesktopCommand) => void;
  const publish = vi.fn<(data: DesktopData | null) => void>();
  const configure = vi.fn();
  const openMain = vi.fn();
  window.sedesDesktop = {
    subscribe(listener) { notify = listener; return vi.fn(); },
    onCommand(listener) { command = listener; return vi.fn(); },
    publish, configure, openMain, canAcknowledge: async () => true, canStartCall: async () => false,
  };
  const summary = normalizedApplicationThreadSummary();
  const thread = { ...summary, attention: { ...summary.attention, unseenCompletion: { operationId: "op-1" } } };
  const state = {
    status: "ready", authoritative: true, connection: "connected",
    snapshot: { threads: [thread], workspaces: [], projects: [], forkOrigins: [], lineageFamilies: [] },
  } as unknown as ApplicationClientState;
  const dismiss = vi.fn<ApplicationClientStore["api"]["dismissThreadAttention"]>().mockResolvedValue(undefined);
  const store = { getSnapshot: () => state, api: { dismissThreadAttention: dismiss } } as unknown as ApplicationClientStore;
  const renderApp = () => <><DesktopSettings /><DesktopCompanion store={store} state={{ ...state }} /></>;
  const mounted = render(renderApp());
  act(() => notify(status, false));
  return {
    publish, openMain, configure, state, thread, dismiss,
    latest: () => publish.mock.calls.at(-1)![0]!,
    send: (scope: string, action: DesktopCommand) => command(scope, action),
    update: () => mounted.rerender(renderApp()),
    change: (fields: Partial<DesktopStatus>, focused = false) => act(() => notify({ ...status, ...fields }, focused)),
    open: (scope: string, threadId: string) => act(() => command(scope, { kind: "open", threadId })),
  };
}

describe("authenticated desktop companion", () => {
  it("only dismisses the displayed reminder, keeping its concurrent unread reply independent", async () => {
    const app = connect();
    const wokeAt = "2026-04-17T16:19:00.000Z";
    const old = app.latest();
    const marker = { kind: "ack", threadId: app.thread.id, token: old.activity!.rows[0]!.ack!.token } as const;
    const reminder = { ...app.thread, attention: { ...app.thread.attention, wake: { wokeAt } } };
    Object.assign(app.state.snapshot!, { threads: [reminder] });
    app.update();
    const current = app.latest();
    expect(JSON.stringify(current)).not.toContain(wokeAt);
    expect(JSON.stringify(current)).not.toContain("op-1");
    const ack = current.activity!.rows[0]!.ack!;
    expect(ack.kind).toBe("wake");
    app.send(old.scope, marker);
    app.send(current.scope, { ...marker, threadId: "wrong", token: ack.token });
    app.send("old", { ...marker, token: ack.token });
    expect(app.dismiss).not.toHaveBeenCalled();
    await act(async () => {
      app.send(current.scope, { ...marker, token: ack.token });
      app.send(current.scope, { ...marker, token: ack.token });
    });
    expect(app.dismiss).toHaveBeenCalledExactlyOnceWith(app.thread.id, { kind: "wake", wokeAt }, expect.any(String));
    // Wait for the server publication, never remove a row locally.
    expect(app.latest().activity!.counts.waiting).toBe(1);
    Object.assign(app.state.snapshot!, { threads: [app.thread] });
    app.update();
    const reply = app.latest();
    expect(reply.activity!.counts.unread).toBe(1);
    await act(async () => app.send(reply.scope, { ...marker, token: reply.activity!.rows[0]!.ack!.token }));
    expect(app.dismiss).toHaveBeenLastCalledWith(app.thread.id, { kind: "unseen_completion", operationId: "op-1" }, expect.any(String));
    expect(app.openMain).not.toHaveBeenCalled();
  });

  it("bounds bulk requests to the original unread set, including unlisted rows, with failure feedback", async () => {
    const app = connect();
    const original = app.latest();
    const rows = Array.from({ length: 55 }, (_, i) => ({
      ...app.thread, id: "thread-" + i, attention: { ...app.thread.attention, unseenCompletion: { operationId: "reply-" + i } },
    }));
    const waiting = { ...app.thread, id: "waiting", pendingQuestionCount: 1 };
    Object.assign(app.state.snapshot!, { threads: [...rows, waiting] });
    app.update();
    const list = app.latest().activity!;
    expect(list.rows.filter(row => row.group === "unread")).toHaveLength(50);
    expect(list.rows.find(row => row.group === "waiting")?.ack).toBeNull();
    const sendAll = (token: string) => app.send(original.scope, { kind: "read-all", token });
    sendAll(original.activity!.unreadToken!);
    sendAll(list.rows[1]!.ack!.token);
    expect(app.dismiss).not.toHaveBeenCalled();
    const wait = pauseRequests();
    app.dismiss.mockImplementation(async id => {
      await wait.promise;
      if (id === "thread-4") throw new Error("failed");
    });
    act(() => sendAll(list.unreadToken!));
    expect(app.dismiss).toHaveBeenCalledTimes(4);
    expect(app.latest().activity!.ackState).toBe("busy");
    Object.assign(app.state.snapshot!, { threads: [waiting, { ...app.thread, id: "new-reply" }] });
    app.update();
    await act(async () => wait.resolve());
    expect(app.dismiss).toHaveBeenCalledTimes(rows.length);
    for (const row of rows) expect(app.dismiss).toHaveBeenCalledWith(row.id,
      { kind: "unseen_completion", operationId: row.attention.unseenCompletion.operationId }, expect.any(String));
    expect(app.latest().activity!.ackState).toBe("error");
  });

  it("stops a bulk action on a connection switch and rejects old rows even if their IDs match", async () => {
    const app = connect();
    const rows = Array.from({ length: 10 }, (_, i) => ({ ...app.thread, id: "thread-" + i }));
    Object.assign(app.state.snapshot!, { threads: rows });
    app.update();
    const list = app.latest();
    const wait = pauseRequests();
    app.dismiss.mockImplementation(async () => { await wait.promise; });
    act(() => app.send(list.scope, { kind: "read-all", token: list.activity!.unreadToken! }));
    Object.assign(app.state, { connection: "reconnecting" });
    app.update();
    Object.assign(app.state, { connection: "connected" });
    app.update();
    await act(async () => wait.resolve());
    expect(app.dismiss).toHaveBeenCalledTimes(4);
    expect(app.latest().activity!.ackState).toBe("idle");
  });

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
