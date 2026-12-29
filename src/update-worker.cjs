const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { mkdir, readFile } = require("node:fs/promises");
// Electron's normal fs API treats app.asar as a mounted archive. An updater
// has to copy the original archive bytes to preserve the executable's seal.
const { cp } = process.versions.electron
  ? require("original-fs").promises
  : require("node:fs/promises");
const { basename, dirname, join, resolve } = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");
const { createUpdateWindow } = require("./update-window.cjs");
const { replacement, writeRecord } = require("./update-replacement.cjs");
const ownership = require("./update-ownership.cjs");
const windows = require("./update-windows.cjs");
const trust = require("./update-trust.cjs");
const { verifyUpdateManifest, verifyInstallerFile } = require("./update-verification.cjs");
const { copyWorker, verifyTree } = require("./update-integrity.cjs");
const { stageCandidate } = require("./update-staging.cjs");
const { extractInstaller } = require("./update-extract.cjs");
const { updateFailure } = require("./update-errors.cjs");
const { readInstalledPolicy } = require("./update-installed-policy.cjs");

const name = "Updater.exe";
const idPattern = /^[a-f0-9]{32}$/;
const updates = (profile) => join(profile, "updates");
const read = async (path) => JSON.parse(await readFile(path, "utf8"));
const optional = async (path) => read(path).catch((error) => {
  if (error.code === "ENOENT") return null;
  throw error;
});

async function until(check, timeout, message) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await wait(150);
  }
  throw new Error(message);
}

async function start(executable, args, options) {
  const child = spawn(executable, args, options);
  await new Promise((done, fail) => {
    child.once("spawn", done);
    child.once("error", fail);
  });
  return child;
}

async function prepareHandoff({ profile, executable, installer, manifestBytes, signature, expected, roots, locale, canQuit }) {
  const descriptor = verifyUpdateManifest(manifestBytes, signature, trust, expected);
  const installation = dirname(executable);
  if (await windows.installedVersion(installation) !== expected.installedVersion) {
    throw new Error("The installed version could not be confirmed in Windows.");
  }
  const signedInstallation = require("../package.json").signedSetup;
  windows.publisherPolicy(signedInstallation, descriptor);
  if (descriptor.publisherRequired) await windows.verifyPublisher(signedInstallation ? executable : installer, installer);
  const area = updates(profile);
  await mkdir(area, { recursive: true });
  const active = ownership.ownershipFile(profile);
  const id = randomBytes(16).toString("hex");
  await ownership.reserve(active, id);
  const directory = join(area, id);
  const worker = join(directory, "runtime", name);
  let recoveryArmed = false;
  let operation = "verify-installer";
  try {
    await mkdir(directory);
    const packages = join(directory, "package");
    await mkdir(packages);
    const localInstaller = join(packages, descriptor.name);
    await cp(installer, localInstaller, { errorOnExist: true });
    await verifyInstallerFile(localInstaller, descriptor);
    operation = "extract-application";
    const payload = await extractInstaller(localInstaller);
    operation = "verify-payload";
    await verifyTree(payload, descriptor.payloadSha512);
    if (descriptor.publisherRequired) await windows.verifyPublisher(localInstaller, join(payload, "ZenStream.exe"));
    operation = "verify-worker";
    await copyWorker(payload, dirname(worker));
    await verifyTree(dirname(worker), descriptor.workerSha512);
    operation = "handoff";
    await writeRecord(join(directory, "handoff.json"), {
      pid: process.pid, installation, executable: basename(executable), roots, locale,
      expected, manifest: manifestBytes.toString("base64"), signature: signature.toString("base64"),
    });
    const child = await start(worker, [`--zenstream-update-worker=${id}`], {
      cwd: dirname(worker), detached: true, stdio: "ignore",
    });
    child.unref();
    await until(async () => {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error("The update window exited early.");
      const state = await optional(join(directory, "worker.json"));
      if (state?.status === "failed") throw Object.assign(new Error("The update package could not be prepared."), { updateFailure: state });
      return state?.status === "ready";
    }, 240000, "The independent updater did not become ready.");
    if (!canQuit()) throw new Error("Desktop storage changed while the update was being prepared.");
    await windows.armRecovery(worker, id, descriptor.workerSha512);
    recoveryArmed = true;
    await writeRecord(join(directory, "continue.json"), { install: true });
  } catch (error) {
    await writeRecord(join(directory, "continue.json"), { install: false }).catch(() => console.error("Desktop update cancellation could not be saved."));
    if (recoveryArmed) await windows.disarmRecovery(id).catch(() => console.error("Desktop recovery disarm failed."));
    await ownership.release(active, id);
    error.updateFailure = updateFailure(operation, error);
    throw error;
  }
}

function workerLocation(profile, id) {
  if (!idPattern.test(id ?? "")) throw new Error("Invalid update ID.");
  return join(updates(profile), id);
}

async function resumeOnLaunch(app) {
  const profile = process.env.ZENSTREAM_DESKTOP_USER_DATA
    ? resolve(process.env.ZENSTREAM_DESKTOP_USER_DATA)
    : join(app.getPath("appData"), "zenstream-desktop");
  const active = ownership.ownershipFile(profile);
  const id = await ownership.owner(active);
  if (!id) return false;
  const setupPid = ownership.setupOwner(id);
  if (setupPid) {
    if (!ownership.alive(setupPid)) {
      await ownership.release(active, id);
      return false;
    }
    app.quit();
    return true;
  }
  const directory = workerLocation(profile, id);
  const phase = await optional(join(directory, "replacement.json"));
  const command = await optional(join(directory, "continue.json"));
  if (phase?.phase === "verified" || phase?.phase === "restored") return false;
  if (phase?.phase === "verifying" && process.argv.includes(`--zenstream-update-start=${id}`)) return false;
  const task = await optional(join(directory, "handoff.json"));
  if (!command?.install && !phase) {
    if (!task || !ownership.alive(task.pid)) {
      await windows.disarmRecovery(id).catch(() => console.error("Desktop recovery disarm failed."));
      await ownership.release(active, id);
    }
    return false;
  }
  const descriptor = verifyUpdateManifest(Buffer.from(task.manifest, "base64"),
    Buffer.from(task.signature, "base64"), trust, { ...task.expected, now: phase ? 0 : Date.now() });
  if (![task.expected.installedVersion, descriptor.version].includes(app.getVersion())) {
    throw new Error("The update recovery version does not match.");
  }
  await windows.validateInstallation(task.installation);
  const helper = join(directory, "runtime", name);
  await verifyTree(dirname(helper), descriptor.workerSha512);
  const child = await start(helper, [`--zenstream-update-worker=${id}`], {
    cwd: dirname(helper), detached: true, stdio: "ignore",
  });
  child.unref();
  app.quit();
  return true;
}

async function acknowledgeStartup(app, id) {
  const profile = app.getPath("userData");
  const directory = workerLocation(profile, id);
  if ((await readFile(join(updates(profile), "active"), "utf8")) !== id) return;
  const task = await read(join(directory, "handoff.json"));
  if (resolve(process.execPath).toLowerCase() !== join(task.installation, task.executable).toLowerCase() ||
      app.getVersion() !== task.expected.version) return;
  await writeRecord(join(directory, "started.json"), { version: app.getVersion(), pid: process.pid });
}

async function worker(app, id) {
  if (!app.isPackaged || process.platform !== "win32" || !idPattern.test(id ?? "")) throw new Error("Invalid updater context.");
  const runtime = dirname(process.execPath);
  const directory = dirname(runtime);
  const profile = dirname(dirname(directory));
  if (basename(process.execPath) !== name || basename(runtime) !== "runtime" ||
      resolve(directory) !== workerLocation(profile, id)) {
    throw new Error("Invalid updater location.");
  }
  // Configure the separate worker profile before any asynchronous work lets
  // Electron initialize Chromium's storage and debugger in the app profile.
  app.setPath("userData", directory);
  if (!app.requestSingleInstanceLock()) return app.quit();
  const active = join(updates(profile), "active");
  if ((await readFile(active, "utf8")) !== id) return app.quit();
  let task;
  let descriptor;
  try {
    task = await read(join(directory, "handoff.json"));
    if (task.executable !== "ZenStream.exe") throw new Error("Invalid update executable.");
    const journal = await optional(join(directory, "replacement.json"));
    descriptor = verifyUpdateManifest(Buffer.from(task.manifest, "base64"),
      Buffer.from(task.signature, "base64"), trust, { ...task.expected, now: journal ? 0 : Date.now() });
    await verifyTree(runtime, descriptor.workerSha512);
    await windows.validateInstallation(task.installation);
  } catch (error) {
    await writeRecord(join(directory, "worker.json"), { status: "failed", ...updateFailure("verify-worker", error) })
      .catch(() => console.error("Desktop update diagnostic could not be saved."));
    throw error;
  }
  await app.whenReady();
  let status = "preparing";
  let failureReason;
  const snapshot = () => ({ status, error: failureReason, available: task.expected.version,
    installedVersion: task.expected.installedVersion, channel: task.expected.channel });
  const view = createUpdateWindow({
    icon: join(process.resourcesPath, "update-ui", "icon.png"), locale: task.locale,
    actions: { snapshot },
  });
  await view.ready;
  const transition = (phase) => { status = phase; view.notify(snapshot()); };
  const locked = () => !["complete", "restored", "failed"].includes(status);
  view.window.on("close", (event) => { if (locked()) event.preventDefault(); });
  view.window.once("closed", () => app.quit());
  const launch = (args) => start(join(task.installation, task.executable), args, {
    cwd: task.installation,
    env: { ...process.env, ZENSTREAM_DESKTOP_USER_DATA: profile },
    detached: true, stdio: "ignore",
  });
  let attempt;
  let restarted;
  let safeToClear = false;
  let operation = "validate-install-location";
  try {
    attempt = await replacement({ installation: task.installation, transaction: directory, id,
      protectedPaths: [profile, ...task.roots], onStep: (step) => { operation = step; } });
    const prior = await attempt.phase();
    if (prior === "verified" || prior === "restored") {
      await windows.setVersion(prior === "verified" ? task.expected.version : task.expected.installedVersion);
      safeToClear = true;
      transition(prior === "verified" ? "complete" : "restored");
      return;
    }
    if (prior) {
      transition("restoring");
      await attempt.restore();
      await windows.setVersion(task.expected.installedVersion);
      await launch([]).then((child) => child.unref());
      safeToClear = true;
      transition("restored");
      return;
    }
    operation = "verify-manifest";
    if (await windows.installedVersion(task.installation) !== task.expected.installedVersion) {
      throw new Error("The installed version could not be confirmed in Windows.");
    }
    const packages = join(directory, "package");
    const installer = join(packages, descriptor.name);
    const signedInstallation = await readInstalledPolicy(task.installation, directory);
    windows.publisherPolicy(signedInstallation, descriptor);
    operation = "verify-installer";
    await verifyInstallerFile(installer, descriptor);
    if (descriptor.publisherRequired) {
      await windows.verifyPublisher(signedInstallation ? join(task.installation, task.executable) : installer, installer);
    }
    const previousStage = await optional(join(directory, "worker.json"));
    const payload = join(packages, "app-payload");
    operation = "verify-payload";
    await verifyTree(payload, descriptor.payloadSha512);
    const build = await read(join(payload, "resources", "renderer-build.json"));
    if (build.desktopVersion !== descriptor.version || build.webVersion !== descriptor.webVersion ||
        build.webSha !== descriptor.webCommit) throw new Error("Extracted version does not match the signed package.");
    if (descriptor.publisherRequired) await windows.verifyPublisher(installer, join(payload, task.executable));
    operation = "stage-application-binaries";
    await stageCandidate({ payload, candidate: attempt.candidate, digest: descriptor.payloadSha512,
      alreadyStaged: previousStage?.status === "ready" });
    transition("waiting");
    await writeRecord(join(directory, "worker.json"), { status: "ready" });
    operation = "wait-for-desktop-exit";
    await until(async () => {
      const command = await optional(join(directory, "continue.json"));
      if (command?.install === false) throw new Error("Application cancelled the update handoff.");
      return command?.install === true && (await ownership.owner(active)) === id && !ownership.alive(task.pid);
    }, 45000, "Desktop did not close for the update.");
    transition("installing");
    await attempt.replace();
    operation = "verify-installed";
    await verifyTree(task.installation, descriptor.payloadSha512);
    transition("restarting");
    operation = "start-replacement";
    restarted = await launch([`--zenstream-update-start=${id}`]);
    await until(async () => {
      if (restarted.exitCode !== null || restarted.signalCode !== null) throw new Error("The updated app exited during startup.");
      const receipt = await optional(join(directory, "started.json"));
      return receipt?.pid === restarted.pid && receipt?.version === descriptor.version;
    }, 45000, "The updated app did not acknowledge startup.");
    transition("verifying");
    operation = "confirm-registration";
    await windows.setVersion(descriptor.version);
    await attempt.confirm();
    restarted.unref();
    safeToClear = true;
    transition("complete");
  } catch (error) {
    const failure = updateFailure(operation, error);
    failureReason = failure.reason;
    await writeRecord(join(directory, "worker.json"), { status: "failed", ...failure })
      .catch(() => console.error("Desktop update diagnostic could not be saved."));
    const phase = await attempt?.phase().catch(() => "unknown");
    if (phase && phase !== "verified") {
      transition("restoring");
      try {
        if (restarted && restarted.exitCode === null && restarted.signalCode === null) {
          await windows.stopStartedApplication(restarted);
          await until(() => restarted.exitCode !== null || restarted.signalCode !== null,
            12000, "Updated app could not be stopped for recovery.");
        }
        await attempt.restore();
        await windows.setVersion(task.expected.installedVersion);
        await launch([]).then((child) => child.unref());
        safeToClear = true;
        transition("restored");
      } catch (restoreError) {
        const failure = updateFailure("restore", restoreError);
        failureReason = failure.reason;
        await writeRecord(join(directory, "worker.json"), { status: "failed", ...failure }).catch(() => console.error("Desktop recovery diagnostic could not be saved."));
        transition("failed");
      }
    } else {
      safeToClear = !phase || phase === "verified";
      transition("failed");
    }
    console.error("Desktop update:", JSON.stringify(failure));
  } finally {
    const handedOff = (await optional(join(directory, "continue.json")))?.install === true;
    if (handedOff && safeToClear && (await ownership.owner(active)) === id) {
      await windows.disarmRecovery(id).catch(() => console.error("Desktop recovery disarm failed."));
      await ownership.release(active, id);
    }
    // The restarted renderer has acknowledged startup and registration is
    // committed. Closing here keeps the updater from covering the app.
    if (status === "complete") view.window.close();
  }
}

module.exports = { prepareHandoff, acknowledgeStartup, resumeOnLaunch, worker };
