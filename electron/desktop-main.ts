import { app, BrowserWindow, powerMonitor, session, type IpcMainEvent } from "electron";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { DesktopData } from "./desktop-contract";
import { allowedCommand, isDesktopData, validPreferences, validSize, widgetData } from "./desktop-policy";
import { createDesktopShell } from "./desktop-shell";

const hostUrl = (url: string) => url.startsWith("capacitor-electron://localhost/");

function fromWindow(event: IpcMainEvent, window: BrowserWindow, accepts: (url: string) => boolean): boolean {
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
  let locked = powerMonitor.getSystemIdleState(1) === "locked";
  const shell = createDesktopShell(main, { createWidget, changed: publishStatus });

  function publishStatus() {
    if (main.isDestroyed() || contents.isDestroyed()) return;
    if (hostUrl(contents.getURL())) {
      contents.send("desktop:status", shell.status(),
        !locked && main.isVisible() && !main.isMinimized() && main.isFocused());
    }
    publishWidget();
  }

  function publishWidget() {
    const widget = shell.widget();
    if (!widget || widget.isDestroyed() || widget.webContents.getURL() !== page) return;
    const status = shell.status();
    const view = status.preferences.enabled && !locked ? widgetData(data, status.preferences.hideTitles) : null;
    widget.webContents.send("widget:state", status, view);
  }

  function update(next: DesktopData | null) {
    data = next;
    shell.update(locked ? null : next);
    publishWidget();
  }

  function setLocked(value: boolean) {
    locked = value;
    shell.update(locked ? null : data);
    publishStatus();
  }
  const lock = () => setLocked(true);
  const unlock = () => setLocked(false);
  powerMonitor.on("lock-screen", lock);
  powerMonitor.on("unlock-screen", unlock);
  main.once("closed", () => {
    powerMonitor.off("lock-screen", lock);
    powerMonitor.off("unlock-screen", unlock);
  });

  contents.on("did-start-navigation", event => {
    if (event.isMainFrame && !event.isSameDocument) update(null);
  });
  contents.on("render-process-gone", () => { data = null; });
  contents.ipc.on("desktop:subscribe", event => {
    if (fromWindow(event, main, hostUrl)) publishStatus();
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
      frame: wayland, transparent: !wayland, resizable: wayland, alwaysOnTop: !wayland,
      skipTaskbar: !wayland, maximizable: false, autoHideMenuBar: true, fullscreenable: false,
      webPreferences: {
        session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false,
        webSecurity: true, devTools: false, preload: path.join(__dirname, "desktop-widget-preload.js"),
      },
    });
    widget.setMenu(null);
    const view = widget.webContents;
    view.setWindowOpenHandler(() => ({ action: "deny" }));
    view.on("will-navigate", event => event.preventDefault());
    view.on("will-frame-navigate", event => event.preventDefault());
    view.on("will-redirect", event => event.preventDefault());

    const trusted = (event: IpcMainEvent) => shell.widget() === widget &&
      shell.status().preferences.enabled && !locked && fromWindow(event, widget, url => url === page);
    view.ipc.on("widget:subscribe", event => {
      if (trusted(event)) publishWidget();
    });
    view.ipc.on("widget:resize", (event, size) => {
      if (trusted(event) && validSize(size)) shell.resize(size);
    });
    view.ipc.on("widget:configure", (event, patch) => {
      if (!trusted(event) || !validPreferences(patch, true)) return;
      if (patch.voiceExpanded !== undefined && !data?.voice) return;
      shell.configure(patch);
    });
    view.ipc.on("widget:command", (event, scope, command) => {
      if (!trusted(event) || !widget.isVisible() || !allowedCommand(data, scope, command)) return;
      if (!main.isDestroyed() && hostUrl(contents.getURL())) contents.send("desktop:command", scope, command);
    });
    view.ipc.on("widget:open", event => { if (trusted(event)) shell.openMain(); });
    view.ipc.on("widget:dismiss", event => { if (trusted(event)) shell.dismiss(); });
    void widget.loadURL(page).catch(() => { if (!widget.isDestroyed()) widget.destroy(); });
    return widget;
  }
}
