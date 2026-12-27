const assert = require("node:assert/strict");
const { test } = require("node:test");
const { mkdtemp, mkdir, writeFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { DesktopDownloads } = require("../src/downloads.cjs");

async function pendingRecovery(t) {
 const directory = await mkdtemp(join(tmpdir(), "zs-handover-quarantine-"));
 const upstream = new URL("http://127.0.0.1:12999/");
 const client = new DesktopDownloads({ directory, upstream, origin: upstream.origin, cookies: { get: async () => [{ name: "zenstream-session", path: "/" }] }, changed() {} });
 const scope = JSON.stringify(["server", "previous-owner", upstream.href]);
 const id = "00000000-0000-4000-8000-000000000001";
 client.profile = { scope, accountId: "previous-owner", username: "Previous", serverId: "server" };
 client.store.set(client.profileKey, client.profile);
 client.offline = true;
 // Model a recovery that has retained the previous profile while a different
 // authenticated browser identity is still pending quarantine/reconciliation.
 client.handoverPending = true;
 await mkdir(client.store.folder(id), { recursive: true });
 await writeFile(join(client.store.folder(id), "media"), "fixture");
 client.store.write(scope, { id, itemId: "fixture", status: "saved", total: 7, mime: "video/mp4", files: { media: true, subtitles: [] } });
 t.after(async () => { client.stop(); client.store.db.close(); await rm(directory, { recursive: true, force: true }); });
 return { client, scope, id };
}

test("a pending unquarantined handover cannot expose the previous snapshot", async t => {
 const { client } = await pendingRecovery(t);
 const snapshot = client.snapshot();
 assert.equal(snapshot.profile, null);
 assert.deepEqual(snapshot.entries, []);
});

test("a pending unquarantined handover cannot stream the previous profile's media", async t => {
 const { client, id } = await pendingRecovery(t);
 const response = await client.local(new Request(`zenstream-local://downloads/${id}/media`));
 assert.equal(response.status, 404);
});

test("a pending unquarantined handover cannot remove the previous profile's downloads", async t => {
 const { client, scope, id } = await pendingRecovery(t);
 await assert.rejects(client.action(id, "remove"));
 assert.ok(client.store.find(scope, id));
});


test("a pending handover blocks local progress, follow changes and native authenticated fetch", async t => {
 const { client, scope, id } = await pendingRecovery(t);
 assert.throws(() => client.checkpoint(id, 1, 7, false), /handover/);
 await assert.rejects(client.followSeries("series", false), /handover/);
 await assert.rejects(client.fetch("/api/auth/me"), /handover/);
 assert.throws(() => client.updateStorage({ limitBytes: 1 }), /handover/);
 assert.throws(() => client.updateQuality("original"), /handover/);
 await assert.rejects(client.moveDownloads(client.store.directory), /handover/);
 assert.equal(client.store.find(scope, id).resumeAt, undefined);
});

test("snapshot failure during a pending handover tells the renderer to discard stale data", async t => {
 const { client } = await pendingRecovery(t);
 const failures = [];
 client.inventoryUnavailable = (_error, detail) => failures.push(detail);
 client.handoverPending = false;
 client.emit();
 client.handoverPending = true;
 client.snapshot = () => { throw Error("injected read failure"); };
 client.emit();
 assert.deepEqual(failures.at(-1), { preserve: false });
});

test("a native request awaiting cookies cannot cross a completed account handover", async t => {
 const { client } = await pendingRecovery(t);
 client.handoverPending = false;
 client.offline = false;
 let releaseCookies;
 client.cookies.get = () => new Promise(resolve => { releaseCookies = resolve; });
 const originalFetch = globalThis.fetch;
 let calls = 0;
 globalThis.fetch = async () => { calls++; return new Response("{}", { status: 200 }); };
 try {
  const request = client.fetch("/api/auth/me");
  client.beginSignInHandover();
  client.store.set(client.modeKey, true);
  client.synchronizeSignInHandover();
  client.finishSignInHandover();
  releaseCookies([{ name: "zenstream-session", value: "new-account-cookie" }]);
  await assert.rejects(request);
  assert.equal(calls, 0);
 } finally { globalThis.fetch = originalFetch; }
});

test("handover snapshot is quarantined before a changed profile is published", async t => {
 const { client, scope } = await pendingRecovery(t);
 client.handoverPending = false;
 client.beginSignInHandover();
 assert.equal(client.snapshot().profile, null);
 const newProfile = { scope: JSON.stringify(["server", "new", client.upstream.href]), accountId: "new", username: "New", serverId: "server" };
 client.store.set(client.profileKey, newProfile);
 client.store.set(client.modeKey, true);
 client.synchronizeSignInHandover();
 assert.equal(client.snapshot().profile, null);
 client.finishSignInHandover();
 assert.equal(client.snapshot().accountId, "new");
 assert.equal(client.snapshot().entries.length, 0);
 assert.notEqual(client.profile.scope, scope);
});

for (const marker of ["auth-cookie-handover:", "auth-cookie-pending-ack:"]) {
 test(`cold start keeps saved content quarantined while ${marker} exists`, async t => {
  const { client, id } = await pendingRecovery(t);
  const markerKey = marker + client.upstream.href;
  client.store.set(markerKey, { fixture: true });
  const restarted = new DesktopDownloads({ store: client.store, upstream: client.upstream, origin: client.origin, cookies: client.cookies, changed() {} });
  try {
   assert.equal(restarted.snapshot().profile, null);
   assert.equal((await restarted.local(new Request(`zenstream-local://downloads/${id}/media`))).status, 404);
   restarted.synchronizeSignInHandover();
   assert.throws(() => restarted.finishSignInHandover(), /acknowledgement is pending/);
   assert.throws(() => restarted.prepareLogout(), /recovered before logout/);
   assert.equal(restarted.snapshot().profile, null);
   client.store.set(markerKey, null);
   restarted.finishSignInHandover();
   assert.equal(restarted.snapshot().accountId, "previous-owner");
  } finally { restarted.stop(); }
 });
}

test("profile changes after synchronization cannot release quarantine", async t => {
 const { client } = await pendingRecovery(t);
 client.synchronizeSignInHandover();
 client.store.set(client.profileKey, null);
 assert.throws(() => client.finishSignInHandover(), /state changed/);
 assert.equal(client.snapshot().profile, null);
});
