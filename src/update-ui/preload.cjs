const { contextBridge, ipcRenderer } = require("electron");

const argument = (prefix) => process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
const channel = argument("--update-channel=");
const request = (name, value) => ipcRenderer.invoke(channel, name, value);

contextBridge.exposeInMainWorld("updateUI", {
  locale: argument("--update-locale="),
  snapshot: () => request("snapshot"),
  download: () => request("download"),
  cancel: () => request("cancel"),
  apply: () => request("apply"),
  close: () => request("close"),
  minimize: () => request("minimize"),
  fit: (height) => request("fit", height),
  configureSetup: () => request("configureSetup"),
  installSetup: (value) => request("installSetup", value),
  finishSetup: (launch) => request("finishSetup", launch),
  subscribe: (listener) => {
    ipcRenderer.on(`${channel}:state`, (_event, state) => listener(state));
  },
});
