const { contextBridge, ipcRenderer } = require("electron");

window.addEventListener(
  "DOMContentLoaded",
  () => {
    document.documentElement.dataset.zenstreamWindow = process.platform;
  },
  { once: true },
);

contextBridge.exposeInMainWorld("zenstreamDesktop", {
  serverAddress: () => ipcRenderer.invoke("server:address"),
  connectServer: (address) => ipcRenderer.invoke("server:connect", address),
  snapshot: () => ipcRenderer.invoke("downloads:snapshot"),
  enqueue: (item) => ipcRenderer.invoke("downloads:enqueue", item),
  action: (id, action) => ipcRenderer.invoke("downloads:action", id, action),
  checkpoint: (id, position, duration, complete) =>
    ipcRenderer.invoke(
      "downloads:checkpoint",
      id,
      position,
      duration,
      complete,
    ),
  settings: (quality) => ipcRenderer.invoke("downloads:settings", quality),
  offline: (enabled) => ipcRenderer.invoke("downloads:offline", enabled),
  lock: () => ipcRenderer.invoke("downloads:lock"),
  onChange: (listener) => {
    const wrapped = (_event, snapshot) => listener(snapshot);
    ipcRenderer.on("downloads:change", wrapped);
    return () => ipcRenderer.removeListener("downloads:change", wrapped);
  },
});
