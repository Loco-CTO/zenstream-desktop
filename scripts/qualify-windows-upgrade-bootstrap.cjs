// Included only by the disposable signed-upgrade build configuration.
const { app, BrowserWindow } = require("electron");
const { writeFile } = require("node:fs/promises");
const { join } = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");

if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") {
  throw new Error("The qualification package can only start on a disposable hosted runner.");
}
const feed = new URL(process.env.ZENSTREAM_QUALIFICATION_FEED);
if (feed.protocol !== "http:" || feed.hostname !== "127.0.0.1") {
  throw new Error("The qualification update feed must be on loopback.");
}

app.commandLine.appendSwitch("remote-debugging-port", "0");
app.commandLine.appendSwitch("remote-debugging-address", "127.0.0.1");
app.commandLine.appendSwitch("lang", "en-US");

const onlineFetch = global.fetch;
global.fetch = (request, options) => {
  const url = new URL(request instanceof Request ? request.url : request);
  const releases = url.origin === "https://api.github.com" &&
    url.pathname === "/repos/Loco-CTO/zenstream-desktop/releases";
  const preview = url.origin === "https://api.github.com" &&
    url.pathname === "/repos/Loco-CTO/zenstream/branches/preview";
  const asset = url.origin === "https://github.com" &&
    url.pathname.startsWith("/Loco-CTO/zenstream-desktop/releases/download/v1.13.0-rc.6/");
  if (releases || preview || asset) {
    return onlineFetch(new URL(url.pathname + url.search, feed), options);
  }
  return onlineFetch(request, options);
};

if (process.argv.some((argument) => argument.startsWith("--zenstream-update-worker="))) {
  const module = require("./src/update-replacement.cjs");
  const replacement = module.replacement;
  module.replacement = async (options) => {
    const operation = await replacement(options);
    const replace = operation.replace;
    return { ...operation, replace: async () => {
      // The real directory moves can complete in one frame. Capture the actual
      // progress window at the operation boundary, then execute the real moves.
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const window = BrowserWindow.getAllWindows().find((candidate) =>
          candidate.webContents.getURL().includes("/update-ui/index.html"));
        if (window && await window.webContents.executeJavaScript(
          "document.querySelector('h1')?.textContent === 'Installing update'",
        )) {
          await window.webContents.executeJavaScript("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))");
          const image = await window.webContents.capturePage();
          await writeFile(join(process.env.ZENSTREAM_QUALIFICATION_EVIDENCE, "06-installing.png"), image.toPNG());
          break;
        }
        await wait(25);
      }
      return replace();
    } };
  };
}

const updater = require("./src/update-worker.cjs");
const prepare = updater.prepareHandoff;
updater.prepareHandoff = async (options) => {
  try { return await prepare(options); }
  catch (error) {
    const evidence = process.env.ZENSTREAM_QUALIFICATION_EVIDENCE;
    if (evidence) {
      await writeFile(join(evidence, "handoff-failure.json"), JSON.stringify({
        code: error.code, message: error.message, stderr: error.stderr?.slice(0, 1000),
      }, null, 2)).catch(() => {});
    }
    throw error;
  }
};

require("./src/bootstrap.cjs");
