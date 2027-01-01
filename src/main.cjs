const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  dialog,
  ipcMain,
  nativeImage,
  protocol,
  screen,
  session: electronSession,
  shell,
} = require("electron");
const { spawn } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const http = require("node:http");
const { existsSync } = require("node:fs");
const { mkdir, readFile, writeFile } = require("node:fs/promises");
const { join, resolve } = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");
const {
  createGateway,
  createStagingGateway,
  listen,
  serverUrl,
  windowHeader,
} = require("./gateway.cjs");
const { DesktopDownloads } = require("./downloads.cjs");
const { stageAuthentication } = require("./staged-auth.cjs");
const { signInHandover } = require("./sign-in-handover.cjs");
const {
  promote: promoteCookies,
  recover: recoverCookies,
  acknowledge: acknowledgeCookies,
  pendingAcknowledgement,
  cleanupBackups,
} = require("./cookie-handover.cjs");
const { DownloadStore } = require("./store.cjs");
const { Diagnostics, errorCode } = require("./diagnostics.cjs");
const { createTaskbarPlayback } = require("./taskbar-playback.cjs");
const { installPictureInPicture } = require("./picture-in-picture.cjs");
const { createAppScaling } = require("./app-scaling.cjs");
const { showWindow } = require("./window-handover.cjs");
const { projectUpdates } = require("./project-updates.cjs");
const { createUpdateWindow } = require("./update-window.cjs");
const { prepareHandoff, acknowledgeStartup, resumeOnLaunch } = require("./update-worker.cjs");
const projectUpdateTrust = require("./update-trust.cjs");
const {
  serverProfiles,
  forgetServer,
  resolveServerAddress,
  readServerAddress,
  saveServerAddress,
  stageServerAddress,
} = require("./server-address.cjs");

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

let background;
let window;
let windowIcon;
let taskbarPlayback;
let appScaling;
let web;
let webShutdownRequested = false;
let gateway;
let service;
let upstream;
let store;
let desktopUpdates;
let updateWindow;
let diagnostics;
let quitting = false;
let diagnosticsDrained = false;
let addressFile;
let switching = false;
let folderPending = false,
  quitAfterMove = false;
let activeWindowKey;
let handoverWindowId;
const mediaSessions = new WeakSet();
const disconnectedSnapshot = {
  profile: null,
  offline: false,
  connected: false,
  authenticated: false,
  quality: "original",
  entries: [],
  followedSeries: [],
};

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
  web.stderr?.on("data", (chunk) => {
    process.stderr.write(chunk);
    diagnostics?.record("web.stderr", {}, { interval: 1000 });
  });
  let exited = false;
  web.once("exit", () => {
    exited = true;
    if (!quitting) diagnostics?.record("web.exited");
  });
  web.once("error", (error) => {
    exited = true;
    diagnostics?.record("web.exited", { code: errorCode(error) });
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

async function openUpdateDownload() {
  const snapshot = desktopUpdates.snapshot();
  if (!snapshot.canInstall || !["available", "downloading", "download-failed"].includes(snapshot.status)) {
    return snapshot;
  }
  if (updateWindow && !updateWindow.isDestroyed()) {
    updateWindow.show();
    updateWindow.focus();
    return snapshot;
  }
  const view = createUpdateWindow({ parent: window, icon: windowIcon, locale: app.getLocale(), actions: desktopUpdates });
  updateWindow = view.window;
  updateWindow.once("closed", () => { if (updateWindow === view.window) updateWindow = undefined; });
  await view.ready;
  return desktopUpdates.snapshot();
}

function installBridge() {
  for (const method of [
    "snapshot",
    "configure",
    "check",
    "download",
    "cancel",
    "apply",
  ]) {
    ipcMain.handle("desktop-updates:" + method, async (event, value) => {
      verify(event);
      try {
        let result;
        if (method === "configure") result = await desktopUpdates.configure(value);
        else if (method === "download" && app.isPackaged) result = await openUpdateDownload();
        else result = await desktopUpdates[method]();
        if (["check", "download", "cancel", "apply"].includes(method))
          diagnostics?.record("updates.action", { operation: method });
        return result;
      } catch (error) {
        diagnostics?.record("ipc.failed", { operation: method, code: errorCode(error) });
        throw error;
      }
    });
  }
  const methods = {
    preferences: (patch) => background.preferences(patch),
    storage: (patch) => service?.updateStorage(patch),
    folder: async (locale) => {
      if (!service || switching || folderPending) return;
      folderPending = true;
      try {
        await require("./download-folder.cjs").chooseFolder(
          service,
          dialog,
          window,
          locale,
        );
      } finally {
        folderPending = false;
        if (quitAfterMove) app.quit();
      }
    },
    snapshot: () => service?.snapshot() ?? disconnectedSnapshot,
    enqueue: (item) => service?.enqueue(item),
    followSeries: (id, enabled) => service?.followSeries(id, enabled),
    action: (id, action) => service?.action(id, action),
    removeAll: (accountId) => {
      if (switching || folderPending || !service) throw new Error("Downloads are unavailable.");
      return service.removeAll(accountId);
    },
    checkpoint: (id, position, duration, complete) =>
      service?.checkpoint(id, position, duration, complete),
    setItemState: (id, patch) => {
      if (switching || !service) throw new Error("Account changes are unavailable.");
      return service.setItemState(id, patch);
    },
    settings: (quality) => service?.updateQuality(quality),
    offline: (enabled) => service?.setOffline(enabled),
    expireAuthentication: (accountId) => {
      if (switching) throw new Error("Account handover is in progress.");
      return service?.expireAuthentication(accountId);
    },
    prepareLogout: () => {
      if (switching) throw new Error("Account handover is in progress.");
      if (!service) throw new Error("Desktop account scope is unavailable.");
      return service.prepareLogout();
    },
    lock: () => {
      if (switching) throw new Error("Account handover is in progress.");
      if (!service) throw new Error("Desktop account scope is unavailable.");
      return service.lock();
    },
  };
  const verify = (event) => {
    const frame = event.senderFrame;
    if (
      !frame ||
      !window ||
      window.isDestroyed() ||
      event.sender !== window.webContents ||
      frame !== window.webContents.mainFrame
    ) {
      throw new Error("ZenStream requires its own window.");
    }
    const url = new URL(frame.url);
    if (
      url.origin !== gateway.origin ||
      /^\/(api|socket\.io)(\/|$)/.test(url.pathname)
    ) {
      throw new Error("ZenStream requires its own window.");
    }
    return url;
  };
  for (const [name, handler] of Object.entries(methods)) {
    ipcMain.handle("downloads:" + name, async (event, ...args) => {
      const started = Date.now();
      try {
        verify(event);
        return await handler(...args);
      } catch (error) {
        const code = errorCode(error);
        diagnostics?.record(code === "TimeoutError" ? "ipc.timed-out" : "ipc.failed", {
          operation: name, durationMs: Date.now() - started, code,
        }, { interval: 1000 });
        throw error;
      }
    });
  }
  const openBackup = async (name) => electronSession.fromPartition(name);
  ipcMain.handle("auth:sign-in", async (event, username, password) => {
    verify(event);
    if (switching || folderPending || !service || !upstream || service.handoverPending)
      throw new Error("Account sign-in is unavailable right now.");
    if (typeof username !== "string" || !username || username.length > 1024 ||
        typeof password !== "string" || !password || password.length > 4096)
      throw new Error("Invalid sign-in details.");
    switching = true;
    const current = window;
    const currentService = service;
    const address = upstream;
    const primary = current.webContents.session;
    try {
      await signInHandover({
        store, upstream: address.href, origin: gateway.origin, primary, openBackup,
        stageLogin: async () => {
          const stagedGateway = await createStagingGateway(() => address);
          const stagedSession = electronSession.fromPartition("zenstream-sign-in-" + randomUUID());
          try {
            const stage = await stageAuthentication({
              session: stagedSession, origin: stagedGateway.origin, windowHeader,
              windowKey: stagedGateway.key, credentials: {
                username, password,
                device: {
                  deviceId: store.installationDeviceId(address.href),
                  deviceType: "desktop",
                  clientName: "ZenStream Desktop",
                  clientVersion: app.getVersion(),
                },
              },
              signal: AbortSignal.timeout(30000),
            });
            const dispose = stage.dispose;
            stage.dispose = async () => { try { await dispose(); } finally { stagedGateway.close(); } };
            return stage;
          } catch (error) {
            stagedGateway.close();
            throw error;
          }
        },
        assertCurrent: () => {
          verify(event);
          if (window !== current || service !== currentService || upstream !== address)
            throw new Error("The sign-in window changed.");
        },
        assertAcknowledgement: () => { throw new Error("A fresh renderer must acknowledge sign-in."); },
        enterQuarantine: () => { currentService.beginSignInHandover(); gateway.disconnect(); },
        synchronizeProfile: () => currentService.synchronizeSignInHandover(),
        leaveQuarantine: () => currentService.finishSignInHandover(),
        promote: promoteCookies, recover: recoverCookies, acknowledge: acknowledgeCookies, cleanupBackups,
      });
      // The old renderer must be destroyed before the new account can be exposed.
      setImmediate(() => {
        void openWindow(address).catch((error) => {
          diagnostics?.record("main.handover-failed", { code: errorCode(error) });
          dialog.showErrorBox("Could not finish sign-in", "Restart ZenStream to resume sign-in.");
        }).finally(() => { switching = false; });
      });
      return true;
    } catch (error) {
      switching = false;
      throw error;
    }
  });
  ipcMain.handle("auth:pending", (event) => {
    verify(event);
    if (!upstream || handoverWindowId !== event.sender.id) return null;
    const pending = pendingAcknowledgement(store, upstream.href);
    if (!pending) return null;
    const { cookies: _cookies, ...publicPending } = pending;
    return publicPending;
  });
  let acknowledgement;
  let completedAcknowledgement;
  ipcMain.handle("auth:acknowledge", async (event, nonce) => {
    verify(event);
    if (completedAcknowledgement?.windowId === event.sender.id && completedAcknowledgement.nonce === nonce)
      return;
    if (!upstream || handoverWindowId !== event.sender.id || !service)
      throw new Error("Account handover is unavailable.");
    if (acknowledgement) {
      if (acknowledgement.windowId !== event.sender.id || acknowledgement.nonce !== nonce)
        throw new Error("Another account handover is in progress.");
      return acknowledgement.promise;
    }
    const pending = pendingAcknowledgement(store, upstream.href);
    if (!pending || pending.nonce !== nonce)
      throw new Error("Account handover does not match.");
    const current = window;
    const currentService = service;
    const address = upstream.href;
    const primary = current.webContents.session;
    const promise = (async () => {
      await acknowledgeCookies(store, address, pending, primary);
      if (current !== window || currentService !== service || upstream?.href !== address)
        throw new Error("The sign-in window changed.");
      currentService.finishSignInHandover();
      completedAcknowledgement = { windowId: event.sender.id, nonce };
      handoverWindowId = undefined;
      void cleanupBackups({ store, upstream: address, primary, openBackup }).catch(() => {});
    })();
    acknowledgement = { windowId: event.sender.id, nonce, promise };
    try { return await promise; } finally { acknowledgement = undefined; }
  });
  ipcMain.handle("diagnostics:state", (event, verbose) => {
    verify(event);
    if (typeof verbose === "boolean") {
      store.set("diagnostics-verbose", verbose);
      diagnostics.verbose = verbose;
    }
    return {
      desktopVersion: diagnostics.desktopVersion,
      webVersion: diagnostics.webVersion,
      verbose: diagnostics.verbose,
    };
  });
  ipcMain.handle("diagnostics:open", async (event) => {
    verify(event);
    try {
      await mkdir(diagnostics.directory, { recursive: true });
      if (await shell.openPath(diagnostics.directory))
        throw new Error("Could not open the diagnostics folder.");
    } catch (error) {
      diagnostics.record("ipc.failed", { operation: "open-logs", code: errorCode(error) });
      throw new Error("Could not open the diagnostics folder.");
    }
  });
  ipcMain.handle("diagnostics:export", async (event) => {
    verify(event);
    const { canceled, filePath } = await dialog.showSaveDialog(window, {
      defaultPath: `ZenStream-diagnostics-${new Date().toISOString().slice(0, 10)}.jsonl.gz`,
      filters: [{ name: "Gzip", extensions: ["gz"] }],
    });
    if (canceled || !filePath) return false;
    try {
      await diagnostics.exportTo(filePath);
      return true;
    } catch (error) {
      diagnostics.record("ipc.failed", { operation: "export", code: errorCode(error) });
      throw new Error("Could not export diagnostics.");
    }
  });
  const rendererEvents = new Set([
    "renderer.exception", "renderer.rejection",
    "local.video-started", "local.video-stopped", "local.video-interrupted",
    "local.music-started", "local.music-stopped", "local.music-interrupted",
  ]);
  ipcMain.on("diagnostics:renderer", (event, kind, reason) => {
    if (!rendererEvents.has(kind)) return;
    try {
      verify(event);
      diagnostics.record(kind, { reason }, { interval: 1000 });
    } catch {}
  });
  if (process.platform === "win32") {
    ipcMain.handle("playback:update", (event, state) => {
      verify(event);
      taskbarPlayback?.(state);
      background.playback(state);
    });
  }
  ipcMain.handle("app-scale:get", (event) => {
    verify(event);
    return appScaling.snapshot();
  });
  ipcMain.handle("app-scale:set", (event, percentage) => {
    verify(event);
    appScaling.set(window.webContents, percentage);
  });
  ipcMain.handle("server:address", (event) => {
    verify(event);
    return upstream?.href ?? null;
  });
  ipcMain.handle("device:resolve-id", (event, rendererId) => {
    verify(event);
    if (!upstream) throw Error("Select a ZenStream server first.");
    return store.resolveDeviceId(upstream.href, rendererId);
  });
  ipcMain.handle("server:profiles", (event) => {
    if (verify(event).pathname !== "/connect")
      throw Error("Open server setup first.");
    return serverProfiles(addressFile, upstream);
  });
  ipcMain.handle("server:forget", async (event, value) => {
    if (verify(event).pathname !== "/connect" || switching)
      throw Error("Server setup unavailable.");
    switching = true;
    try {
      await forgetServer(addressFile, value, upstream);
    } finally {
      switching = false;
    }
  });
  ipcMain.handle("server:connect", async (event, value, name) => {
    if (verify(event).pathname !== "/connect")
      return { error: "Open the server setup screen first." };
    if (switching || folderPending || service?.handoverPending)
      return { error: "ZenStream is already connecting." };
    switching = true;
    try {
      const address = await resolveServerAddress(addressFile, value);
      if (verify(event).pathname !== "/connect")
        return { error: "The setup window was closed." };
      const previousAddress = upstream;
      if (address.href === previousAddress?.href) {
        await saveServerAddress(addressFile, address, name, previousAddress);
        await service?.setOffline(false);
        await window.loadURL(gateway.origin + landingPage());
      } else {
        const offlineKey = "offline:" + address.href;
        const wasOffline = store.get(offlineKey, false);
        store.set(offlineKey, false);
        try {
          await openWindow(address, () =>
            stageServerAddress(addressFile, address, name, previousAddress),
          );
        } catch (error) {
          if (wasOffline) store.set(offlineKey, true);
          throw error;
        }
      }
      return {};
    } catch (error) {
      return { error: error.message };
    } finally {
      switching = false;
    }
  });
}

async function launch() {
  let webOrigin = "http://127.0.0.1:1";
  const profileDirectory = app.getPath("userData");
  await mkdir(profileDirectory, { recursive: true });
  diagnostics = new Diagnostics(profileDirectory, {
    desktopVersion: app.getVersion(),
    webVersion: require("../package.json").rendererBuild?.webVersion,
  });
  diagnostics.record("main.started");
  addressFile = join(profileDirectory, "server-address");
  appScaling = createAppScaling(join(profileDirectory, "app-scale"));
  store = new DownloadStore(join(profileDirectory, "offline"));
  diagnostics.verbose = store.get("diagnostics-verbose", false) === true;
  const saved = await readServerAddress(addressFile);
  const developmentAddress = process.env.ZENSTREAM_ORCHESTRATOR_URL;
  const initial =
    saved ?? (developmentAddress ? serverUrl(developmentAddress) : null);
  const portFile = join(profileDirectory, "web-port");
  const port = Number(await readFile(portFile, "utf8").catch(() => "0"));
  const preferred =
    Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 0;
  const directory = resolve(
    app.isPackaged
      ? join(process.resourcesPath, "web")
      : process.env.ZENSTREAM_WEB_DIR ||
          join(app.getAppPath(), "..", "zenstream"),
  );
  const development =
    !app.isPackaged && !existsSync(join(directory, "server.js"));
  const startGateway = (fallbackPort) =>
    createGateway(
      () => upstream,
      () => webOrigin,
      () => service?.offline === true || service?.handoverPending === true,
      fallbackPort,
      () => activeWindowKey,
      development,
    );
  gateway = await startGateway(preferred).catch((error) => {
    if (!preferred || error.code !== "EADDRINUSE") throw error;
    return startGateway(0);
  });
  await writeFile(portFile, new URL(gateway.origin).port);

  windowIcon = nativeImage.createFromPath(
    join(directory, "public", "icon.png"),
  );
  if (!windowIcon.isEmpty()) app.dock?.setIcon(windowIcon);
  webOrigin = await startWeb(directory, gateway.origin);
  background = require("./background.cjs").createBackground({
    app,
    Tray,
    Menu,
    icon: windowIcon,
    getWindow: () => window,
  });
  desktopUpdates = projectUpdates({
    store,
    directory: profileDirectory,
    trust: projectUpdateTrust,
    installedVersion: app.getVersion(),
    arch: process.arch,
    diagnose: (failure) => diagnostics?.record("updates.failed", failure),
    install:
      process.platform === "win32" && app.isPackaged
        ? async (installer, envelope) => {
            if (service?.moving || switching || folderPending)
              throw new Error("Wait for storage or server changes to finish.");
            const roots = store.downloadRoots();
            await prepareHandoff({
              profile: profileDirectory, executable: process.execPath, installer, ...envelope,
              roots, locale: app.getLocale(),
              canQuit: () => !service?.moving && !switching && !folderPending &&
                JSON.stringify(store.downloadRoots()) === JSON.stringify(roots),
            });
            app.quit();
          }
        : undefined,
  });
  installBridge();
  await openWindow(initial);
  const updateBoot = process.argv.find((arg) => arg.startsWith("--zenstream-update-start="));
  if (updateBoot) {
    const build = await window.webContents.executeJavaScript("window.zenstreamDesktop?.build", true);
    if (build?.desktopVersion !== app.getVersion()) throw new Error("The updated Desktop renderer could not be verified.");
    await acknowledgeStartup(app, updateBoot.split("=")[1]);
  }
  const { channel, startup, canInstall, status } = desktopUpdates.snapshot();
  if (canInstall) {
    if (startup && status !== "install-failed") void desktopUpdates.check();
  } else if (channel === "stable") {
    require("./updates.cjs").startUpdates(app, { startup });
  }
}

function landingPage() {
  if (!upstream) return "/connect";
  return "/";
}

const TITLE_BAR_HEIGHT = 28;
const TITLE_BAR_COLOR = "#111111";

async function openWindow(address, stageSelection) {
  const previous = window;
  const previousAddress = upstream;
  const previousKey = activeWindowKey;
  const previousService = service;
  const previousTaskbar = taskbarPlayback;
  const bounds = previous?.getNormalBounds();
  const setupWorkArea = !address && screen.getPrimaryDisplay().workAreaSize;
  const partition = address
    ? "persist:zenstream-" +
      createHash("sha256").update(address.href).digest("hex")
    : "zenstream-setup";
  const current = new BrowserWindow({
    width: setupWorkArea ? Math.min(960, setupWorkArea.width) : 1320,
    height: setupWorkArea ? Math.min(700, setupWorkArea.height) : 880,
    ...bounds,
    title: "ZenStream",
    ...(!windowIcon.isEmpty() && { icon: windowIcon }),
    show: false,
    minWidth: 720,
    minHeight: 560,
    backgroundColor: "#080808",
    autoHideMenuBar: true,
    titleBarStyle: "hidden",
    ...(process.platform === "darwin"
      ? { trafficLightPosition: { x: 18, y: 7 } }
      : {
          titleBarOverlay: {
            color: "#00000000",
            symbolColor: "#c7c7c7",
            height: TITLE_BAR_HEIGHT,
          },
        }),
    webPreferences: {
      ...(partition && { partition }),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: join(__dirname, "preload.cjs"),
      additionalArguments: [
        "--zenstream-build=" +
          JSON.stringify({
            ...require("../package.json").rendererBuild,
            desktopVersion: app.getVersion(),
            platform: process.platform,
          }),
      ],
    },
  });
  activeWindowKey = undefined;
  gateway.disconnect();
  service = undefined;
  window = current;
  upstream = address;
  const key = randomUUID();
  activeWindowKey = key;
  try {
    await configureWindow(current, address, key);
    await service?.probe();
    await showWindow(
      current,
      previous,
      gateway.origin + landingPage(),
      stageSelection,
    );
  } catch (error) {
    gateway.disconnect();
    service?.stop();
    if (!current.isDestroyed()) current.destroy();
    window = previous?.isDestroyed() ? undefined : previous;
    upstream = window ? previousAddress : undefined;
    activeWindowKey = window ? previousKey : undefined;
    service = window ? previousService : undefined;
    taskbarPlayback = window ? previousTaskbar : undefined;
    if (!window) previousService?.stop();
    background.transfers(service?.snapshot().entries ?? []);
    throw error;
  }
  previousService?.stop();
  background.playback(null);
  background.transfers(service?.snapshot().entries ?? []);
  service?.start();
}

async function configureWindow(current, address, key) {
  current.on("close", (event) => {
    if (current !== window) return;
    if (service?.moving && !background.preferences().background) {
      event.preventDefault();
      quitAfterMove = true;
      return;
    }
    background.onClose(event);
  });
  current.webContents.on("render-process-gone", (_event, detail) => {
    if (!quitting) diagnostics?.record("renderer.crashed", { reason: detail.reason });
    if (current === window) background.playback(null);
  });
  taskbarPlayback =
    process.platform === "win32" ? createTaskbarPlayback(current) : undefined;
  const contentsId = current.webContents.id;
  installPictureInPicture(current, gateway.origin, (event, data) => {
    diagnostics?.record(event, data, { interval: 1000 });
  });
  appScaling.attach(current.webContents);
  const syncFullscreen = () => {
    current.webContents.send("window:fullscreen", current.isFullScreen());
  };
  current.on("enter-full-screen", syncFullscreen);
  current.on("leave-full-screen", syncFullscreen);
  current.webContents.on("dom-ready", () => {
    syncFullscreen();
    void current.webContents
      .insertCSS(`:root { --zenstream-window-color: ${TITLE_BAR_COLOR}; }`)
      .catch(() => undefined);
  });
  current.webContents.on("will-navigate", (event, destination) => {
    const url = new URL(destination);
    if (
      url.origin !== gateway.origin ||
      /^\/(api|socket\.io)(\/|$)/.test(url.pathname)
    )
      event.preventDefault();
  });
  const browserSession = current.webContents.session;
  handoverWindowId = undefined;
  if (address) {
    const openBackup = async (name) => electronSession.fromPartition(name);
    await recoverCookies({ store, upstream: address.href, origin: gateway.origin, primary: browserSession, openBackup });
    if (pendingAcknowledgement(store, address.href)) handoverWindowId = current.webContents.id;
    void cleanupBackups({ store, upstream: address.href, primary: browserSession, openBackup }).catch(() => {});
  }
  browserSession.webRequest.onBeforeSendHeaders(
    { urls: ["http://127.0.0.1/*", "ws://127.0.0.1/*"] },
    (details, done) => {
      const url = new URL(details.url);
      const loopback =
        url.origin === gateway.origin ||
        url.origin === gateway.origin.replace("http:", "ws:");
      if (
        loopback &&
        details.webContentsId === contentsId &&
        /^\/(api|socket\.io)(\/|$)/.test(url.pathname)
      ) {
        done({
          requestHeaders: { ...details.requestHeaders, [windowHeader]: key },
        });
      } else {
        done({});
      }
    },
  );
  if (!mediaSessions.has(browserSession)) {
    browserSession.protocol.handle("zenstream-local", (request) =>
      service &&
      window &&
      !window.isDestroyed() &&
      window.webContents.session === browserSession
        ? service.local(request)
        : new Response(null, { status: 404 }),
    );
    mediaSessions.add(browserSession);
  }
  if (address) {
    service = new DesktopDownloads({
      upstream: address,
      origin: gateway.origin,
      cookies: browserSession.cookies,
      store,
      diagnostics,
      onOffline: () => {
        if (window === current) gateway.disconnect();
      },
      changed: (snapshot) => {
        if (!current.isDestroyed() && window === current) {
          background.transfers(snapshot.entries);
          current.webContents.send("downloads:change", snapshot);
        }
      },
      inventoryUnavailable: (_error, detail) => {
        if (!current.isDestroyed() && window === current)
          current.webContents.send("downloads:inventory-error", detail);
      },
    });
  }
}

if (process.env.ZENSTREAM_DESKTOP_USER_DATA)
  app.setPath("userData", resolve(process.env.ZENSTREAM_DESKTOP_USER_DATA));
else if (process.platform === "win32" && app.isPackaged)
  app.setPath("userData", join(app.getPath("appData"), "zenstream-desktop"));
if (process.platform === "win32")
  app.setAppUserModelId("space.amai.zenstream.desktop");
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => {
    background?.show();
  });
  app
    .whenReady()
    .then(async () => {
      if (process.platform === "win32" && app.isPackaged && await resumeOnLaunch(app)) return;
      await launch();
    })
    .catch((error) => {
      diagnostics?.record("main.start-failed", { code: errorCode(error) });
      dialog.showErrorBox("Could not start ZenStream", error.message);
      app.quit();
    });
}
app.on("window-all-closed", () => app.quit());
process.on("uncaughtExceptionMonitor", (error) => diagnostics?.crash(error));
app.on("child-process-gone", (_event, detail) => {
  if (!quitting) diagnostics?.record("child.exited", { reason: detail.reason }, { interval: 1000 });
});
app.on("before-quit", (event) => {
  if (service?.moving) {
    event.preventDefault();
    quitAfterMove = true;
    return;
  }
  if (diagnostics && !diagnosticsDrained) {
    event.preventDefault();
    if (!quitting) {
      quitting = true;
      diagnostics.record("main.quitting");
      void Promise.race([diagnostics.queue, wait(250)]).finally(() => {
        diagnosticsDrained = true;
        app.quit();
      });
    }
    return;
  }
  // The bundled Web server runs from the installed executable. Wait for its
  // exit before allowing the updater to exchange the installation directory.
  if (web && web.exitCode === null && web.signalCode === null && !webShutdownRequested) {
    event.preventDefault();
    webShutdownRequested = true;
    const exited = new Promise((done) => {
      web.once("exit", done);
      web.once("error", done);
    });
    web.kill();
    void Promise.race([exited, wait(5000, undefined, { ref: false })]).finally(() => app.quit());
    return;
  }
  background?.dispose();
  service?.stop();
  web?.kill();
  gateway?.close();
});
