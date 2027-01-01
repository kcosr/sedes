import { contextBridge, ipcRenderer } from "electron";
import type { DesktopWidgetBridge, DesktopData, DesktopStatus } from "./desktop-contract";

if (process.isMainFrame) {
  const bridge: DesktopWidgetBridge = {
    subscribe(listener) {
      const receive = (_: unknown, status: DesktopStatus, data: DesktopData | null) => listener(status, data);
      ipcRenderer.on("widget:state", receive);
      ipcRenderer.send("widget:subscribe");
      return () => { ipcRenderer.removeListener("widget:state", receive); };
    },
    command: (scope, command) => ipcRenderer.send("widget:command", scope, command),
    configure: patch => ipcRenderer.send("widget:configure", patch),
    resize: size => ipcRenderer.send("widget:resize", size),
    openMain: () => ipcRenderer.send("widget:open"),
    dismiss: () => ipcRenderer.send("widget:dismiss"),
  };
  contextBridge.exposeInMainWorld("sedesWidget", bridge);
}
