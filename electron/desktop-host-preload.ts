import { contextBridge, ipcRenderer } from "electron";
import type { DesktopHostBridge, DesktopCommand, DesktopStatus } from "./desktop-contract";

// A session preload also runs for subframes. Only expose this to the packaged app.
if (process.isMainFrame && location.protocol === "capacitor-electron:" && location.host === "localhost") {
  const bridge: DesktopHostBridge = {
    subscribe(listener) {
      const receive = (_: unknown, status: DesktopStatus, focused: boolean) => listener(status, focused);
      ipcRenderer.on("desktop:status", receive);
      ipcRenderer.send("desktop:subscribe");
      return () => { ipcRenderer.removeListener("desktop:status", receive); };
    },
    onCommand(listener) {
      const receive = (_: unknown, scope: string, command: DesktopCommand) => listener(scope, command);
      ipcRenderer.on("desktop:command", receive);
      return () => { ipcRenderer.removeListener("desktop:command", receive); };
    },
    configure: patch => ipcRenderer.send("desktop:configure", patch),
    canAcknowledge: () => ipcRenderer.invoke("desktop:can-acknowledge"),
    canStartCall: (scope, token, action) => ipcRenderer.invoke("desktop:can-start-call", scope, token, action),
    publish: data => ipcRenderer.send("desktop:publish", data),
    openMain: () => ipcRenderer.send("desktop:open"),
  };
  contextBridge.exposeInMainWorld("sedesDesktop", bridge);
}
