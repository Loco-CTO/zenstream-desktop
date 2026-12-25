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

const build = process.argv.findLast((arg) =>
  arg.startsWith("--zenstream-build="),
);
contextBridge.exposeInMainWorld("zenstreamDesktop", {
  build: build && JSON.parse(build.slice("--zenstream-build=".length)),
  resolveDeviceId: (rendererId) =>
    ipcRenderer.invoke("device:resolve-id", rendererId),
  serverAddress: () => ipcRenderer.invoke("server:address"),
  updatePreferences: {
    snapshot: () => ipcRenderer.invoke("desktop-updates:snapshot"),
    configure: (value) =>
      ipcRenderer.invoke("desktop-updates:configure", value),
    check: () => ipcRenderer.invoke("desktop-updates:check"),
    download: () => ipcRenderer.invoke("desktop-updates:download"),
    cancel: () => ipcRenderer.invoke("desktop-updates:cancel"),
    apply: () => ipcRenderer.invoke("desktop-updates:apply"),
  },
  serverProfiles: () => ipcRenderer.invoke("server:profiles"),
  forgetServer: (address) => ipcRenderer.invoke("server:forget", address),
  connectServer: (address, name) =>
    ipcRenderer.invoke("server:connect", address, name),
  preferences: (patch) => ipcRenderer.invoke("downloads:preferences", patch),
  storage: (patch) => ipcRenderer.invoke("downloads:storage", patch),
  folder: (locale) => ipcRenderer.invoke("downloads:folder", locale),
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
  appScaling: {
    get: () => ipcRenderer.invoke("app-scale:get"),
    set: (percentage) => ipcRenderer.invoke("app-scale:set", percentage),
    onChange: (listener) => {
      const wrapped = (_event, state) => listener(state);
      ipcRenderer.on("app-scale:changed", wrapped);
      return () => ipcRenderer.removeListener("app-scale:changed", wrapped);
    },
  },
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
