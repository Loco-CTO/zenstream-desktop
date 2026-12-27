// Exercises the real main process and preload with a scripted local renderer.
// Set ZENSTREAM_TEST_ELECTRON to the Electron executable to run this fixture.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createServer } = require("node:http");
const { mkdtemp, mkdir, writeFile, readFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");

test("production main preserves an account after failed staged login and promotes the next account", { skip: !process.env.ZENSTREAM_TEST_ELECTRON, timeout: 45000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "zenstream-production-sign-in-"));
  const web = join(root, "web");
  await mkdir(web);
  const result = join(root, "result");
  const html = `<!doctype html><script>
    (async () => {
      const bridge = window.zenstreamDesktop;
      const phase = Number(await (await fetch('/phase')).text());
      const pending = await bridge.pendingSignIn();
      if (pending) await bridge.acknowledgeSignIn(pending.nonce);
      if (phase === 0) {
        await fetch('/advance?phase=1');
        await bridge.signIn('owner', 'good');
      } else if (phase === 1) {
        const before = await bridge.snapshot();
        let failed = false;
        try { await bridge.signIn('owner', 'bad'); } catch { failed = true; }
        const after = await bridge.snapshot();
        if (!failed || before.accountId !== 'owner' || after.accountId !== 'owner')
          throw Error('failed login changed account');
        await fetch('/advance?phase=2');
        await bridge.signIn('new', 'good');
      } else {
        const after = await bridge.snapshot();
        if (after.accountId !== 'new') throw Error('new account not promoted');
        await fetch('/pass');
        window.close();
      }
    })().catch(async error => { await fetch('/fail?message=' + encodeURIComponent(String(error))); window.close(); });
  </script>`;
  await writeFile(join(web, "server.js"), `
    const http = require('node:http'); const fs = require('node:fs'); let phase = 0;
    const html = ${JSON.stringify(html)};
    http.createServer((req, res) => {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/phase') return res.end(String(phase));
      if (url.pathname === '/advance') { phase = Number(url.searchParams.get('phase')); return res.end('ok'); }
      if (url.pathname === '/pass' || url.pathname === '/fail') {
        fs.writeFileSync(process.env.FIXTURE_RESULT, url.pathname + ' ' + (url.searchParams.get('message') || ''));
        return res.end('ok');
      }
      if (url.pathname === '/icon.png') return res.end('icon');
      res.setHeader('content-type', 'text/html'); res.end(html);
    }).listen(Number(process.env.PORT), '127.0.0.1');
  `);
  const entry = join(root, "entry.cjs");
  await writeFile(entry, `const { BrowserWindow } = require('electron'); BrowserWindow.prototype.show = function () {}; require(${JSON.stringify(resolve(__dirname, "../src/main.cjs"))});`);
  const upstream = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/auth/browser-login") {
      const login = JSON.parse(body);
      if (login.password !== "good") { res.writeHead(401).end("{}"); return; }
      res.setHeader("set-cookie", "zenstream-session=" + login.username + "; Path=/; HttpOnly; SameSite=Strict");
      res.end(JSON.stringify({ user: { id: login.username, username: login.username } }));
      return;
    }
    const id = /zenstream-session=([^;]+)/.exec(req.headers.cookie || "")?.[1];
    if (req.url === "/api/auth/me") return res.end(JSON.stringify({ user: { id, username: id } }));
    if (req.url === "/api/offline/capabilities") return res.end(JSON.stringify({ enabled: true, serverInstanceId: "fixture-server" }));
    res.end("{}");
  });
  await new Promise(resolveListen => upstream.listen(0, "127.0.0.1", resolveListen));
  const electron = spawn(process.env.ZENSTREAM_TEST_ELECTRON, [entry], {
    windowsHide: true,
    env: { ...process.env, FIXTURE_RESULT: result,
      ZENSTREAM_DESKTOP_USER_DATA: join(root, "profile"), ZENSTREAM_WEB_DIR: web,
      ZENSTREAM_ORCHESTRATOR_URL: "http://127.0.0.1:" + upstream.address().port },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  electron.stdout.on("data", chunk => { output += chunk; });
  electron.stderr.on("data", chunk => { output += chunk; });
  const code = await new Promise((resolveExit, reject) => {
    const timer = setTimeout(() => { electron.kill(); reject(new Error("App timed out: " + output)); }, 35000);
    electron.once("exit", code => { clearTimeout(timer); resolveExit(code); });
    electron.once("error", reject);
  }).finally(() => upstream.close());
  assert.equal(code, 0, output);
  assert.match(await readFile(result, "utf8"), /^\/pass /, output);
});
