import { join } from "node:path";
import { app, screen, type BrowserWindow, type Point, type Rectangle } from "electron";
import type { DesktopData, DesktopPreferences, DesktopSize, DesktopStatus } from "./desktop-contract.js";
import { readLayout, saveLayout, widgetPlacement } from "./desktop-layout.js";
import { guardDesktopQuit } from "./desktop-quit.js";
import { createActivityTray } from "./desktop-tray.js";

interface DesktopOptions {
  createWidget(wayland: boolean): BrowserWindow;
  changed(): void;
}

function usesWayland() {
  if (process.platform !== "linux") return false;
  const ozone = app.commandLine.getSwitchValue("ozone-platform");
  if (ozone === "wayland" || ozone === "x11") return ozone === "wayland";
  return process.env.XDG_SESSION_TYPE === "wayland" || Boolean(process.env.WAYLAND_DISPLAY);
}

export function createDesktopShell(main: BrowserWindow, options: DesktopOptions) {
  const file = join(app.getPath("userData"), "desktop-widget.json");
  const layout = readLayout(file);
  const preferences = layout.preferences;
  const wayland = usesWayland();
  let disposed = false;
  let data: DesktopData | null = null;
  let activityTray: ReturnType<typeof createActivityTray> | undefined;
  let widget: BrowserWindow | undefined;
  let ready = false, failed = false, activate = false, transient = false;
  let reveal = 0, above = false;
  let size: DesktopSize | undefined;
  let nativeBounds: Rectangle | undefined, transientAnchor: Point | undefined;
  let saveTimer: NodeJS.Timeout | undefined, startupTimer: NodeJS.Timeout | undefined;
  let focusTransfer: NodeJS.Timeout | undefined;

  function finishFocusTransfer() {
    clearTimeout(focusTransfer);
    focusTransfer = undefined;
  }

  function status(): DesktopStatus {
    const tray = !!activityTray && !activityTray.tray.isDestroyed();
    // On Linux a Tray object does not establish that the desktop has a tray host.
    const closeToTray = preferences.enabled && tray && (process.platform === "darwin" || process.platform === "win32");
    return { preferences: { ...preferences }, tray, closeToTray, wayland, above, reveal };
  }

  function openMain() {
    if (disposed || main.isDestroyed()) return;
    if (main.isMinimized()) main.restore();
    main.show();
    main.focus();
  }

  const quit = guardDesktopQuit(main, openMain, () => {
    if (!status().closeToTray) return false;
    main.hide();
    return true;
  });

  function liveVoice() {
    const phase = data?.voice?.phase;
    return phase === "recording" || phase === "call" || phase === "busy";
  }

  function destroyTray() {
    if (activityTray && !activityTray.tray.isDestroyed()) activityTray.tray.destroy();
    activityTray = undefined;
  }

  function refreshTray() {
    if (!activityTray) return;
    try {
      if (activityTray.tray.isDestroyed()) throw new Error("Desktop tray was removed.");
      activityTray.update(data, preferences.pinned);
    } catch (error) {
      destroyTray();
      if (!main.isVisible()) openMain();
      console.warn("[sedes] Desktop tray unavailable.", error);
      options.changed();
    }
  }

  function enableTray() {
    try {
      activityTray = createActivityTray({ reveal: revealDrawer, openMain, pin: pinned => configure({ pinned }) });
      activityTray.update(data, preferences.pinned);
    } catch (error) {
      destroyTray();
      console.warn("[sedes] Desktop tray unavailable.", error);
    }
  }

  function place() {
    if (!widget || !size || widget.isDestroyed()) return;
    if (wayland) {
      widget.setContentSize(size.width, size.baseHeight + size.drawerHeight);
      return;
    }
    const point = transientAnchor ?? layout.anchor;
    const area = (point ? screen.getDisplayNearestPoint(point) : screen.getDisplayMatching(main.getBounds())).workArea;
    const placement = widgetPlacement(area, size, point);
    nativeBounds = placement.bounds;
    widget.setBounds(nativeBounds);
    if (above !== placement.above) {
      above = placement.above;
      options.changed();
    }
  }

  function moved() {
    if (!widget || !nativeBounds || !size) return;
    const bounds = widget.getBounds();
    if (bounds.x === nativeBounds.x && bounds.y === nativeBounds.y) return;
    nativeBounds = bounds;
    const point = { x: bounds.x + Math.floor(bounds.width / 2), y: bounds.y + (above ? size.drawerHeight : 0) };
    if (!preferences.pinned) { transientAnchor = point; return; }
    layout.anchor = point;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = undefined;
      saveLayout(file, layout);
      place();
    }, 200);
  }

  function resize(next: DesktopSize) {
    if (size && next.width === size.width && next.baseHeight === size.baseHeight && next.drawerHeight === size.drawerHeight) return;
    const first = !size;
    size = next;
    place();
    if (first) syncWidget();
  }

  function destroyWidget() {
    const previous = widget;
    clearTimeout(startupTimer);
    finishFocusTransfer();
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = undefined;
      saveLayout(file, layout);
    }
    widget = undefined;
    ready = activate = transient = above = false;
    transientAnchor = nativeBounds = undefined;
    reveal = 0;
    size = undefined;
    if (previous && !previous.isDestroyed()) previous.destroy();
  }

  function dismiss() {
    if (disposed) return;
    destroyWidget();
    if (preferences.pinned) configure({ pinned: false });
    if (liveVoice() && !status().closeToTray && !main.isFocused()) openMain();
  }

  function unavailable() {
    // Do not loop over a failed preload or a crashed renderer on every update.
    const needsMain = transient || (liveVoice() && !status().closeToTray);
    failed = true;
    destroyWidget();
    if (needsMain) openMain();
  }

  function createWidget() {
    const next = options.createWidget(wayland);
    widget = next;
    if (process.platform === "darwin") {
      next.setAlwaysOnTop(true, "floating");
      next.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    }
    if (!wayland) next.on("move", moved);
    // The first measured size confirms that preload, IPC and the renderer
    // all started. A transparent blank window must never intercept clicks.
    startupTimer = setTimeout(() => { if (widget === next) unavailable(); }, 10_000);
    next.once("ready-to-show", () => {
      if (widget !== next) return;
      ready = true;
      syncWidget();
    });
    next.on("focus", () => { if (widget === next) finishFocusTransfer(); });
    next.on("blur", () => {
      if (widget !== next) return;
      finishFocusTransfer();
      if (preferences.pinned) {
        if (preferences.hideWhenFocused && main.isFocused()) syncWidget();
      } else if (!liveVoice()) destroyWidget();
    });
    next.on("close", event => {
      if (widget !== next || quit.closing()) return;
      event.preventDefault();
      dismiss();
    });
    const failed = () => {
      if (widget !== next) return;
      if (quit.closing()) destroyWidget();
      else unavailable();
    };
    next.once("closed", failed);
    next.webContents.once("preload-error", failed);
    next.webContents.once("render-process-gone", failed);
  }

  function syncWidget() {
    if (disposed || quit.closing()) return;
    if (!preferences.enabled || !data || (!preferences.pinned && !transient)) {
      destroyWidget();
      return;
    }
    if (ready && size) clearTimeout(startupTimer);
    if (preferences.pinned && preferences.hideWhenFocused && main.isFocused() &&
        !activate && !focusTransfer && !widget?.isFocused()) {
      if (widget?.isVisible()) widget.hide();
      return;
    }
    if (failed) return;
    try {
      if (!widget) createWidget();
      if (!widget || !ready || !size) return;
      if (activate) {
        activate = false;
        // Native focus changes can trail show(), and a macOS panel can have
        // keyboard focus while the regular app window still reports focus.
        finishFocusTransfer();
        if (preferences.pinned && preferences.hideWhenFocused && main.isFocused()) {
          focusTransfer = setTimeout(() => {
            finishFocusTransfer();
            syncWidget();
          }, 500);
        }
        if (widget.isMinimized()) widget.restore();
        widget.show();
        widget.focus();
      } else if (!widget.isVisible() && !widget.isMinimized()) {
        if (wayland) widget.show();
        else widget.showInactive();
      }
    } catch (error) {
      unavailable();
      console.warn("[sedes] Desktop widget unavailable.", error);
    }
  }

  function revealDrawer() {
    if (!data) { openMain(); return; }
    failed = false;
    transient = !preferences.pinned;
    if (transient && process.platform !== "linux" && activityTray) {
      const tray = activityTray.tray.getBounds();
      if (tray.width && tray.height) {
        transientAnchor = { x: tray.x + Math.floor(tray.width / 2), y: tray.y + Math.floor(tray.height / 2) };
      }
    }
    reveal++;
    activate = true;
    syncWidget();
    options.changed();
  }

  function configure(patch: Partial<DesktopPreferences>) {
    if (disposed) return;
    Object.assign(preferences, patch);
    if (preferences.pinned && transientAnchor) layout.anchor = transientAnchor;
    if (patch.pinned !== undefined) {
      transient = false;
      transientAnchor = undefined;
      failed = false;
    }
    saveLayout(file, layout);
    if (preferences.enabled) {
      if (!activityTray) enableTray();
      else refreshTray();
    } else {
      destroyTray();
      failed = false;
      if (!main.isVisible()) openMain();
    }
    syncWidget();
    if (!widget && liveVoice() && !status().closeToTray && !main.isFocused()) openMain();
    options.changed();
  }

  function update(next: DesktopData | null) {
    if (disposed) return;
    // Reconnecting changes the command scope but keeps the same voice owner.
    // Only a null publication tears down that session and its window.
    if (!next) failed = false;
    const wasLive = liveVoice();
    data = next;
    if (wasLive && !liveVoice() && transient && !widget?.isFocused()) transient = false;
    refreshTray();
    syncWidget();
    if (!wasLive && liveVoice() && !widget && !status().closeToTray && !main.isFocused()) openMain();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    data = null;
    quit.dispose();
    destroyWidget();
    destroyTray();
    app.off("activate", openMain);
    app.off("second-instance", openMain);
    screen.off("display-added", place);
    screen.off("display-removed", place);
    screen.off("display-metrics-changed", place);
  }

  app.on("activate", openMain);
  app.on("second-instance", openMain);
  screen.on("display-added", place);
  screen.on("display-removed", place);
  screen.on("display-metrics-changed", place);
  function mainChanged() {
    if (disposed) return;
    if (!main.isFocused()) finishFocusTransfer();
    syncWidget();
    options.changed();
  }
  main.on("focus", mainChanged);
  main.on("blur", mainChanged);
  main.on("show", mainChanged);
  main.on("hide", mainChanged);
  main.on("minimize", mainChanged);
  main.on("restore", mainChanged);
  main.once("closed", dispose);
  main.webContents.once("render-process-gone", dispose);
  if (preferences.enabled) enableTray();

  return { status, widget: () => widget, configure, update, resize, openMain, dismiss };
}
