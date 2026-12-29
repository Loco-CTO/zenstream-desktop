const assert = require("node:assert/strict");
const { execFile, spawn } = require("node:child_process");
const { createHash, generateKeyPairSync, randomBytes } = require("node:crypto");
const { createReadStream, createWriteStream } = require("node:fs");
const { mkdir, readFile, readdir, rm, stat, writeFile } = require("node:fs/promises");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { finished } = require("node:stream/promises");
const { promisify } = require("node:util");
const { tmpdir } = require("node:os");
const { dirname, join, resolve } = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");

const baseline = "1.13.0-rc.5";
const target = "1.13.0-rc.6";
const manifestName = `ZenStream-Update-${target}-x64.json`;
const installerName = `ZenStream-Setup-${target}-x64.exe`;
const releasePath = `/Loco-CTO/zenstream-desktop/releases/download/v${target}/`;
const releaseUrl = `https://github.com${releasePath}`;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
let stage = "initializing";
function progress(name) {
  stage = name;
  console.log(`Desktop qualification: ${name}`);
}

async function stopQualificationProcess(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const taskkill = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
  try {
    await promisify(execFile)(taskkill, ["/PID", String(child.pid), "/T", "/F"], {
      timeout: 10000, windowsHide: true,
    });
  } catch {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
  child.unref();
}

async function requireEventually(probe, description, milliseconds = 45000) {
  const deadline = Date.now() + milliseconds;
  let error;
  while (Date.now() < deadline) {
    try {
      const result = await probe();
      if (result) return result;
    } catch (failure) { error = failure; }
    await wait(120);
  }
  throw new Error(`Timed out waiting for ${description}`, { cause: error });
}

function command(url, method, params = {}) {
  return new Promise((complete, fail) => {
    const connection = new WebSocket(url);
    const timer = setTimeout(() => finish(new Error(`CDP ${method} timed out`)), 2500);
    function finish(error, result) {
      clearTimeout(timer);
      connection.close();
      if (error) fail(error);
      else complete(result);
    }
    connection.addEventListener("open", () => connection.send(JSON.stringify({ id: 1, method, params })));
    connection.addEventListener("error", () => finish(new Error(`CDP ${method} connection failed`)));
    connection.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== 1) return;
      finish(message.error ? new Error(message.error.message) : null, message.result);
    });
  });
}

async function targets(profile) {
  const port = Number.parseInt(await readFile(join(profile, "DevToolsActivePort"), "utf8"), 10);
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(600) });
  return response.json();
}

async function evaluate(page, expression) {
  const value = await command(page.webSocketDebuggerUrl, "Runtime.evaluate", {
    expression, awaitPromise: true, returnByValue: true,
  });
  if (value.exceptionDetails) throw new Error(value.exceptionDetails.exception?.description ?? "Update action failed");
  return value.result.value;
}

const findPage = async (profile, filter) => (await targets(profile)).find(filter);
const appPage = (profile) => findPage(profile, (page) => page.type === "page" && page.url.startsWith("http://127.0.0.1:"));
const updatePage = (profile) => findPage(profile, (page) => page.type === "page" && page.url.includes("/update-ui/index.html"));

async function screenshot(page, evidence, name) {
  const image = await command(page.webSocketDebuggerUrl, "Page.captureScreenshot", { format: "png" });
  const bytes = Buffer.from(image.data, "base64");
  assert.ok(bytes.length > 1000, `Invalid ${name} screenshot`);
  await writeFile(join(evidence, name + ".png"), bytes);
}

function press(button) {
  return `(() => { const button = [...document.querySelectorAll('button')].find((item) => !item.hidden && !item.disabled && item.innerText === ${JSON.stringify(button)}); if (!button) return false; button.click(); return true; })()`;
}

async function testSetup(installer, destination, evidence) {
  const profile = join(tmpdir(), "zenstream-setup-ui");
  const launchedProfile = join(dirname(destination), "setup-launched-profile");
  await rm(join(profile, "DevToolsActivePort"), { force: true });
  const child = spawn(installer, [], {
    cwd: dirname(installer),
    env: { ...process.env, ZENSTREAM_DESKTOP_USER_DATA: launchedProfile,
      ZENSTREAM_QUALIFICATION_FEED: "http://127.0.0.1:1" },
    stdio: "inherit",
  });
  let page;
  try {
    page = await requireEventually(() => updatePage(profile), "custom packaged Setup window", 90000);
    const renderedPhase = () => evaluate(page, "document.querySelector('h1')?.textContent && window.updateUI?.snapshot().then(state => state.status)");
    await requireEventually(async () => await renderedPhase() === "setup-welcome", "Setup welcome");
    await screenshot(page, evidence, "setup-01-welcome");
    const primary = "(() => { const button = document.querySelector('#primary'); if (!button || button.hidden || button.disabled) return false; button.click(); return true; })()";
    await requireEventually(() => evaluate(page, primary), "Setup Continue control");
    await requireEventually(async () => await renderedPhase() === "setup-options", "Setup options");
    await evaluate(page, `document.getElementById('directory').value = ${JSON.stringify(destination)}`);
    await screenshot(page, evidence, "setup-02-options");
    assert.equal(await evaluate(page, primary), true);
    const captured = new Set();
    const phases = new Map([
      ["setup-installing", "setup-03-installing"],
      ["setup-verifying", "setup-04-verifying"],
      ["setup-complete", "setup-05-complete"],
    ]);
    await requireEventually(async () => {
      const stage = await renderedPhase();
      if (stage === "setup-options") {
        const error = await evaluate(page, "document.getElementById('setup-error').textContent");
        if (error) {
          await screenshot(page, evidence, "setup-error");
          throw new Error(error);
        }
      }
      if (phases.has(stage) && !captured.has(stage)) {
        await screenshot(page, evidence, phases.get(stage));
        captured.add(stage);
      }
      return stage === "setup-complete";
    }, "custom Setup completion", 120000);
    assert.ok(captured.has("setup-installing"), "The packaged Setup installation screen was not captured.");
    await evaluate(page, "document.getElementById('launch').checked = true");
    const finishedAt = Date.now();
    assert.equal(await evaluate(page, primary), true);
    const [setupExitMs, { app: launched, rendererReadyMs }] = await Promise.all([
      requireEventually(() => child.exitCode !== null || child.signalCode !== null, "Setup exit", 60000)
        .then(() => { assert.equal(child.exitCode, 0); return Date.now() - finishedAt; }),
      requireEventually(async () => {
        const app = await appPage(launchedProfile);
        return app && (await evaluate(app, "window.zenstreamDesktop?.build?.desktopVersion")) === target && app;
      }, "Desktop launched after Setup finishes", 90000)
        .then((app) => ({ app, rendererReadyMs: Date.now() - finishedAt })),
    ]);
    await screenshot(launched, evidence, "setup-06-launched-app");
    await writeFile(join(evidence, "setup-finish-timing.json"), JSON.stringify({
      setupExitMs, rendererReadyMs,
    }, null, 2));
  } catch (error) {
    if (page) {
      await screenshot(page, evidence, "setup-last-observed").catch(() => {});
      const state = await evaluate(page, "({ title: document.querySelector('h1')?.textContent, locale: document.documentElement.lang, hasBridge: !!window.updateUI })").catch(() => null);
      await writeFile(join(evidence, "setup-last-state.json"), JSON.stringify(state, null, 2));
      console.error("Last custom Setup state:", state);
    }
    throw error;
  } finally {
    const launched = await appPage(launchedProfile).catch(() => null);
    if (launched) await command(launched.webSocketDebuggerUrl, "Browser.close").catch(() => {});
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

async function startFeed(directory, manifest) {
  const files = new Set([manifestName, manifestName + ".sig", installerName]);
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://127.0.0.1");
      if (url.pathname.endsWith("/branches/preview")) {
        response.setHeader("content-type", "application/json");
        return response.end(JSON.stringify({ commit: { sha: manifest.webCommit } }));
      }
      if (url.pathname.endsWith("/releases")) {
        response.setHeader("content-type", "application/json");
        return response.end(JSON.stringify([{ tag_name: `v${target}`, prerelease: true, draft: false,
          assets: [...files].map((name) => ({ name, browser_download_url: releaseUrl + name })),
        }]));
      }
      const name = url.pathname.slice(releasePath.length);
      if (!url.pathname.startsWith(releasePath) || !files.has(name)) {
        response.writeHead(404).end();
        return;
      }
      const path = join(directory, name);
      response.setHeader("content-length", (await stat(path)).size);
      response.setHeader("content-type", "application/octet-stream");
      for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
        if (response.destroyed) break;
        if (!response.write(chunk)) await once(response, "drain");
        if (name === installerName) await wait(35);
      }
      response.end();
    } catch {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

async function testUpgrade(executable, profile, directory, evidence) {
  progress("seed profile");
  const { DownloadStore } = require("../src/store.cjs");
  const userFiles = join(profile, "qualification-downloads");
  await mkdir(userFiles, { recursive: true });
  const file = join(userFiles, "saved-media.bin");
  const source = randomBytes(16384);
  await writeFile(file, source);
  const db = new DownloadStore(join(profile, "offline"));
  const storage = { folder: userFiles, quality: "original" };
  db.set("download-storage", storage);
  db.set("qualification-setting", "preserve this value");
  db.set("desktop-update-preferences", { channel: "preview", startup: false });
  db.db.close();

  const manifest = JSON.parse(await readFile(join(directory, manifestName), "utf8"));
  assert.equal(manifest.installer.layout, "staged-nsis-v2");
  const server = await startFeed(directory, manifest);
  const trace = createWriteStream(join(evidence, "baseline-runtime.log"));
  const controlPort = server.address().port;
  const previous = spawn(executable, [], {
    cwd: dirname(executable),
    env: { ...process.env, ZENSTREAM_DESKTOP_USER_DATA: profile,
      ZENSTREAM_ORCHESTRATOR_URL: "", ZENSTREAM_QUALIFICATION_FEED: `http://127.0.0.1:${controlPort}`,
      ZENSTREAM_QUALIFICATION_EVIDENCE: evidence },
    stdio: ["ignore", "pipe", "pipe"],
  });
  previous.stderr.pipe(trace, { end: false });
  previous.stdout.pipe(trace, { end: false });

  const observed = new Set();
  let workerProfile;
  try {
    await new Promise((done, fail) => {
      previous.once("spawn", done);
      previous.once("error", fail);
    });
    progress("start baseline");
    const main = await requireEventually(async () => {
      const page = await appPage(profile);
      return page && (await evaluate(page, "window.zenstreamDesktop?.build?.desktopVersion")) === baseline && page;
    }, "installed RC5-versioned renderer");
    assert.equal((await evaluate(main, "window.zenstreamDesktop.updatePreferences.check()")).status, "available");
    progress("download update");
    await evaluate(main, "window.zenstreamDesktop.updatePreferences.download()");
    const form = await requireEventually(() => updatePage(profile), "native download window");
    await requireEventually(() => evaluate(form, "document.querySelector('h1')?.textContent === 'Download update'"), "download options rendering");
    await screenshot(form, evidence, "01-download-options");
    await requireEventually(() => evaluate(form, press("Download")), "download control");
    await requireEventually(async () => await evaluate(form, "document.querySelector('h1')?.textContent === 'Downloading update' && document.querySelector('progress').value > 0"), "measured download progress");
    await screenshot(form, evidence, "02-downloading");
    await requireEventually(async () => await evaluate(form, "document.querySelector('h1')?.textContent === 'Update ready to install'"), "verified download", 90000);
    await screenshot(form, evidence, "03-verified-download");
    progress("install update and capture phases");
    await requireEventually(() => evaluate(form, press("Install and restart")), "the real install control");

    const workerFolders = join(profile, "updates");
    const id = await requireEventually(async () => {
      const entries = await readdir(workerFolders);
      return entries.find((entry) => /^[a-f0-9]{32}$/.test(entry));
    }, "durable updater handoff folder");
    workerProfile = join(workerFolders, id);
    const phases = new Map([
      ["Preparing the update", "04-preparing"],
      ["Waiting for ZenStream to close", "05-handover"],
      ["Restarting ZenStream", "07-restarting"],
      ["Checking the new version", "08-verifying"],
    ]);
    const completed = await requireEventually(async () => {
      const failure = await readFile(join(evidence, "handoff-failure.json"), "utf8").catch(() => null);
      if (failure) return { failure };
      const runtime = await readFile(join(workerProfile, "worker.json"), "utf8").catch(() => null);
      if (runtime && JSON.parse(runtime).status === "failed") return { failure: runtime };
      const view = await updatePage(workerProfile).catch(() => null);
      const journal = await readFile(join(workerProfile, "replacement.json"), "utf8").catch(() => null);
      if (!view) return journal && JSON.parse(journal).phase === "verified" && { ok: true };
      const phase = await evaluate(view, "document.querySelector('h1')?.textContent");
      if (phases.has(phase) && !observed.has(phase)) {
        await screenshot(view, evidence, phases.get(phase));
        observed.add(phase);
      }
      if (phase === "Update could not finish" || phase === "Previous version restored") return { failure: phase };
    }, "standalone updater completion", 300000);
    assert.ok(completed.ok, completed.failure);

    progress("verify restarted app and profile");
    const upgraded = await requireEventually(async () => {
      const page = await appPage(profile);
      return page && (await evaluate(page, "window.zenstreamDesktop?.build?.desktopVersion")) === target && page;
    }, "real restarted RC6 renderer");
    await screenshot(upgraded, evidence, "10-restarted-app");
    if ((await stat(join(evidence, "06-installing.png")).catch(() => null))?.size > 1000) {
      observed.add("Installing update");
    }
    assert.equal(hash(await readFile(file)), hash(source));
    const updatedDb = new DownloadStore(join(profile, "offline"));
    try {
      assert.deepEqual(updatedDb.get("download-storage", null), storage);
      assert.equal(updatedDb.get("qualification-setting", null), "preserve this value");
      assert.deepEqual(updatedDb.get("desktop-update-preferences", null), { channel: "preview", startup: false });
    } finally { updatedDb.db.close(); }
    await writeFile(join(evidence, "upgrade-evidence.json"), JSON.stringify({
      baseline, target, receivedRenderer: await evaluate(upgraded, "window.zenstreamDesktop.build"),
      standalonePhasesCaptured: [...observed], savedFileSha256: hash(source), settingsPreserved: true,
    }, null, 2));
    assert.ok(observed.has("Installing update"), "The real installation screen was not captured.");
    assert.ok(observed.has("Restarting ZenStream"), "The real restart screen was not captured.");
  } finally {
    progress("close qualification processes");
    if (workerProfile) {
      const page = await updatePage(workerProfile).catch(() => null);
      if (page) await evaluate(page, press("Close")).catch(() => undefined);
      const journal = await readFile(join(workerProfile, "worker.json"), "utf8").catch(() => null);
      if (journal) await writeFile(join(evidence, "worker-state.json"), journal);
    }
    const page = await appPage(profile).catch(() => null);
    if (page) await command(page.webSocketDebuggerUrl, "Browser.close").catch(() => undefined);
    await stopQualificationProcess(previous);
    // Electron descendants can retain inherited pipe handles on Windows.
    // Detach them so they cannot keep the qualification process alive.
    previous.stdout.unpipe(trace);
    previous.stderr.unpipe(trace);
    previous.stdout.destroy();
    previous.stderr.destroy();
    trace.end();
    await finished(trace);
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
}

async function main() {
  const [action, ...arguments_] = process.argv.slice(2);
  if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") {
    throw new Error("This qualification helper requires a disposable hosted runner.");
  }
  if (action === "key" && arguments_.length === 2) {
    const [keyPath, trustPath] = arguments_;
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    await writeFile(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { flag: "wx" });
    const pem = publicKey.export({ type: "spki", format: "pem" });
    await writeFile(trustPath, `module.exports = Object.freeze([${JSON.stringify(pem)}]);\n`);
  } else if (action === "run" && arguments_.length === 4) {
    await testUpgrade(...arguments_.map((value) => resolve(value)));
  } else if (action === "install" && arguments_.length === 3) {
    await testSetup(...arguments_.map((value) => resolve(value)));
  } else throw new Error("Invalid signed upgrade qualification command.");
}

const watchdog = setTimeout(() => {
  console.error(`Desktop qualification timed out during ${stage}.`);
  process.exit(1);
}, 12 * 60 * 1000);
main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
  clearTimeout(watchdog);
  // Any remaining handles indicate incomplete cleanup and must fail the job.
  setTimeout(() => {
    console.error("Desktop qualification did not close its resources.");
    process.exit(1);
  }, 5000).unref();
});
