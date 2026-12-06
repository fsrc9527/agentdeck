import { contextBridge, ipcRenderer } from "electron";
import type { AgentDeckBridge } from "./types.js";

const bridge: AgentDeckBridge = {
  state: () => ipcRenderer.invoke("hub:state"),
  action: (action, input) => ipcRenderer.invoke("hub:action", action, input),
  installations: (refresh) => ipcRenderer.invoke("desktop:installations", refresh),
  openDesktop: (instanceId) => ipcRenderer.invoke("desktop:open", instanceId),
  bus: () => ipcRenderer.invoke("hub:bus"),
  chooseDirectory: () => ipcRenderer.invoke("window:choose-directory"),
  onEvent: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, event: any) => callback(event);
    ipcRenderer.on("hub:event", handler);
    return () => {
      ipcRenderer.removeListener("hub:event", handler);
    };
  },
  window: (action) => ipcRenderer.invoke("window:action", action),
  settings: (values) => ipcRenderer.invoke("settings", values),
};
contextBridge.exposeInMainWorld("agentdeck", Object.freeze(bridge));
