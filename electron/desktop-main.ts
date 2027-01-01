import { app, BrowserWindow, powerMonitor, session, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { DesktopData } from "./desktop-contract";
import { allowedCommand, isDesktopData, validPreferences, validSize, widgetData } from "./desktop-policy";
import { createDesktopShell } from "./desktop-shell";

const hostUrl = (url: string) => url.startsWith("capacitor-electron://localhost/");

function fromWindow(event: IpcMainEvent | IpcMainInvokeEvent, window: BrowserWindow, accepts: (url: string) => boolean): boolean {
  if (window.isDestroyed() || event.sender !== window.webContents) return false;
  const frame = event.senderFrame;
  return !!frame && frame === window.webContents.mainFrame && accepts(frame.url);
}

export function installDesktop(main: BrowserWindow): void {
  const contents = main.webContents;
  contents.session.registerPreloadScript({ type: "frame", filePath: path.join(__dirname, "desktop-host-preload.js") });
  const root = path.join(app.getAppPath(), "generated", "widget");
  const asset = (file: string) => pathToFileURL(path.join(root, file)).href;
  const page = asset("index.html");
  const assets = new Set([page, asset("widget.js"), asset("widget.css")]);
  // Do not admit this page to the Capacitor origin, session, storage or plugin host.
  const isolated = session.fromPartition("sedes-desktop-widget", { cache: false });
  isolated.setPermissionCheckHandler(() => false);
  isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  isolated.on("will-download", event => event.preventDefault());
  isolated.webRequest.onBeforeRequest((request, callback) => callback({ cancel: !assets.has(request.url) }));

  let data: DesktopData | null = null;
  // Labels are stable for the life of the connection even as the list reorders.
  const names = new Map<string, string>();
  let lockEvent: boolean | undefined;
  let locked = powerMonitor.getSystemIdleState(1) === "locked";
  let changingLock = false;
  const shell = createDesktopShell(main, { createWidget, changed: publishStatus });

  function focused() {
    // A macOS panel can take keyboard focus before the app window blurs.
    return !locked && main.isVisible() && !main.isMinimized() && main.isFocused() &&
      !shell.widget()?.isFocused();
  }

  function sendStatus() {
    if (main.isDestroyed() || contents.isDestroyed()) return;
    if (hostUrl(contents.getURL())) contents.send("desktop:status", shell.status(), focused());
    publishWidget();
  }

  // Linux desktops can report idle state without sending lock-screen events.
  // Recheck before acknowledging or starting a call, even if focus never changed.
  function refreshLock(): boolean {
    const next = lockEvent ?? (powerMonitor.getSystemIdleState(1) === "locked");
    if (next === locked) return false;
    locked = next;
    // Tearing down a visible widget also raises a status change. Publish
    // the completed transition once, after both window and lock are current.
    changingLock = true;
    try { shell.update(locked ? null : data); }
    finally { changingLock = false; }
    sendStatus();
    return true;
  }

  function publishStatus() {
    if (!changingLock && !refreshLock()) sendStatus();
  }

  function publishWidget() {
    const widget = shell.widget();
    if (!widget || widget.isDestroyed() || widget.webContents.isDestroyed() || widget.webContents.getURL() !== page) return;
    const status = shell.status();
    const view = status.preferences.enabled && !locked ? widgetData(data, status.preferences.hideTitles, names) : null;
    widget.webContents.send("widget:state", status, view);
  }

  function update(next: DesktopData | null) {
    if (next?.scope !== data?.scope) names.clear();
    data = next;
    if (refreshLock()) return;
    shell.update(locked ? null : next);
    publishWidget();
  }

  const lock = () => { lockEvent = true; refreshLock(); };
  const unlock = () => { lockEvent = false; refreshLock(); };
  // Recover on desktops that unlock without sending any window event.
  const timer = process.platform === "linux" ? setInterval(refreshLock, 2000) : undefined;
  powerMonitor.on("lock-screen", lock);
  powerMonitor.on("unlock-screen", unlock);
  function dispose() {
    data = null;
    names.clear();
    clearInterval(timer);
    powerMonitor.off("lock-screen", lock);
    powerMonitor.off("unlock-screen", unlock);
  }
  main.once("closed", dispose);

  contents.on("did-start-navigation", event => {
    if (event.isMainFrame && !event.isSameDocument) update(null);
  });
  contents.once("render-process-gone", dispose);
  contents.ipc.on("desktop:subscribe", event => {
    if (fromWindow(event, main, hostUrl)) publishStatus();
  });
  contents.ipc.handle("desktop:can-acknowledge", event => {
    if (!fromWindow(event, main, hostUrl)) return false;
    refreshLock();
    return focused();
  });
  contents.ipc.handle("desktop:can-start-call", (event, scope, token, action) => {
    if (!fromWindow(event, main, hostUrl)) return false;
    refreshLock();
    const status = shell.status();
    const widget = shell.widget();
    return !locked && status.preferences.enabled && status.widgetVisible &&
      !!widget && !widget.isDestroyed() && !widget.webContents.isDestroyed() && widget.webContents.getURL() === page &&
      (action === "start-thread" || action === "start-gpt") &&
      allowedCommand(data, scope, { kind: "voice", token, action });
  });
  contents.ipc.on("desktop:configure", (event, patch) => {
    if (!fromWindow(event, main, hostUrl) || !validPreferences(patch, false)) return;
    if (patch.enabled === false) update(null);
    shell.configure(patch);
  });
  contents.ipc.on("desktop:publish", (event, value) => {
    if (!fromWindow(event, main, hostUrl)) return;
    update(shell.status().preferences.enabled && isDesktopData(value) ? value : null);
  });
  contents.ipc.on("desktop:open", event => {
    if (fromWindow(event, main, hostUrl)) shell.openMain();
  });

  function createWidget(wayland: boolean) {
    const widget = new BrowserWindow({
      show: false, width: 320, height: 64, title: "Sedes activity",
      ...(process.platform === "darwin" ? { type: "panel" as const } : {}),
      frame: wayland, transparent: !wayland, resizable: wayland, alwaysOnTop: !wayland,
      skipTaskbar: !wayland, maximizable: false, autoHideMenuBar: true, fullscreenable: false,
      webPreferences: {
        session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false,
        webSecurity: true, devTools: false, preload: path.join(__dirname, "desktop-widget-preload.js"),
      },
    });
    widget.setMenu(null);
    widget.on("focus", publishStatus);
    widget.on("blur", publishStatus);
    const view = widget.webContents;
    view.setWindowOpenHandler(() => ({ action: "deny" }));
    view.on("will-navigate", event => event.preventDefault());
    view.on("will-frame-navigate", event => event.preventDefault());
    view.on("will-redirect", event => event.preventDefault());

    const trusted = (event: IpcMainEvent, { requireVisible = true } = {}) => {
      if (!fromWindow(event, widget, url => url === page)) return false;
      refreshLock();
      const status = shell.status();
      return shell.widget() === widget && status.preferences.enabled && !locked && (!requireVisible || status.widgetVisible);
    };
    // The first layout is measured while hidden. Only subscriptions and
    // measurements may arrive before the widget has actually been shown.
    view.ipc.on("widget:subscribe", event => {
      if (trusted(event, { requireVisible: false })) publishWidget();
    });
    view.ipc.on("widget:resize", (event, size) => {
      if (trusted(event, { requireVisible: false }) && validSize(size)) shell.resize(size);
    });
    view.ipc.on("widget:configure", (event, patch) => {
      if (!trusted(event) || !validPreferences(patch, true)) return;
      if (patch.voiceExpanded !== undefined && !data?.voice) return;
      shell.configure(patch);
    });
    view.ipc.on("widget:command", (event, scope, command) => {
      if (!trusted(event) || !allowedCommand(data, scope, command)) return;
      if (!main.isDestroyed() && hostUrl(contents.getURL())) contents.send("desktop:command", scope, command);
    });
    view.ipc.on("widget:open", event => { if (trusted(event)) shell.openMain(); });
    view.ipc.on("widget:dismiss", event => { if (trusted(event)) shell.dismiss(); });
    void widget.loadURL(page).catch(() => { if (!widget.isDestroyed()) widget.destroy(); });
    return widget;
  }
}
