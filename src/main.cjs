const { app, BrowserWindow, dialog, ipcMain, protocol } = require("electron");
const { spawn } = require("node:child_process");
const http = require("node:http");
const { existsSync } = require("node:fs");
const { mkdir, readFile, writeFile } = require("node:fs/promises");
const { join, resolve } = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");
const { createGateway, listen, serverUrl } = require("./gateway.cjs");
const { DesktopDownloads } = require("./downloads.cjs");

protocol.registerSchemesAsPrivileged([
  {
    scheme: "zenstream-local",
    privileges: {
      standard: true,
      secure: true,
      stream: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
]);

let window;
let web;
let gateway;
let service;

async function startWeb(directory, orchestrator) {
  const probe = http.createServer();
  const address = await listen(probe);
  await new Promise((done) => probe.close(done));
  const standalone = join(directory, "server.js");
  const production = existsSync(standalone);
  const executable = production
    ? standalone
    : join(directory, "node_modules", "next", "dist", "bin", "next");
  if (!existsSync(executable))
    throw new Error(
      "Install the companion ZenStream Web checkout or supply its standalone build.",
    );
  const port = new URL(address).port;
  web = spawn(
    process.execPath,
    [
      executable,
      ...(production ? [] : ["dev", "--hostname", "127.0.0.1", "--port", port]),
    ],
    {
      cwd: directory,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        HOSTNAME: "127.0.0.1",
        PORT: port,
        ZENSTREAM_ORCHESTRATOR_URL: orchestrator,
        ZENSTREAM_DESKTOP: "1",
        NEXT_ALLOWED_DEV_ORIGINS: "127.0.0.1",
      },
    },
  );
  web.stdout?.on("data", (chunk) => process.stdout.write(chunk));
  web.stderr?.on("data", (chunk) => process.stderr.write(chunk));
  let exited = false;
  web.once("exit", () => {
    exited = true;
  });
  web.once("error", () => {
    exited = true;
  });
  for (let count = 0; count < 120 && !exited; count += 1) {
    if (
      await new Promise((done) => {
        const request = http.get(address + "/icon.png", (response) => {
          response.resume();
          done(response.statusCode === 200);
        });
        request.setTimeout(900, () => request.destroy());
        request.on("error", () => done(false));
      })
    )
      return address;
    await wait(350);
  }
  throw new Error("The bundled ZenStream Web server could not start.");
}

function installBridge() {
  const methods = {
    snapshot: () => service.snapshot(),
    enqueue: (item) => service.enqueue(item),
    action: (id, action) => service.action(id, action),
    checkpoint: (id, position, duration, complete) =>
      service.checkpoint(id, position, duration, complete),
    settings: (quality) => service.updateQuality(quality),
    offline: (enabled) => service.setOffline(enabled),
    lock: () => service.lock(),
  };
  for (const [name, handler] of Object.entries(methods)) {
    ipcMain.handle("downloads:" + name, (event, ...args) => {
      if (
        event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame ||
        new URL(event.senderFrame.url).origin !== gateway.origin ||
        /^\/(api|socket\.io)(\/|$)/.test(
          new URL(event.senderFrame.url).pathname,
        )
      ) {
        throw new Error("Downloads are available inside ZenStream only.");
      }
      return handler(...args);
    });
  }
}

async function launch() {
  const upstream = serverUrl(
    process.env.ZENSTREAM_ORCHESTRATOR_URL || "http://127.0.0.1:9090",
  );
  let webOrigin = "http://127.0.0.1:1";
  const profileDirectory = app.getPath("userData");
  await mkdir(profileDirectory, { recursive: true });
  const portFile = join(profileDirectory, "web-port");
  const port = Number(await readFile(portFile, "utf8").catch(() => "0"));
  const preferred =
    Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 0;
  const startGateway = (fallbackPort) =>
    createGateway(
      upstream,
      () => webOrigin,
      () => service?.offline === true,
      fallbackPort,
    );
  gateway = await startGateway(preferred).catch((error) => {
    if (!preferred || error.code !== "EADDRINUSE") throw error;
    return startGateway(0);
  });
  await writeFile(portFile, new URL(gateway.origin).port);
  const directory =
    process.env.ZENSTREAM_WEB_DIR || join(process.resourcesPath, "web");
  webOrigin = await startWeb(resolve(directory), gateway.origin);
  window = new BrowserWindow({
    title: "ZenStream",
    width: 1320,
    height: 880,
    minWidth: 720,
    minHeight: 560,
    backgroundColor: "#080808",
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: join(__dirname, "preload.cjs"),
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event, destination) => {
    const url = new URL(destination);
    if (
      url.origin !== gateway.origin ||
      /^\/(api|socket\.io)(\/|$)/.test(url.pathname)
    )
      event.preventDefault();
  });
  service = new DesktopDownloads({
    upstream,
    origin: gateway.origin,
    cookies: window.webContents.session.cookies,
    directory: join(app.getPath("userData"), "offline"),
    onOffline: () => gateway.disconnect(),
    changed: (snapshot) => {
      if (!window.isDestroyed())
        window.webContents.send("downloads:change", snapshot);
    },
  });
  protocol.handle("zenstream-local", (request) => service.local(request));
  installBridge();
  await service.probe();
  const initial = service.snapshot();
  await window.loadURL(
    gateway.origin +
      ((initial.offline || !initial.connected) && initial.profile
        ? "/downloads"
        : "/"),
  );
  service.start();
}

if (process.env.ZENSTREAM_DESKTOP_USER_DATA)
  app.setPath("userData", resolve(process.env.ZENSTREAM_DESKTOP_USER_DATA));
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => {
    if (window && !window.isDestroyed()) window.focus();
  });
  app
    .whenReady()
    .then(launch)
    .catch((error) => {
      dialog.showErrorBox("Could not start ZenStream", error.message);
      app.quit();
    });
}
app.on("window-all-closed", () => app.quit());
app.on("before-quit", () => {
  service?.stop();
  web?.kill();
  gateway?.close();
});
