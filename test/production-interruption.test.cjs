// Runs the real main process with injected process exits at durable handover boundaries.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createServer } = require("node:http");
const { mkdtemp, mkdir, writeFile, readFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");

for (const mode of ["during", "committed"]) {
  test("production main recovers " + mode + " handover interruption", { skip: !process.env.ZENSTREAM_TEST_ELECTRON, timeout: 45000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "zenstream-main-interruption-"));
    const web = join(root, "web"); await mkdir(web);
    const state = join(root, "state"), result = join(root, "result"), pid = join(root, "web-pid"), trace = join(root, "trace");
    await writeFile(state, "0");
    const html = `<!doctype html><script>
      (async () => {
        const bridge = window.zenstreamDesktop;
        const phase = Number(await (await fetch('/phase')).text());
        const pending = await bridge.pendingSignIn();
        if (pending) await bridge.acknowledgeSignIn(pending.nonce);
        if (phase === 0) {
          await fetch('/advance?phase=1'); await bridge.signIn('owner', 'good');
        } else if (phase === 1) {
          if ((await bridge.snapshot()).accountId !== 'owner') throw Error('owner not promoted');
          await fetch('/advance?phase=2'); await bridge.signIn('new', 'good');
        } else {
          const account = (await bridge.snapshot()).accountId;
          if (account !== ${JSON.stringify(mode === "during" ? "owner" : "new")}) throw Error('unexpected recovered account ' + account);
          await fetch('/pass'); window.close();
        }
      })().catch(async error => { await fetch('/fail?message=' + encodeURIComponent(String(error))); window.close(); });
    </script>`;
    await writeFile(join(web, "server.js"), `
      const http = require('node:http'), fs = require('node:fs'); const html = ${JSON.stringify(html)};
      fs.writeFileSync(process.env.FIXTURE_WEB_PID, String(process.pid));
      http.createServer((req,res) => {
        const url = new URL(req.url, 'http://localhost');
        if (url.pathname === '/phase') return res.end(fs.readFileSync(process.env.FIXTURE_STATE, 'utf8'));
        if (url.pathname === '/advance') { fs.writeFileSync(process.env.FIXTURE_STATE, url.searchParams.get('phase')); return res.end('ok'); }
        if (url.pathname === '/pass' || url.pathname === '/fail') { fs.writeFileSync(process.env.FIXTURE_RESULT, url.pathname + ' ' + (url.searchParams.get('message') || '')); return res.end('ok'); }
        if (url.pathname === '/icon.png') return res.end('icon');
        res.setHeader('content-type', 'text/html'); res.end(html);
      }).listen(Number(process.env.PORT), '127.0.0.1');
    `);
    const entry = join(root, "entry.cjs");
    await writeFile(entry, `
      const { BrowserWindow } = require('electron'); BrowserWindow.prototype.show = function () {};
      const handover = require(${JSON.stringify(resolve(__dirname, "../src/cookie-handover.cjs"))});
      const recover = handover.recover;
      handover.recover = async args => {
        const fs = require('node:fs');
        const before = { profile: args.store.get('profile:' + args.upstream, null), journal: args.store.get('auth-cookie-handover:' + args.upstream, null), cookies: await args.primary.cookies.get({}) };
        const value = await recover(args);
        const after = { profile: args.store.get('profile:' + args.upstream, null), journal: args.store.get('auth-cookie-handover:' + args.upstream, null), cookies: await args.primary.cookies.get({}) };
        fs.appendFileSync(process.env.FIXTURE_TRACE, JSON.stringify({ before, after, value }) + '\\n');
        return value;
      };
      const promote = handover.promote;
      handover.promote = async args => {
        if (process.env.FIXTURE_CRASH && args.stage.login.user.id === 'new') {
          const original = args.checkpoint;
          args.checkpoint = async point => {
            if (original) await original(point);
            if (process.env.FIXTURE_CRASH === 'during' && point === 'primary-written') process.kill(process.pid, 'SIGKILL');
          };
          const result = await promote(args);
          if (process.env.FIXTURE_CRASH === 'committed') process.kill(process.pid, 'SIGKILL');
          return result;
        }
        return promote(args);
      };
      require(${JSON.stringify(resolve(__dirname, "../src/main.cjs"))});
    `);
    const upstream = createServer(async (req, res) => {
      let body = ""; for await (const chunk of req) body += chunk;
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/auth/browser-login") {
        const login = JSON.parse(body);
        res.setHeader("set-cookie", "zenstream-session=" + login.username + "; Path=/; HttpOnly; SameSite=Strict");
        return res.end(JSON.stringify({ user: { id: login.username, username: login.username } }));
      }
      const id = /zenstream-session=([^;]+)/.exec(req.headers.cookie || "")?.[1];
      if (req.url === "/api/auth/me") return res.end(JSON.stringify({ user: { id, username: id } }));
      if (req.url === "/api/offline/capabilities") return res.end(JSON.stringify({ enabled: true, serverInstanceId: "fixture-server" }));
      res.end("{}");
    });
    await new Promise(done => upstream.listen(0, "127.0.0.1", done));
    let output = "";
    const run = crash => new Promise((done, reject) => {
      const child = spawn(process.env.ZENSTREAM_TEST_ELECTRON, [entry], {
        windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, FIXTURE_CRASH: crash, FIXTURE_RESULT: result, FIXTURE_STATE: state, FIXTURE_WEB_PID: pid, FIXTURE_TRACE: trace,
          ZENSTREAM_DESKTOP_USER_DATA: join(root, "profile"), ZENSTREAM_WEB_DIR: web,
          ZENSTREAM_ORCHESTRATOR_URL: "http://127.0.0.1:" + upstream.address().port },
      });
      child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
      const timer = setTimeout(() => { child.kill(); reject(Error("App timed out: " + output)); }, 18000);
      child.once("exit", code => { clearTimeout(timer); done(code); });
      child.once("error", reject);
    });
    try {
      assert.notEqual(await run(mode), 0, output);
      const { DatabaseSync } = require("node:sqlite");
      const database = new DatabaseSync(join(root, "profile", "offline", "downloads.sqlite"), { readOnly: true });
      const rows = database.prepare("SELECT key, value FROM settings WHERE key LIKE ? OR key LIKE ? OR key LIKE ?").all("profile:%", "auth-cookie-handover:%", "auth-cookie-pending-ack:%");
      database.close();
      const get = prefix => JSON.parse(rows.find(row => row.key.startsWith(prefix))?.value ?? "null");
      const persistedProfile = get("profile:");
      const journal = get("auth-cookie-handover:");
      const acknowledgement = get("auth-cookie-pending-ack:");
      assert.equal(persistedProfile?.accountId, mode === "during" ? "owner" : "new", JSON.stringify(rows));
      assert.equal(journal?.phase ?? null, mode === "during" ? "prepared" : null, JSON.stringify(rows));
      assert.equal(acknowledgement?.accountId ?? null, mode === "committed" ? "new" : null, JSON.stringify(rows));
      // The deliberate hard exit cannot run the app's normal child cleanup.
      const webPid = Number(await readFile(pid, "utf8"));
      try { process.kill(webPid); } catch (error) { if (error.code !== "ESRCH") throw error; }
      assert.equal(await run(""), 0, output);
      assert.match(await readFile(result, "utf8"), /^\/pass /, output + "\n" + await readFile(trace, "utf8"));
    } finally { upstream.close(); }
  });
}
