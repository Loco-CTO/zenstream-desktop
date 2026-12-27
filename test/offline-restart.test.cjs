const assert = require("node:assert/strict");
const { test } = require("node:test");
const { mkdtemp, mkdir, writeFile, rm } = require("node:fs/promises");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { DesktopDownloads } = require("../src/downloads.cjs");
const { DownloadStore } = require("../src/store.cjs");

async function fixture(t) {
 const directory = await mkdtemp(join(tmpdir(), "zs-offline-restart-"));
 const upstream = new URL("http://127.0.0.1:12998/");
 const store = new DownloadStore(directory);
 const opts = { store, upstream, origin: upstream.origin, cookies: { get: async () => [] }, changed() {}, inventoryUnavailable() {} };
 const scope = JSON.stringify(["server", "owner", upstream.href]);
 const id = "00000000-0000-4000-8000-000000000001";
 store.set("profile:" + upstream.href, { scope, accountId: "owner", username: "Owner", serverId: "server" });
 store.set("offline:" + upstream.href, true);
 const folder = store.folder(id); await mkdir(folder, { recursive: true }); await writeFile(join(folder, "media"), "fixture");
 store.write(scope, { id, itemId: "fixture", status: "saved", total: 7, mime: "video/mp4", files: { media: true, subtitles: [] } });
 t.after(async () => { store.db.close(); await rm(directory, { recursive: true, force: true }); });
 return { opts, store, id, scope };
}
const request = id => new Request(`zenstream-local://downloads/${id}/media`);

test("offline access survives both orderly shutdown and unclean termination without network", async t => {
 for (const shutdown of ["orderly", "unclean"]) {
  await t.test(shutdown, async t => {
   const { opts, id } = await fixture(t);
   const first = new DesktopDownloads(opts);
   assert.equal((await first.local(request(id))).status, 200);
   // stop() releases resources, without writing any shutdown marker.
   first.stop();
   const restored = new DesktopDownloads(opts);
   let calls = 0; restored.json = async () => { calls++; throw Error("unexpected network"); };
   assert.equal(restored.offline, true);
   assert.equal((await restored.local(request(id))).status, 200);
   assert.equal(calls, 0);
   restored.stop();
  });
 }
});

test("a persisted revocation locks the previous scope after restart without deleting downloads", async t => {
 const { opts, store, id, scope } = await fixture(t);
 const client = new DesktopDownloads(opts);
 client.clearProfile();
 assert.equal((await client.local(request(id))).status, 404);
 client.stop();
 const restored = new DesktopDownloads(opts);
 assert.equal(restored.profile, null);
 assert.equal((await restored.local(request(id))).status, 404);
 assert.ok(store.find(scope, id));
 restored.stop();
});

test("a failed profile write falls back to a durable cleanup marker", async t => {
 const { opts, store, id, scope } = await fixture(t);
 const client = new DesktopDownloads(opts);
 const set = store.set.bind(store);
 store.set = (key, value) => { if (key === client.profileKey && value === null) throw Error("profile write failed"); return set(key, value); };
 assert.throws(() => client.clearProfile(), /profile write failed/);
 assert.equal(client.profile, null);
 assert.equal((await client.local(request(id))).status, 404);
 assert.equal(store.get(client.cleanupKey, false), true);
 assert.equal(client.handoverPending, true);
 client.stop(); store.set = set;
 const restored = new DesktopDownloads(opts);
 assert.equal(restored.profile, null);
 assert.equal(restored.cleanupRequired, true);
 assert.equal((await restored.local(request(id))).status, 404);
 assert.ok(store.find(scope, id));
 restored.stop();
});


test("returning online after an unclean offline restart locks a changed account or server", async t => {
 for (const [account, server] of [["other", "server"], ["owner", "different-server"]]) {
  await t.test(`${account}/${server}`, async t => {
   const { opts, store, id, scope } = await fixture(t);
   const first = new DesktopDownloads(opts); first.stop();
   const restored = new DesktopDownloads(opts);
   assert.equal((await restored.local(request(id))).status, 200);
   restored.json = async path => {
    if (path === "/api/auth/me") return { user: { id: account, username: "Owner" } };
    if (path === "/api/offline/capabilities") return { enabled: true, serverInstanceId: server };
    throw Error("unexpected fixture request");
   };
   await restored.setOffline(false);
   assert.equal(restored.profile, null);
   assert.equal((await restored.local(request(id))).status, 404);
   assert.ok(store.find(scope, id));
   restored.stop();
  });
 }
});

test("an involuntary outage automatically revalidates a changed account on recovery", async t => {
 const directory = await mkdtemp(join(tmpdir(), "zs-auto-revalidate-"));
 let status = 200, account = "owner";
 const server = require("node:http").createServer((req, res) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(req.url === "/api/auth/me" ? { user: { id: account, username: account } } : { enabled: true, serverInstanceId: "server" }));
 });
 const origin = await require("../src/gateway.cjs").listen(server);
 const client = new DesktopDownloads({ directory, upstream: new URL(origin), origin, cookies: { get: async () => [] }, changed() {} });
 t.after(async () => { client.stop(); server.closeAllConnections(); server.close(); client.store.db.close(); await rm(directory, { recursive: true, force: true }); });
 await client.probe();
 const scope = client.profile.scope;
 const id = "00000000-0000-4000-8000-000000000001";
 await mkdir(client.store.folder(id), { recursive: true }); await writeFile(join(client.store.folder(id), "media"), "fixture");
 client.store.write(scope, { id, itemId: "fixture", status: "saved", total: 7, mime: "video/mp4", files: { media: true, subtitles: [] } });
 status = 503; await client.probe(); await client.probe();
 assert.equal(client.connected, false);
 status = 200; account = "other";
 client.start();
 const deadline = Date.now() + 12000;
 while (client.profile?.accountId !== "other" && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
 assert.equal(client.profile?.accountId, "other");
 assert.equal((await client.local(request(id))).status, 404);
 assert.ok(client.store.find(scope, id));
});

test("a force-terminated service process restores saved offline playback in a new process", async t => {
 const { opts, store, id } = await fixture(t);
 const { spawn } = require("node:child_process");
 const program = `
  const { DesktopDownloads } = require(process.env.FIXTURE_DOWNLOADS_MODULE);
  const upstream = new URL(process.env.FIXTURE_UPSTREAM);
  const service = new DesktopDownloads({ directory: process.env.FIXTURE_DIRECTORY, upstream, origin: upstream.origin, cookies: { get: async () => [] }, changed() {} });
  if (!service.offline || !service.profile) process.exit(2);
  process.stdout.write('ready\\n');
  setInterval(() => {}, 1000);
 `;
 const child = spawn(process.execPath, ["-e", program], { env: { ...process.env, FIXTURE_DOWNLOADS_MODULE: require.resolve("../src/downloads.cjs"), FIXTURE_DIRECTORY: store.directory, FIXTURE_UPSTREAM: opts.upstream.href }, stdio: ["ignore", "pipe", "pipe"] });
 t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
 let stderr = ""; child.stderr.on("data", chunk => { stderr += chunk; });
 const exited = new Promise(resolve => child.once("exit", (code, signal) => resolve({ code, signal })));
 await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(Error("fixture did not start: " + stderr)), 10000);
  child.stdout.once("data", () => { clearTimeout(timer); resolve(); });
  child.once("error", reject);
  child.once("exit", () => { clearTimeout(timer); reject(Error("fixture exited early: " + stderr)); });
 });
 child.kill("SIGKILL"); await exited;
 const restored = new DesktopDownloads(opts);
 assert.equal(restored.offline, true);
 assert.equal((await restored.local(request(id))).status, 200);
 restored.stop();
});
