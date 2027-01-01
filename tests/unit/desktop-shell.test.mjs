import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({ app: {}, dialog: {}, screen: {}, nativeImage: {}, Menu: {}, Tray: null }));
vi.mock("electron", () => electron);
const { createDesktopShell } = await import("../../electron/desktop-shell.ts");
const { readLayout, widgetPlacement } = await import("../../electron/desktop-layout.ts");
const { ElectronConnectionRuntime } =
  await import("../../packages/electron-connection-runtime/electron/dist/plugin.mjs");

const snapshot = {
  scope: "private-session",
  activity: {
    partial: false, counts: { waiting: 1, failed: 1, unread: 3, running: 4 },
    unreadToken: null, ackState: "idle",
    rows: [{ id: "private-thread", title: "A private thread title", ack: null }],
  },
  voice: null,
};
const capture = { ...snapshot, voice: { phase: "recording", title: "A private title" } };
const area = { x: 0, y: 26, width: 1400, height: 900 };
const event = () => ({ defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } });
const tick = () => new Promise(resolve => setImmediate(resolve));

class Window extends EventEmitter {
  webContents = Object.assign(new EventEmitter(), {
    executeJavaScript: vi.fn(async () => true), isDestroyed: () => this.destroyed,
  });
  visible = false;
  focused = false;
  destroyed = false;
  minimized = false;
  bounds = { x: 50, y: 60, width: 400, height: 400 };
  isVisible = () => this.visible;
  isFocused = () => this.focused;
  isDestroyed = () => this.destroyed;
  isMinimized = () => this.minimized;
  setContentSize = vi.fn();
  setAlwaysOnTop = vi.fn();
  setVisibleOnAllWorkspaces = vi.fn();
  setBounds = vi.fn(bounds => { this.bounds = bounds; this.emit("move"); });
  getBounds = () => this.bounds;
  showInactive = vi.fn(() => { this.visible = true; });
  show = vi.fn(() => { this.visible = true; this.emit("show"); });
  hide = vi.fn(() => { this.visible = false; this.focused = false; this.emit("hide"); });
  focus = vi.fn(() => { this.focused = true; this.emit("focus"); });
  blur() { this.focused = false; this.emit("blur"); }
  restore() { this.minimized = false; this.emit("restore"); }
  close() {
    const e = event();
    this.emit("close", e);
    if (!e.defaultPrevented) this.destroy();
    return e;
  }
  destroy() { this.destroyed = true; this.visible = false; this.emit("closed"); }
}

let tray, directory;
class Tray extends EventEmitter {
  constructor(image) { super(); tray = this; this.image = image; }
  destroyed = false;
  destroy() { this.destroyed = true; }
  isDestroyed() { return this.destroyed; }
  getBounds = () => ({ x: 1340, y: 0, width: 40, height: 26 });
  setTitle = vi.fn();
  setToolTip = vi.fn();
  setContextMenu = vi.fn(menu => { this.menu = menu; });
  popUpContextMenu = vi.fn(menu => { this.menu = menu; });
  setImage = vi.fn(image => { this.image = image; });
  choose(label) { this.menu.find(item => item.label === label).click(); }
}

const desktopFile = () => join(directory, "desktop-widget.json");

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "sedes-widget-"));
  tray = undefined;
  electron.app = Object.assign(new EventEmitter(), {
    getPath: () => directory,
    getAppPath: () => directory,
    commandLine: { getSwitchValue: () => "" },
    quit: vi.fn(() => {
      const request = event();
      electron.app.emit("before-quit", request);
      if (!request.defaultPrevented) electron.app.emit("approved");
    }),
  });
  electron.screen = Object.assign(new EventEmitter(), {
    getDisplayNearestPoint: vi.fn(() => ({ workArea: area })),
    getDisplayMatching: vi.fn(() => ({ workArea: area })),
  });
  electron.dialog.showMessageBoxSync = vi.fn(() => 0);
  electron.Menu.buildFromTemplate = items => items;
  electron.Tray = Tray;
  electron.nativeImage.createFromPath = () => ({
    isEmpty: () => false,
    resize: ({ width }) => ({
      crop: ({ width: cropped }) => ({ toBitmap: () => Buffer.alloc(cropped * cropped * 4, 245) }),
      toBitmap: () => Buffer.alloc(width * width * 4),
    }),
  });
  electron.nativeImage.createEmpty = () => ({
    addRepresentation: vi.fn(), setTemplateImage: vi.fn(),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  rmSync(directory, { recursive: true, force: true });
});

function finishStartup(shell) {
  const widget = shell.widget();
  if (!widget) return;
  widget.emit("ready-to-show");
  shell.resize({ width: 320, baseHeight: 64, drawerHeight: 0 });
  return widget;
}

function fixture(platform = "darwin", { managed = false, wayland = false } = {}) {
  vi.stubGlobal("process", Object.create(process, {
    platform: { value: platform }, env: { value: { XDG_SESSION_TYPE: wayland ? "wayland" : "x11" } },
  }));
  const { app } = electron;
  const main = new Window();
  main.visible = main.focused = true;
  const manager = {
    getStatus: () => ({ local: { status: "connected" }, ssh: { status: "disconnected" } }),
    disconnectAll: vi.fn(async () => {}),
  };
  if (managed) new ElectronConnectionRuntime({ notifyListeners: vi.fn() }, { app, manager });
  app.emit("browser-window-created", {}, main);
  const options = { createWidget: vi.fn(() => new Window()), changed: vi.fn() };
  const shell = createDesktopShell(main, options);
  const enable = (patch = {}) => {
    shell.configure({ enabled: true, ...patch });
    shell.update(snapshot);
    return finishStartup(shell);
  };
  return { app, main, manager, options, shell, enable };
}

describe("Desktop widget lifecycle", () => {
  it("starts disabled and stores only device preferences and the dragged rail position", () => {
    vi.useFakeTimers();
    const { shell, main, options, enable } = fixture();
    expect(shell.status()).toMatchObject({ preferences: { enabled: false, pinned: true, hideWhenFocused: false }, tray: false });
    expect(options.createWidget).not.toHaveBeenCalled();
    const widget = enable({ hideTitles: true });
    expect(widget.showInactive).toHaveBeenCalledOnce();
    expect(widget.focus).not.toHaveBeenCalled();
    expect(widget.setAlwaysOnTop).toHaveBeenCalledWith(true, "floating");
    expect(widget.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, {
      visibleOnFullScreen: true, skipTransformProcessType: true,
    });
    shell.update(capture);
    widget.setBounds({ x: 20, y: 760, width: 320, height: 64 });
    vi.advanceTimersByTime(250);
    expect(JSON.parse(readFileSync(desktopFile(), "utf8"))).toEqual({
      preferences: { enabled: true, pinned: true, hideWhenFocused: false, hideTitles: true, voiceExpanded: false },
      anchor: { x: 180, y: 760 },
    });
    shell.resize({ width: 366, baseHeight: 120, drawerHeight: 240 });
    expect(widget.bounds).toEqual({ x: 0, y: 520, width: 366, height: 360 });
    expect(shell.status().above).toBe(true);
    shell.resize({ width: 320, baseHeight: 64, drawerHeight: 0 });
    expect(widget.bounds).toEqual({ x: 20, y: 760, width: 320, height: 64 });
    main.destroy();
    expect(widget.destroyed && tray.destroyed).toBe(true);
    expect(readLayout(desktopFile()).anchor).toEqual({ x: 180, y: 760 });
  });

  it("ignores invalid desktop files rather than enabling a hidden app", () => {
    writeFileSync(desktopFile(), '{"preferences":{"enabled":true,"pinned":"no"}}');
    const { shell } = fixture();
    expect(shell.status()).toMatchObject({ preferences: { enabled: false }, tray: false, closeToTray: false });
  });

  it.each(["ready", "measured"])("reports visibility only after a usable window is shown (%s first)", first => {
    const { shell, options } = fixture();
    shell.configure({ enabled: true });
    shell.update(snapshot);
    const widget = shell.widget();
    const ready = () => widget.emit("ready-to-show");
    const measure = () => shell.resize({ width: 320, baseHeight: 64, drawerHeight: 0 });
    const visible = [];
    options.changed.mockImplementation(() => visible.push(shell.status().widgetVisible));
    (first === "ready" ? ready : measure)();
    expect(shell.status().widgetVisible).toBe(false);
    expect(visible).toEqual([]);
    (first === "ready" ? measure : ready)();
    expect(shell.status().widgetVisible).toBe(true);
    widget.emit("show");
    shell.update(capture);
    shell.update(snapshot);
    expect(visible).toEqual([true]);

    widget.minimized = true;
    widget.emit("minimize");
    shell.update(capture);
    expect(shell.status().widgetVisible).toBe(false);
    widget.restore();
    widget.hide();
    widget.show();
    shell.update(null);
    shell.update(null);
    expect(visible).toEqual([true, false, true, false, true, false]);
    expect(shell.status().widgetVisible).toBe(false);
    shell.update(snapshot);
    expect(shell.status().widgetVisible).toBe(false);
    const next = finishStartup(shell);
    next.webContents.emit("render-process-gone");
    expect(visible.slice(-2)).toEqual([true, false]);
    expect(shell.status().widgetVisible).toBe(false);
  });

  it("publishes dismissal and automatic hiding without echoing subsequent host reports", () => {
    const { main, options, shell, enable } = fixture();
    enable();
    const visible = [];
    options.changed.mockImplementation(() => {
      visible.push(shell.status().widgetVisible);
      shell.update(snapshot);
    });
    shell.configure({ hideWhenFocused: true });
    main.blur();
    shell.dismiss();
    tray.emit("click");
    finishStartup(shell);
    shell.dismiss();
    expect(visible).toEqual([false, true, false, false, true, false]);
    expect(shell.status().widgetVisible).toBe(false);
  });

  it("restores the regular macOS window when an app switcher activates only the application", async () => {
    const { app, main, enable } = fixture();
    const widget = enable();
    app.emit("did-become-active");
    await tick();
    expect(main.focus).not.toHaveBeenCalled();
    main.close();
    app.emit("did-become-active");
    await tick();
    expect(main.visible && main.focused).toBe(true);
    main.minimized = true;
    app.emit("did-become-active");
    await tick();
    expect(main.minimized).toBe(false);
    main.blur();
    app.emit("did-become-active");
    await tick();
    expect(main.focus).toHaveBeenCalledTimes(3);
    expect(widget.focus).not.toHaveBeenCalled();
  });

  it("restores Sedes after using the panel in another app without a resign event", async () => {
    const { app, main, enable } = fixture();
    const widget = enable();
    main.close();
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    widget.webContents.emit("before-mouse-event", {}, { type: "mouseDown" });
    widget.focus();
    now.mockReturnValue(2000);
    app.emit("did-become-active");
    await tick();
    expect(main.visible && main.focused).toBe(true);
  });

  it("leaves macOS panel clicks, keyboard search and tray focus alone across app activation", async () => {
    const { app, main, enable } = fixture();
    const widget = enable();
    main.close();
    app.emit("did-become-active");
    widget.webContents.emit("before-mouse-event", {}, { type: "mouseDown" });
    await tick();
    expect(main.visible).toBe(false);
    app.emit("did-resign-active");
    widget.focus();
    widget.webContents.emit("before-input-event", {}, { type: "keyDown" });
    app.emit("did-become-active");
    await tick();
    expect(main.visible).toBe(false);
    app.emit("did-resign-active");
    app.emit("did-become-active");
    tray.emit("click");
    await tick();
    expect(main.focus).not.toHaveBeenCalled();
    expect(widget.focused).toBe(true);

    // Merely reselecting a previously focused panel during an external
    // app switch must not prevent restoration of the main window.
    app.emit("did-resign-active");
    widget.webContents.emit("before-mouse-event", {}, { type: "mouseMove" });
    app.emit("did-become-active");
    await tick();
    expect(main.visible && main.focused).toBe(true);
  });

  it("abandons pending macOS activation when leaving the app or closing the main window", async () => {
    const { app, main } = fixture();
    main.blur();
    app.emit("did-become-active");
    app.emit("did-resign-active");
    await tick();
    expect(main.focus).not.toHaveBeenCalled();
    app.emit("did-become-active");
    main.destroy();
    await tick();
    expect(main.focus).not.toHaveBeenCalled();
    expect(app.listenerCount("did-become-active")).toBe(0);
    expect(app.listenerCount("did-resign-active")).toBe(0);
  });

  it("respects hide while focused, distinguishes explicit tray activation and clears on lock or sign out", () => {
    const { main, options, shell, enable } = fixture();
    expect(enable({ hideWhenFocused: true })).toBeUndefined();
    main.blur();
    const widget = finishStartup(shell);
    expect(widget.visible).toBe(true);
    expect(options.changed).toHaveBeenCalled();
    main.focus();
    expect(widget.visible).toBe(false);
    tray.emit("click");
    expect(widget.focus).toHaveBeenCalledOnce();
    expect(shell.status().reveal).toBe(1);
    shell.update(null);
    expect(widget.destroyed).toBe(true);
    expect(tray.setTitle).toHaveBeenLastCalledWith("–", expect.any(Object));
    tray.emit("click");
    expect(main.visible).toBe(true);
    shell.configure({ enabled: false });
    expect(tray.destroyed).toBe(true);
    expect(shell.status().closeToTray).toBe(false);
  });

  it("keeps an explicit tray reveal visible through delayed focus and a non-activating macOS panel", () => {
    vi.useFakeTimers();
    const { main, shell, enable } = fixture();
    const widget = enable();
    shell.configure({ hideWhenFocused: true });
    widget.focus.mockImplementationOnce(() => {});
    tray.emit("click");
    shell.update(capture);
    main.emit("show");
    expect(widget.visible).toBe(true);
    expect(widget.focus).toHaveBeenCalledOnce();

    widget.focus();
    expect(main.isFocused()).toBe(true);
    vi.advanceTimersByTime(1_000);
    shell.update(snapshot);
    expect(widget.visible).toBe(true);
    widget.blur();
    expect(widget.visible).toBe(false);
  });

  it("resumes ordinary hiding after the main window blurs or the OS denies focus", () => {
    vi.useFakeTimers();
    const { main, shell, enable } = fixture("win32");
    const widget = enable();
    shell.configure({ hideWhenFocused: true });
    widget.focus.mockImplementation(() => {});
    tray.emit("click");
    main.blur();
    expect(widget.visible).toBe(true);
    main.focus();
    expect(widget.visible).toBe(false);

    tray.emit("click");
    shell.update(snapshot);
    expect(widget.visible).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(widget.visible).toBe(false);
  });

  it.each([true, false])("retains a live widget across reconnect epochs (pinned %s) and clears it on disconnect", pinned => {
    const { shell, enable, options } = fixture();
    enable({ pinned });
    if (!pinned) {
      tray.emit("click");
      finishStartup(shell);
    }
    const widget = shell.widget();
    shell.update(capture);
    widget.blur();
    shell.update({ ...capture, scope: "offline", activity: null });
    expect(shell.widget()).toBe(widget);
    expect(widget.visible).toBe(true);
    expect(tray.setToolTip).toHaveBeenLastCalledWith("Sedes · Recording · Activity unavailable");
    shell.update({ ...capture, scope: "reconnected" });
    expect(shell.widget()).toBe(widget);
    expect(options.createWidget).toHaveBeenCalledOnce();
    shell.update(null);
    expect(widget.destroyed).toBe(true);
    expect(shell.widget()).toBeUndefined();
  });

  it("keeps attention separate from running, marks partial results and routes transient tray activation", () => {
    const { shell, enable } = fixture();
    enable({ pinned: false });
    expect(tray.image.setTemplateImage).toHaveBeenCalledWith(true);
    expect(tray.setTitle).toHaveBeenLastCalledWith("5", expect.any(Object));
    shell.update({ ...snapshot, activity: { ...snapshot.activity, partial: true } });
    expect(tray.setTitle).toHaveBeenLastCalledWith("5+", expect.any(Object));
    expect(tray.setToolTip).toHaveBeenLastCalledWith("Sedes · 5 need attention · 3 unread · 4 running (partial)");
    tray.emit("click");
    const widget = finishStartup(shell);
    expect(widget.focus).toHaveBeenCalledOnce();
    expect(widget.bounds.y).toBe(area.y);
    widget.blur();
    expect(widget.destroyed).toBe(true);
    expect(shell.status().reveal).toBe(0);
    tray.emit("right-click");
    tray.choose("Needs attention");
    finishStartup(shell);
    tray.choose("Pin widget");
    shell.widget().blur();
    expect(shell.widget().visible).toBe(true);
    shell.widget().close();
    expect(shell.status().preferences.pinned).toBe(false);
    expect(tray.destroyed).toBe(false);
  });

  it("retains transient controls during recording and clears them after completion", () => {
    const { shell, enable } = fixture("win32");
    enable({ pinned: false });
    tray.emit("click");
    const widget = finishStartup(shell);
    shell.update(capture);
    widget.blur();
    expect(widget.visible).toBe(true);
    expect(tray.setToolTip).toHaveBeenLastCalledWith(expect.stringContaining("Recording"));
    shell.update(snapshot);
    expect(widget.destroyed).toBe(true);
    expect(tray.setImage).toHaveBeenCalled();
  });

  it.each(["win32", "darwin"])("hides on ordinary close only while %s has a usable tray", platform => {
    const { main, shell, enable, app, manager } = fixture(platform, { managed: true });
    enable();
    expect(main.close().defaultPrevented).toBe(true);
    expect(main.visible).toBe(false);
    expect(manager.disconnectAll).not.toHaveBeenCalled();
    app.emit("activate");
    expect(main.visible).toBe(true);
    main.close();
    main.minimized = true;
    app.emit("second-instance");
    expect(main.visible && !main.minimized).toBe(true);
    tray.destroy();
    expect(shell.status().closeToTray).toBe(false);
  });

  it("keeps Linux close as Quit, even if a native tray was created", async () => {
    const { main, shell, enable, app } = fixture("linux");
    enable();
    expect(shell.status()).toMatchObject({ closeToTray: false, tray: true });
    const exiting = vi.fn();
    app.on("approved", exiting);
    main.close();
    await tick();
    expect(main.hide).not.toHaveBeenCalled();
    expect(exiting).toHaveBeenCalledOnce();
  });

  it("uses a regular Wayland window without attempting global positioning", () => {
    const { shell, options, enable } = fixture("linux", { wayland: true });
    const widget = enable();
    shell.resize({ width: 366, baseHeight: 120, drawerHeight: 240 });
    expect(options.createWidget).toHaveBeenCalledWith(true);
    expect(widget.show).toHaveBeenCalledOnce();
    expect(widget.setBounds).not.toHaveBeenCalled();
    expect(widget.setContentSize).toHaveBeenLastCalledWith(366, 360);
    expect(electron.screen.getDisplayMatching).not.toHaveBeenCalled();
  });

  it("never shows a blank renderer and retries a failed startup only on explicit activation", () => {
    vi.useFakeTimers();
    const { shell, main, options } = fixture();
    shell.configure({ enabled: true });
    shell.update(capture);
    const blank = shell.widget();
    blank.emit("ready-to-show");
    expect(blank.visible).toBe(false);
    vi.advanceTimersByTime(10_001);
    expect(blank.destroyed).toBe(true);
    expect(tray.setTitle).toHaveBeenLastCalledWith("● 5", expect.any(Object));
    expect(main.focus).not.toHaveBeenCalled();
    shell.update(capture);
    expect(options.createWidget).toHaveBeenCalledOnce();
    tray.emit("click");
    const widget = finishStartup(shell);
    expect(widget.visible && widget.focused).toBe(true);
    widget.webContents.emit("preload-error");
    expect(widget.destroyed).toBe(true);
  });

  it("keeps a tray failure recoverable and surfaces active speech if the remaining widget crashes", () => {
    electron.nativeImage.createFromPath = () => ({ isEmpty: () => true });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { main, shell, enable, options } = fixture();
    const widget = enable();
    expect(shell.status()).toMatchObject({ tray: false, closeToTray: false });
    main.blur();
    shell.update(capture);
    widget.webContents.emit("render-process-gone");
    expect(main.focused).toBe(true);
    shell.update(capture);
    expect(options.createWidget).toHaveBeenCalledOnce();
    main.webContents.emit("render-process-gone");
    expect(electron.app.listenerCount("activate")).toBe(0);
  });
});

describe("Desktop quit coordination", () => {
  it("checks dirty editors once before any cleanup, honors cancellation and retries a real Quit", async () => {
    const { main, app, manager, enable } = fixture("darwin", { managed: true });
    const widget = enable();
    const exiting = vi.fn();
    app.on("approved", exiting);
    main.close();
    main.webContents.executeJavaScript.mockResolvedValue(false);
    app.quit();
    app.quit();
    await tick();
    expect(main.webContents.executeJavaScript).toHaveBeenCalledOnce();
    expect(main.webContents.executeJavaScript).toHaveBeenCalledWith(expect.stringContaining('new Event("beforeunload"'));
    expect(manager.disconnectAll).not.toHaveBeenCalled();
    expect(main.visible && widget.visible).toBe(true);
    expect(exiting).not.toHaveBeenCalled();

    electron.dialog.showMessageBoxSync.mockReturnValueOnce(1);
    tray.emit("right-click");
    tray.choose("Quit Sedes");
    await tick();
    expect(manager.disconnectAll).toHaveBeenCalledOnce();
    expect(exiting).toHaveBeenCalledOnce();
    const veto = event();
    main.webContents.emit("will-prevent-unload", veto);
    expect(veto.defaultPrevented).toBe(true);
    expect(electron.dialog.showMessageBoxSync).toHaveBeenCalledTimes(2);
    main.close();
    expect(main.destroyed && tray.destroyed && widget.destroyed).toBe(true);
  });

  it("restores controls and rechecks edits after managed cleanup fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { main, app, manager, enable } = fixture("win32", { managed: true });
    enable();
    main.close();
    manager.disconnectAll.mockRejectedValueOnce(new Error("child still running"));
    app.quit();
    await tick();
    expect(main.visible).toBe(true);
    expect(main.close().defaultPrevented).toBe(true);
    expect(main.visible).toBe(false);
    main.webContents.executeJavaScript.mockResolvedValueOnce(false);
    app.quit();
    await tick();
    expect(main.visible).toBe(true);
    expect(manager.disconnectAll).toHaveBeenCalledOnce();
    app.quit();
    await tick();
    expect(manager.disconnectAll).toHaveBeenCalledTimes(2);
  });

  it("prevents a late unload veto from bypassing cleanup on a future quit", async () => {
    const { main, app, manager, enable } = fixture("win32", { managed: true });
    enable();
    app.quit();
    await tick();
    const veto = event();
    main.webContents.emit("will-prevent-unload", veto);
    expect(veto.defaultPrevented).toBe(false);
    expect(main.close().defaultPrevented).toBe(true);
    expect(main.visible).toBe(false);
    app.quit();
    await tick();
    expect(manager.disconnectAll).toHaveBeenCalledTimes(2);
  });
});

describe("Widget placement", () => {
  it("clamps negative display coordinates and adapts to a removed display", () => {
    const { shell, enable } = fixture("win32");
    const secondary = { x: -1440, y: -90, width: 1440, height: 900 };
    electron.screen.getDisplayNearestPoint.mockReturnValue({ workArea: secondary });
    const widget = enable();
    widget.setBounds({ x: -1610, y: -110, width: 320, height: 64 });
    shell.resize({ width: 366, baseHeight: 120, drawerHeight: 240 });
    expect(widget.bounds).toEqual({ x: -1440, y: -90, width: 366, height: 360 });
    electron.screen.getDisplayNearestPoint.mockReturnValue({ workArea: area });
    electron.screen.emit("display-removed");
    expect(widget.bounds).toEqual({ x: 0, y: 26, width: 366, height: 360 });
    shell.dismiss();
  });

  it("keeps both native dimensions inside a tiny work area", () => {
    const tiny = { x: -10, y: 40, width: 250, height: 235 };
    expect(widgetPlacement(tiny, { width: 366, baseHeight: 120, drawerHeight: 240 }, { x: 9, y: 700 }).bounds).toEqual(tiny);
  });
});
