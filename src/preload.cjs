const { contextBridge, ipcRenderer } = require("electron");

window.addEventListener(
  "DOMContentLoaded",
  () => {
    document.documentElement.dataset.zenstreamWindow = process.platform;
  },
  { once: true },
);

ipcRenderer.on("window:fullscreen", (_event, fullscreen) => {
  document.documentElement?.toggleAttribute(
    "data-zenstream-fullscreen",
    fullscreen === true,
  );
});

contextBridge.exposeInMainWorld("zenstreamDesktop", {
  serverAddress: () => ipcRenderer.invoke("server:address"),
  connectServer: (address) => ipcRenderer.invoke("server:connect", address),
  snapshot: () => ipcRenderer.invoke("downloads:snapshot"),
  enqueue: (item) => ipcRenderer.invoke("downloads:enqueue", item),
  followSeries: (id, enabled) =>
    ipcRenderer.invoke("downloads:followSeries", id, enabled),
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
  ...(process.platform !== "linux" && {
    movePictureInPicture: (start, x, y) =>
      ipcRenderer.send("pip:move", start, x, y),
  }),
  ...(process.platform === "win32" && {
    playback: {
      update: (state) => ipcRenderer.invoke("playback:update", state),
      onAction: (listener) => {
        const wrapped = (_event, action) => listener(action);
        ipcRenderer.on("playback:action", wrapped);
        return () => ipcRenderer.removeListener("playback:action", wrapped);
      },
    },
  }),
  onChange: (listener) => {
    const wrapped = (_event, snapshot) => listener(snapshot);
    ipcRenderer.on("downloads:change", wrapped);
    return () => ipcRenderer.removeListener("downloads:change", wrapped);
  },
});
