const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { mkdir, readFile, writeFile } = require("node:fs/promises");
const { join, dirname } = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");
const { DownloadStore } = require("../src/store.cjs");

const media = Buffer.from("ZenStream qualification saved media");
function storage(profile) { return { folder: join(profile, "saved-media"), quality: "original" }; }
async function seed(profile) {
  const config = storage(profile);
  await mkdir(config.folder, { recursive: true });
  await writeFile(join(config.folder, "sample.bin"), media);
  await writeFile(join(profile, "qualification-auth-sentinel"), "preserved");
  const db = new DownloadStore(join(profile, "offline"));
  try {
    db.set("download-storage", config);
    db.set("qualification-setting", "preserved");
    db.set("desktop-update-preferences", { channel: "preview", startup: false });
  } finally { db.db.close(); }
}
async function check(profile) {
  assert.deepEqual(await readFile(join(storage(profile).folder, "sample.bin")), media);
  assert.equal(await readFile(join(profile, "qualification-auth-sentinel"), "utf8"), "preserved");
  const db = new DownloadStore(join(profile, "offline"));
  try {
    assert.deepEqual(db.get("download-storage", null), storage(profile));
    assert.equal(db.get("qualification-setting", null), "preserved");
    assert.deepEqual(db.get("desktop-update-preferences", null), { channel: "preview", startup: false });
  } finally { db.db.close(); }
}
async function launch(profile, executable, version) {
  const child = spawn(executable, ["--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1"], {
    cwd: dirname(executable), env: { ...process.env, ZENSTREAM_DESKTOP_USER_DATA: profile,
      ZENSTREAM_ORCHESTRATOR_URL: "" }, stdio: "ignore",
  });
  let spawnError;
  child.once("error", (error) => { spawnError = error; });
  try {
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline && child.exitCode === null && !spawnError) {
      try {
        const port = parseInt(await readFile(join(profile, "DevToolsActivePort"), "utf8"), 10);
        const pages = await (await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(700) })).json();
        const page = pages.find((item) => item.type === "page" && item.url.startsWith("http://127.0.0.1:"));
        if (page) {
          const ws = new WebSocket(page.webSocketDebuggerUrl);
          const value = await new Promise((done, fail) => {
            const timer = setTimeout(() => { ws.close(); fail(new Error("CDP timed out.")); }, 3000);
            ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate",
              params: { expression: "window.zenstreamDesktop?.build?.desktopVersion", returnByValue: true } }));
            ws.onerror = () => { clearTimeout(timer); fail(new Error("CDP failed.")); };
            ws.onmessage = (event) => {
              const message = JSON.parse(event.data);
              if (message.id !== 1) return;
              clearTimeout(timer); ws.close(); done(message.result?.result?.value);
            };
          });
          if (value === version) return;
        }
      } catch { /* The renderer may still be starting. */ }
      await wait(250);
    }
    throw spawnError ?? new Error("The installed target did not start with the expected version.");
  } finally {
    if (child.exitCode === null) child.kill();
  }
}
async function main() {
  if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") {
    throw new Error("This qualification requires a disposable hosted runner.");
  }
  const [action, profile, executable, version] = process.argv.slice(2);
  if (action === "seed") await seed(profile);
  else if (action === "check") await check(profile);
  else if (action === "launch") await launch(profile, executable, version);
  else throw new Error("Invalid qualification action.");
}
main().catch(() => { console.error("Desktop migration state qualification failed."); process.exitCode = 1; });
