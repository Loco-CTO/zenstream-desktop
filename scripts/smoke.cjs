// Test the packaged preload, standalone server and hydrated Web UI together.
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { once } = require("node:events");
const dir = path.resolve("dist/win-unpacked");
const expected = require(path.join(dir, "resources/renderer-build.json"));
const profile = fs.mkdtempSync(
  path.join(require("node:os").tmpdir(), "zenstream-smoke-"),
);
const child = spawn(
  path.join(dir, "ZenStream.exe"),
  ["--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1"],
  {
    env: {
      ...process.env,
      ZENSTREAM_ORCHESTRATOR_URL: "",
      ZENSTREAM_DESKTOP_USER_DATA: profile,
    },
    windowsHide: true,
    stdio: "inherit",
  },
);
async function check() {
  for (let i = 0; i < 90 && child.exitCode === null; i++) {
    await delay(500);
    const portFile = path.join(profile, "DevToolsActivePort");
    if (!fs.existsSync(portFile)) continue;
    const port = parseInt(fs.readFileSync(portFile, "utf8"), 10);
    if (!port) continue;
    const pages = await (
      await fetch("http://127.0.0.1:" + port + "/json")
    ).json();
    const page = pages.find(
      (t) => t.type === "page" && t.url.startsWith("http://127.0.0.1:"),
    );
    if (!page) continue;
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await once(ws, "open");
    try {
      const response = once(ws, "message");
      ws.send(
        JSON.stringify({
          id: 1,
          method: "Runtime.evaluate",
          params: {
            expression:
              "location.pathname==='/connect' && document.querySelector('input') && window.zenstreamDesktop?.build",
            returnByValue: true,
          },
        }),
      );
      const build = JSON.parse((await response)[0].data).result?.result?.value;
      if (
        build &&
        build.webSha === expected.webSha &&
        build.desktopSha === expected.desktopSha &&
        build.desktopVersion === expected.desktopVersion &&
        build.platform === "win32"
      ) {
        fs.copyFileSync(
          path.join(dir, "resources/renderer-build.json"),
          "dist/renderer-build.json",
        );
        console.log("Loaded packaged Web", build);
        ws.send(JSON.stringify({ id: 2, method: "Browser.close" }));
        return;
      }
    } finally {
      ws.close();
    }
  }
  throw Error("Packaged Web did not load the expected build");
}
const timeout = setTimeout(() => child.kill(), 60000);
check()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (child.exitCode === null)
      await Promise.race([once(child, "exit"), delay(2000)]);
    if (child.exitCode === null) child.kill();
    clearTimeout(timeout);
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  });
