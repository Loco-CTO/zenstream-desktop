const { contextBridge, ipcRenderer } = require("electron");

const argument = (prefix) => process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
const request = (name) => ipcRenderer.invoke(argument("--update-channel="), name);

contextBridge.exposeInMainWorld("updateUI", {
  locale: argument("--update-locale="),
  snapshot: () => request("snapshot"),
  download: () => request("download"),
  cancel: () => request("cancel"),
  close: () => request("close"),
});
