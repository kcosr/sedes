import { afterEach, describe, expect, it, vi } from "vitest";
import { installDesktop } from "../../electron/desktop-main.js";
import { allowedCommand, isDesktopData, validSize, widgetData } from "../../electron/desktop-policy.js";

const desktop = vi.hoisted(() => ({}));
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  class Window extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: { url: "capacitor-electron://localhost/threads/one" },
        session: { registerPreloadScript: vi.fn() },
        ipc: Object.assign(new EventEmitter(), { handle: vi.fn() }),
        getURL: () => this.webContents.mainFrame.url,
        send: vi.fn(), isDestroyed: () => false, setWindowOpenHandler: vi.fn(),
      });
    }
    isVisible() { return true; }
    isMinimized() { return false; }
    isFocused() { return this.focused ?? !this.options; }
    isDestroyed() { return false; }
    setMenu() {}
    async loadURL(url) { this.webContents.mainFrame.url = url; }
  }
  const powerMonitor = Object.assign(new EventEmitter(), { getSystemIdleState: () => "active" });
  const isolated = Object.assign(new EventEmitter(), {
    setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(),
    webRequest: { onBeforeRequest: vi.fn() },
  });
  Object.assign(desktop, { Window, powerMonitor, isolated });
  return {
    BrowserWindow: Window, app: { getAppPath: () => "/app" }, powerMonitor,
    session: { fromPartition: () => isolated },
  };
});
vi.mock("../../electron/desktop-shell.js", () => ({
  createDesktopShell(_main, options) {
    const preferences = { enabled: true, hideTitles: true };
    const shell = {
      visible: false,
      status: () => ({ preferences, widgetVisible: shell.visible }),
      widget: () => desktop.widget,
      update: vi.fn(data => {
        if (data && !desktop.widget) desktop.widget = options.createWidget(false);
        if (shell.visible === !!data) return;
        shell.visible = !!data;
        options.changed();
      }),
      configure: vi.fn(), resize: vi.fn(), openMain: vi.fn(), dismiss: vi.fn(),
    };
    desktop.shell = shell;
    return shell;
  },
}));

const data = {
  scope: "session",
  activity: {
    counts: { waiting: 0, failed: 0, unread: 1, running: 0 }, partial: false,
    unreadToken: "all", ackState: "idle",
    rows: [{
      id: "one", title: "Private title", project: "Private project", group: "unread",
      reason: "Unread reply", updatedAt: "2026-01-15", ack: { kind: "read", token: "latest" },
    }],
  },
  voice: {
    token: "current", phase: "idle", title: "Private title", status: "Ready",
    targetId: "one", targets: [{ id: "one", title: "Private title", isDefault: true }],
    actions: ["target", "record", "start-gpt", "start-thread"], keepListening: false, muted: false, startedAt: null,
  },
};
function emit(window, name, ...args) {
  const sender = window.webContents;
  sender.ipc.emit(name, { sender, senderFrame: sender.mainFrame }, ...args);
}
function mount() {
  const main = new desktop.Window();
  desktop.main = main;
  installDesktop(main);
  emit(main, "desktop:publish", data);
  return { main, widget: desktop.widget, shell: desktop.shell };
}
function callGate(main) {
  const sender = main.webContents;
  const [, canStart] = sender.ipc.handle.mock.calls.find(([name]) => name === "desktop:can-start-call");
  return (action = "start-thread", token = "current", scope = "session", event = { sender, senderFrame: sender.mainFrame }) =>
    canStart(event, scope, token, action);
}
afterEach(() => {
  desktop.main?.emit("closed");
  desktop.main = undefined;
  vi.restoreAllMocks();
  desktop.powerMonitor.removeAllListeners();
  desktop.widget = undefined;
  vi.clearAllMocks();
});

describe("desktop renderer boundary", () => {
  it("isolates the widget from the plugin session, permissions, navigation and arbitrary files", () => {
    const { main, widget } = mount();
    expect(main.webContents.session.registerPreloadScript).toHaveBeenCalledWith({
      type: "frame", filePath: expect.stringMatching(/desktop-host-preload\.js$/),
    });
    expect(widget.options.webPreferences).toMatchObject({
      contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true,
      session: desktop.isolated, preload: expect.stringMatching(/desktop-widget-preload\.js$/),
    });
    expect(widget.webContents.getURL()).toMatch(/^file:.*\/generated\/widget\/index.html$/);
    expect(desktop.isolated.setPermissionCheckHandler.mock.calls[0][0]()).toBe(false);
    const decide = vi.fn();
    desktop.isolated.setPermissionRequestHandler.mock.calls[0][0](widget.webContents, "media", decide);
    expect(decide).toHaveBeenCalledWith(false);
    const filter = desktop.isolated.webRequest.onBeforeRequest.mock.calls[0][0];
    for (const url of ["https://localhost/widget.css", "file:///app/generated/distribution.json", "capacitor-electron://localhost/"]) {
      filter({ url }, decide);
      expect(decide).toHaveBeenLastCalledWith({ cancel: true });
    }
    filter({ url: new URL("widget.js", widget.webContents.getURL()).href }, decide);
    expect(decide).toHaveBeenLastCalledWith({ cancel: false });
    const event = { preventDefault: vi.fn() };
    widget.webContents.emit("will-navigate", event);
    desktop.isolated.emit("will-download", event);
    expect(event.preventDefault).toHaveBeenCalledTimes(2);
    expect(widget.webContents.setWindowOpenHandler.mock.calls[0][0]()).toEqual({ action: "deny" });
  });

  it("restricts host reports and widget preferences to the exact top frames and accepted controls", () => {
    const { main, widget, shell } = mount();
    const sender = main.webContents;
    sender.ipc.emit("desktop:publish", { sender, senderFrame: { ...sender.mainFrame } }, null);
    sender.ipc.emit("desktop:publish", { sender: widget.webContents, senderFrame: sender.mainFrame }, null);
    sender.mainFrame.url = "capacitor-electron://localhost.example/";
    emit(main, "desktop:publish", null);
    expect(shell.update).toHaveBeenCalledExactlyOnceWith(data);
    emit(widget, "widget:configure", { enabled: true });
    emit(widget, "widget:configure", { hideTitles: false });
    emit(widget, "widget:configure", { voiceExpanded: true });
    expect(shell.configure).toHaveBeenCalledExactlyOnceWith({ voiceExpanded: true });
    expect(validSize({ width: 320, baseHeight: 50, drawerHeight: 0 })).toBe(true);
    expect(validSize({ width: 9999, baseHeight: 50, drawerHeight: 0 })).toBe(false);
    widget.webContents.mainFrame.url = "file:///other.html";
    emit(widget, "widget:open");
    expect(shell.openMain).not.toHaveBeenCalled();
  });

  it("filters private text, rejects unexpected payloads, and clears state on lock and reload", () => {
    const { main, widget, shell } = mount();
    const masked = widgetData(data, true, new Map());
    expect(JSON.stringify(masked)).not.toContain("Private");
    expect(masked.activity.rows[0].title).toBe(masked.voice.targets[0].title);
    expect(widget.webContents.send).toHaveBeenLastCalledWith("widget:state", shell.status(), masked);
    expect(isDesktopData({ ...data, voice: { ...data.voice, clientConnectionToken: "secret" } })).toBe(false);
    const open = { kind: "open", threadId: "one" };
    desktop.powerMonitor.emit("lock-screen");
    expect(shell.update).toHaveBeenLastCalledWith(null);
    expect(main.webContents.send).toHaveBeenLastCalledWith("desktop:status", shell.status(), false);
    emit(widget, "widget:command", data.scope, open);
    expect(main.webContents.send).not.toHaveBeenCalledWith("desktop:command", data.scope, open);
    desktop.powerMonitor.emit("unlock-screen");
    emit(widget, "widget:command", data.scope, open);
    expect(main.webContents.send).toHaveBeenLastCalledWith("desktop:command", data.scope, open);
    main.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    expect(shell.update).toHaveBeenLastCalledWith(null);
  });

  it("restores a locked startup without unlock events and checks idle state just before acknowledgement", () => {
    const idle = vi.spyOn(desktop.powerMonitor, "getSystemIdleState").mockReturnValue("locked");
    const { main, shell } = mount();
    const sender = main.webContents;
    const [channel, canAcknowledge] = sender.ipc.handle.mock.calls[0];
    expect(channel).toBe("desktop:can-acknowledge");
    expect(shell.update).toHaveBeenLastCalledWith(null);
    idle.mockReturnValue("active");
    emit(main, "desktop:subscribe");
    expect(shell.update).toHaveBeenLastCalledWith(data);
    expect(canAcknowledge({ sender, senderFrame: sender.mainFrame })).toBe(true);
    expect(canAcknowledge({ sender, senderFrame: { ...sender.mainFrame } })).toBe(false);
    idle.mockReturnValue("locked");
    expect(canAcknowledge({ sender, senderFrame: sender.mainFrame })).toBe(false);
    expect(shell.update).toHaveBeenLastCalledWith(null);
    expect(sender.send).toHaveBeenLastCalledWith("desktop:status", shell.status(), false);
  });

  it("withholds acknowledgement while a floating panel owns keyboard focus", () => {
    const { main, widget } = mount();
    const sender = main.webContents;
    const [, confirm] = sender.ipc.handle.mock.calls[0];
    widget.focused = true;
    widget.emit("focus");
    expect(confirm({ sender, senderFrame: sender.mainFrame })).toBe(false);
    widget.focused = false;
    widget.emit("blur");
    expect(confirm({ sender, senderFrame: sender.mainFrame })).toBe(true);
  });

  it("authorizes only current, available call actions from the host's exact top frame", () => {
    const { main, widget } = mount();
    const canStart = callGate(main);
    const sender = main.webContents;
    main.focused = false;
    widget.focused = true;
    expect(canStart()).toBe(true);
    expect(canStart("start-gpt")).toBe(true);
    expect(canStart("record")).toBe(false);
    expect(canStart("start-thread", "stale")).toBe(false);
    expect(canStart("start-gpt", "current", "stale")).toBe(false);
    for (const event of [
      { sender, senderFrame: { ...sender.mainFrame } },
      { sender: widget.webContents, senderFrame: sender.mainFrame },
    ]) expect(canStart("start-thread", "current", "session", event)).toBe(false);
    emit(main, "desktop:publish", { ...data, voice: { ...data.voice, actions: ["start-gpt"] } });
    expect(canStart()).toBe(false);
    expect(canStart("start-gpt")).toBe(true);
    emit(main, "desktop:publish", { ...data, activity: null });
    expect(canStart("start-gpt")).toBe(false);
    emit(main, "desktop:publish", data);
    sender.mainFrame.url = "capacitor-electron://localhost.example/";
    expect(canStart()).toBe(false);
  });

  it("rechecks the lock and publishes each visibility transition once before permitting calls", () => {
    const idle = vi.spyOn(desktop.powerMonitor, "getSystemIdleState").mockReturnValue("active");
    const { main, shell } = mount();
    const canStart = callGate(main);
    const status = main.webContents.send;
    expect(status).toHaveBeenCalledExactlyOnceWith("desktop:status", shell.status(), true);
    status.mockClear();
    idle.mockReturnValue("locked");
    expect(canStart()).toBe(false);
    expect(shell.update).toHaveBeenLastCalledWith(null);
    expect(status).toHaveBeenCalledExactlyOnceWith("desktop:status", expect.objectContaining({ widgetVisible: false }), false);
    status.mockClear();
    desktop.powerMonitor.emit("unlock-screen");
    expect(canStart()).toBe(true);
    expect(status).toHaveBeenCalledExactlyOnceWith("desktop:status", expect.objectContaining({ widgetVisible: true }), true);
    desktop.powerMonitor.emit("lock-screen");
    expect(canStart()).toBe(false);
  });

  it("allows initial widget measurement but blocks hidden actions and calls with no usable widget", () => {
    const { main, shell, widget } = mount();
    const canStart = callGate(main);
    const size = { width: 320, baseHeight: 50, drawerHeight: 0 };
    const command = { kind: "voice", token: "current", action: "start-thread" };
    shell.visible = false;
    widget.webContents.send.mockClear();
    emit(widget, "widget:subscribe");
    expect(widget.webContents.send).toHaveBeenCalledExactlyOnceWith("widget:state", shell.status(), expect.any(Object));
    emit(widget, "widget:resize", size);
    expect(shell.resize).toHaveBeenCalledExactlyOnceWith(size);
    emit(widget, "widget:configure", { pinned: false });
    emit(widget, "widget:open");
    emit(widget, "widget:dismiss");
    expect(shell.configure).not.toHaveBeenCalled();
    expect(shell.openMain).not.toHaveBeenCalled();
    expect(shell.dismiss).not.toHaveBeenCalled();
    emit(widget, "widget:command", data.scope, command);
    expect(main.webContents.send).not.toHaveBeenCalledWith("desktop:command", data.scope, command);
    expect(canStart()).toBe(false);
    shell.visible = true;
    emit(widget, "widget:command", data.scope, command);
    expect(main.webContents.send).toHaveBeenLastCalledWith("desktop:command", data.scope, command);
    expect(canStart()).toBe(true);
    shell.status().preferences.enabled = false;
    expect(canStart()).toBe(false);
    shell.status().preferences.enabled = true;
    vi.spyOn(widget, "isDestroyed").mockReturnValueOnce(true);
    expect(canStart()).toBe(false);
    vi.spyOn(widget.webContents, "isDestroyed").mockReturnValueOnce(true);
    expect(canStart()).toBe(false);
    widget.webContents.mainFrame.url = "file:///other.html";
    expect(canStart()).toBe(false);
    desktop.widget = undefined;
    expect(canStart()).toBe(false);
  });

  it("binds acknowledgement to the displayed row or complete unread group", () => {
    const row = { kind: "ack", threadId: "one", token: "latest" };
    const group = { kind: "read-all", token: "all" };
    expect(allowedCommand(data, data.scope, row)).toBe(true);
    expect(allowedCommand(data, data.scope, group)).toBe(true);
    expect(allowedCommand(data, data.scope, { ...row, threadId: "other" })).toBe(false);
    expect(allowedCommand({ ...data, activity: { ...data.activity, partial: true } }, data.scope, group)).toBe(false);
    for (const command of [row, group]) {
      expect(allowedCommand(data, data.scope, { ...command, token: "stale" })).toBe(false);
      expect(allowedCommand(data, "other", command)).toBe(false);
      expect(allowedCommand({ ...data, activity: { ...data.activity, ackState: "busy" } }, data.scope, command)).toBe(false);
    }
  });

  it("keeps hidden names stable as threads move and clears them on a connection change", () => {
    const { main, widget } = mount();
    const first = data.activity.rows[0];
    const rows = [{ ...first, id: "two" }, first];
    const updated = { ...data, activity: { ...data.activity, rows } };
    emit(main, "desktop:publish", updated);
    const labels = () => widget.webContents.send.mock.lastCall[2].activity.rows.map(row => row.title);
    expect(labels()).toEqual(["Thread 2", "Thread 1"]);
    emit(main, "desktop:publish", { ...updated, scope: "different" });
    expect(labels()).toEqual(["Thread 1", "Thread 2"]);
  });

  it("keeps the macOS widget a floating panel", () => {
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    try {
      Object.defineProperty(process, "platform", { value: "darwin" });
      expect(mount().widget.options.type).toBe("panel");
    } finally {
      Object.defineProperty(process, "platform", original);
    }
  });

  it("binds commands to the advertised scope, target, voice interaction and action", () => {
    const command = { kind: "voice", action: "target", targetId: "one", token: "current" };
    expect(allowedCommand(data, "session", command)).toBe(true);
    expect(allowedCommand(data, "session", { ...command, token: "stale" })).toBe(false);
    expect(allowedCommand(data, "session", { ...command, targetId: "different" })).toBe(false);
    expect(allowedCommand(data, "session", { ...command, action: "approve" })).toBe(false);
    expect(allowedCommand(data, "session", { ...command, extra: true })).toBe(false);
    expect(allowedCommand(data, "other", command)).toBe(false);
    expect(allowedCommand({ ...data, voice: null }, "session", command)).toBe(false);
    expect(allowedCommand({ ...data, activity: null }, "session", command)).toBe(false);
  });
});
