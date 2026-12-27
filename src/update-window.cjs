const { BrowserWindow, ipcMain } = require("electron");
const { randomUUID } = require("node:crypto");
const { realpathSync } = require("node:fs");
const { join } = require("node:path");
const { fileURLToPath } = require("node:url");

function canonicalFile(path) {
  const resolved = realpathSync.native(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function frameLoadsFile(frame, expected) {
  try {
    if (!frame || frame.parent) return false;
    const url = new URL(frame.url);
    return url.protocol === "file:" && !url.search && !url.hash && canonicalFile(fileURLToPath(url)) === expected;
  } catch { return false; }
}

function createUpdateWindow({ parent, icon, locale = "en", actions, setup = false }) {
  const page = join(process.resourcesPath, "update-ui", "index.html");
  const source = canonicalFile(page);
  const channel = `desktop-update-window:${randomUUID()}`;
  const window = new BrowserWindow({
    parent,
    frame: false,
    show: false,
    width: 560,
    height: setup ? 535 : 420,
    minWidth: 400,
    minHeight: setup ? 470 : 365,
    maximizable: false,
    backgroundColor: "#080808",
    title: "ZenStream",
    icon,
    webPreferences: {
      preload: join(__dirname, "update-ui", "preload.cjs"),
      additionalArguments: [
        `--update-locale=${locale.startsWith("ja") ? "ja" : "en"}`,
        `--update-channel=${channel}`,
      ],
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  window.setMenu(null);
  ipcMain.handle(channel, (event, action, value) => {
    if (event.sender !== window.webContents || !frameLoadsFile(event.senderFrame, source)) {
      throw new Error("Invalid update window caller.");
    }
    if (action === "close") return window.close();
    if (action === "minimize") return window.minimize();
    if (!["snapshot", "download", "cancel", "apply", "configureSetup", "installSetup", "finishSetup"].includes(action) || !actions[action]) {
      throw new Error("Invalid update window action.");
    }
    return actions[action](value);
  });
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.once("closed", () => ipcMain.removeHandler(channel));
  window.once("ready-to-show", () => window.show());
  const ready = window.loadFile(page).catch((error) => {
    if (!window.isDestroyed()) window.destroy();
    throw error;
  });
  const notify = (state) => {
    if (!window.isDestroyed()) window.webContents.send(`${channel}:state`, state);
  };
  return { window, ready, notify };
}

module.exports = { createUpdateWindow };
