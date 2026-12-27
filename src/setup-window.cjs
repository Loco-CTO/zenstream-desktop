const { spawn } = require("node:child_process");
const { readFile, readdir, realpath } = require("node:fs/promises");
const { basename, dirname, join, relative, resolve, sep, isAbsolute } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createUpdateWindow } = require("./update-window.cjs");
const { setupRegistrations, verifyPublisher } = require("./update-windows.cjs");
const ownership = require("./update-ownership.cjs");
const { signedSetup, rendererBuild } = require("../package.json");

function overlap(a, b) {
  const contains = (root, other) => {
    const path = relative(root, other);
    return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
  };
  return contains(a, b) || contains(b, a);
}

async function canonical(directory) {
  try { return await realpath(directory); }
  catch (error) {
    if (error.code !== "ENOENT" || dirname(directory) === directory) throw error;
    return join(await canonical(dirname(directory)), basename(directory));
  }
}

function profileRoots(profile) {
  const result = [profile];
  let db;
  try {
    db = new DatabaseSync(join(profile, "offline", "downloads.sqlite"), { readOnly: true });
  } catch (error) {
    if (error.code !== "ERR_SQLITE_ERROR" || error.errcode !== 14) throw error;
    return result;
  }
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key='download-storage'").get();
    if (row) result.push(JSON.parse(row.value)?.folder);
    for (const { data } of db.prepare("SELECT data FROM downloads").iterate()) result.push(JSON.parse(data).root);
    return [...new Set(result.filter(Boolean))];
  } finally { db.close(); }
}

async function installWithEngine(engine, scope, directory) {
  await new Promise((done, fail) => {
    // NSIS requires an unquoted /D argument at the end, including when it contains spaces.
    const child = spawn(engine, ["/S", scope === "HKLM" ? "/allusers" : "/currentuser", `/D=${directory}`], {
      cwd: dirname(engine), windowsVerbatimArguments: true, stdio: "ignore", windowsHide: true,
    });
    child.once("error", fail);
    child.once("exit", (code) => code === 0 ? done() : fail(new Error("Windows installation failed.")));
  });
}

async function setupWindow(app, engine) {
  if (!app.isPackaged || process.platform !== "win32" || !isAbsolute(engine ?? "") ||
      basename(process.execPath) !== "ZenStreamSetupUI.exe") throw new Error("Invalid Setup entrypoint.");
  const profile = join(app.getPath("appData"), "zenstream-desktop");
  app.setPath("userData", join(app.getPath("temp"), "zenstream-setup-ui"));
  if (!app.requestSingleInstanceLock()) return app.exit(2);
  await app.whenReady();
  const registrations = await setupRegistrations();
  const existing = registrations[0];
  const defaultDirectory = join(process.env.LOCALAPPDATA, "Programs", "ZenStream");
  const systemDirectory = join(process.env.ProgramFiles, "ZenStream");
  let directory = existing?.directory ?? defaultDirectory;
  let status = registrations.length > 1 ? "setup-error" : "setup-welcome";
  let error = registrations.length > 1 ? "duplicate" : undefined;
  let view;
  const snapshot = () => ({ status, error, setup: true, existing: Boolean(existing),
    directory, available: app.getVersion(), scope: existing?.scope ?? "HKCU", defaultDirectory, systemDirectory });
  const transition = (next) => { status = next; view.notify(snapshot()); return snapshot(); };
  const actions = {
    snapshot,
    configureSetup() {
      if (status === "setup-welcome") return transition("setup-options");
      return snapshot();
    },
    async installSetup(options) {
      if (status !== "setup-options" || !options || typeof options.directory !== "string" ||
          !["HKCU", "HKLM"].includes(options.scope)) return snapshot();
      const selectedScope = existing?.scope ?? options.scope;
      const destination = existing?.directory ?? options.directory.trim();
      error = undefined;
      transition("setup-checking");
      const lock = ownership.ownershipFile(profile);
      const ownerId = `setup-${process.pid}`;
      let reserved = false;
      try {
        const previous = await ownership.owner(lock);
        const previousPid = ownership.setupOwner(previous);
        if (previousPid && !ownership.alive(previousPid)) await ownership.release(lock, previous);
        await ownership.reserve(lock, ownerId).catch((cause) => {
          if (cause.code === "EEXIST") cause.reason = "busy";
          throw cause;
        });
        reserved = true;
        if (!/^[A-Za-z]:\\[^\\]/.test(destination) || /["<>|?*\r\n]/.test(destination) ||
            destination.includes(":", 2) || destination.length > 180) throw Object.assign(new Error("Invalid destination."), { reason: "destination" });
        directory = await canonical(resolve(destination));
        if (directory === dirname(directory)) throw Object.assign(new Error("Cannot use the drive root."), { reason: "destination" });
        if (overlap(directory, await canonical(process.env.SystemRoot)) ||
            overlap(directory, await canonical(dirname(process.execPath)))) {
          throw Object.assign(new Error("Cannot use a Windows or Setup folder."), { reason: "destination" });
        }
        for (const root of profileRoots(profile)) {
          if (overlap(directory, await canonical(root))) {
            throw Object.assign(new Error("Destination intersects user data."), { reason: "data" });
          }
        }
        if (!existing) {
          const entries = await readdir(directory).catch((cause) => { if (cause.code === "ENOENT") return []; throw cause; });
          if (entries.length) throw Object.assign(new Error("The destination is not empty."), { reason: "destination" });
        }
        if (JSON.stringify(await setupRegistrations()) !== JSON.stringify(registrations)) {
          throw new Error("The Windows installation changed while Setup was open.");
        }
        if (signedSetup) await verifyPublisher(process.execPath, engine);
        transition("setup-installing");
        await installWithEngine(engine, selectedScope, directory);
        transition("setup-verifying");
        const registered = (await setupRegistrations()).find((entry) => entry.scope === selectedScope);
        if (!registered || (await canonical(registered.directory)).toLowerCase() !== directory.toLowerCase()) {
          throw new Error("Windows did not register the expected destination.");
        }
        const build = JSON.parse(await readFile(join(directory, "resources", "renderer-build.json"), "utf8"));
        if (build.desktopVersion !== app.getVersion() || build.desktopSha !== rendererBuild?.desktopSha ||
            build.webSha !== rendererBuild?.webSha) throw new Error("Setup installed an unexpected build.");
        if (signedSetup) await verifyPublisher(process.execPath, join(directory, "ZenStream.exe"));
        await ownership.release(lock, ownerId);
        reserved = false;
        return transition("setup-complete");
      } catch (cause) {
        console.error("Desktop Setup:", cause.message);
        error = cause.reason ?? "installation";
        return transition("setup-options");
      } finally {
        if (reserved) await ownership.release(lock, ownerId);
      }
    },
    async finishSetup(launch) {
      if (status !== "setup-complete") return snapshot();
      if (launch === true) {
        await new Promise((done, fail) => {
          const child = spawn(join(directory, "ZenStream.exe"), [], { cwd: directory, detached: true, stdio: "ignore" });
          child.once("error", fail);
          child.once("spawn", () => { child.unref(); done(); });
        });
      }
      app.quit();
      return snapshot();
    },
  };
  view = createUpdateWindow({ locale: app.getLocale(), icon: join(process.resourcesPath, "update-ui", "icon.png"), actions, setup: true });
  view.window.on("close", (event) => {
    if (["setup-checking", "setup-installing", "setup-verifying"].includes(status)) event.preventDefault();
  });
  view.window.once("closed", () => app.exit(status === "setup-complete" ? 0 : 2));
  await view.ready;
}

module.exports = { setupWindow };
