import { app, dialog, type BrowserWindow, type Event } from "electron";

/** Connection cleanup starts on before-quit, ahead of Chromium's normal
 * beforeunload. Ask all the app's dirty editors first, while Local/SSH and
 * the current renderer are still available to save changes. */
export function guardDesktopQuit(main: BrowserWindow, openMain: () => void, hideOnClose: () => boolean) {
  const lifecycle: NodeJS.EventEmitter = app;
  let checking = false, approved = false, closing = false, discarded = false;
  let disposed = false;

  function confirm(uncertain: boolean): boolean {
    openMain();
    return dialog.showMessageBoxSync(main, {
      type: "warning", title: "Sedes",
      message: uncertain ? "Sedes couldn’t check for unsaved changes." : "Discard unsaved changes?",
      detail: "Leaving this window can discard changes you haven’t saved.",
      buttons: ["Cancel", "Discard changes"], defaultId: 0, cancelId: 0,
    }) === 1;
  }

  async function preflight() {
    checking = true;
    let clean: boolean | undefined, timer: NodeJS.Timeout | undefined;
    try {
      clean = await Promise.race([
        main.webContents.executeJavaScript('window.dispatchEvent(new Event("beforeunload", { cancelable: true }))'),
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 5000); }),
      ]);
    } catch { /* Ask explicitly if the renderer is unresponsive or reloading. */ }
    finally { clearTimeout(timer); }
    if (disposed) return;
    checking = false;
    if (clean !== true) {
      if (!confirm(clean !== false)) return;
      discarded = true;
    }
    approved = true;
    app.quit();
  }

  function beforeQuit(event: Event) {
    if (approved || disposed || event.defaultPrevented) return;
    event.preventDefault();
    if (!checking) void preflight();
  }

  function finalQuit(event: Event) {
    // The managed runtime may prevent the first approved attempt and retry
    // only after its owned processes have exited.
    closing = !event.defaultPrevented;
  }

  function recover() {
    checking = approved = discarded = closing = false;
    openMain();
  }

  function cleanupFailed() {
    recover();
    dialog.showMessageBoxSync(main, {
      type: "error", title: "Sedes", message: "Sedes could not stop its managed connections.",
      detail: "Check the connection before trying to quit again.",
    });
  }

  // The native plugin listeners are installed before the main window exists.
  app.prependListener("before-quit", beforeQuit);
  app.on("before-quit", finalQuit);
  lifecycle.on("sedes-managed-quit-failed", cleanupFailed);
  main.on("close", event => {
    if (disposed || closing || event.defaultPrevented) return;
    event.preventDefault();
    if (!checking && !approved && !hideOnClose()) app.quit();
  });
  main.webContents.on("will-prevent-unload", event => {
    // Electron's preventDefault here permits unloading. An ordinary reload
    // or a new dirty edit during shutdown still needs confirmation.
    if ((closing && discarded) || confirm(false)) event.preventDefault();
    else if (closing) {
      lifecycle.emit("sedes-quit-cancelled");
      recover();
    }
  });
  main.on("query-session-end", () => { closing = true; });

  function dispose() {
    disposed = true;
    app.removeListener("before-quit", beforeQuit);
    app.off("before-quit", finalQuit);
    lifecycle.off("sedes-managed-quit-failed", cleanupFailed);
  }
  return { closing: () => closing, dispose };
}
