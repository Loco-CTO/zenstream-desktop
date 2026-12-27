const assert = require("node:assert/strict");
const { test } = require("node:test");
const { mkdtemp, rm } = require("node:fs/promises");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { DesktopDownloads } = require("../src/downloads.cjs");
const { listen } = require("../src/gateway.cjs");

test("account switch signals stale inventory invalidation even if snapshot fails", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zs-scope-failure-"));
  let account = "first";
  const server = require("node:http").createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify(
        req.url === "/api/auth/me"
          ? { user: { id: account, username: account } }
          : { enabled: true, serverInstanceId: "server" },
      ),
    );
  });
  const origin = await listen(server);
  const failures = [];
  const snapshots = [];
  const client = new DesktopDownloads({
    directory,
    origin,
    upstream: new URL(origin),
    cookies: { get: async () => [], flushStore: async () => {} },
    changed: (s) => snapshots.push(s),
    inventoryUnavailable: (_error, detail) => failures.push(detail),
  });
  t.after(async () => {
    client.stop();
    server.closeAllConnections();
    server.close();
    client.store.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  await client.probe();
  assert.equal(snapshots.at(-1).accountId, "first");
  const original = client.snapshot.bind(client);
  client.snapshot = () => {
    throw new Error("injected inventory read failure");
  };
  client.emit();
  assert.deepEqual(failures.at(-1), { preserve: true });
  account = "second";
  await client.probe();
  assert.equal(client.profile.accountId, "second");
  assert.deepEqual(failures.at(-1), { preserve: false });
  client.snapshot = original;
  client.emit();
  const storeSet = client.store.set.bind(client.store);
  client.store.set = (key, value) => {
    if (key === client.profileKey && value === null)
      throw new Error("injected profile write failure");
    return storeSet(key, value);
  };
  failures.length = 0;
  let cookieReads = 0;
  client.cookies.get = async () => {
    cookieReads++;
    return [];
  };
  await assert.rejects(client.lock(), /injected profile write failure/);
  assert.equal(
    cookieReads,
    0,
    "failed scope persistence must not clear authentication cookies",
  );
  assert.equal(client.profile.accountId, "second");
  assert.equal(client.authenticated, true);
  assert.equal(failures.length, 0);
  client.store.set = storeSet;
  await client.probe();
  assert.equal(client.profile.accountId, "second");
  client.store.set = (key, value) => {
    if (key === client.profileKey && value === null)
      throw new Error("identity clear failed");
    return storeSet(key, value);
  };
  failures.length = 0;
  account = "third";
  await client.probe();
  assert.equal(client.profile, null);
  assert.deepEqual(failures.at(-1), { preserve: false });
  client.store.set = storeSet;
  await client.probe();
  assert.equal(client.profile, null, "cleanup must finish before rebinding");
  assert.equal(client.cleanupRequired, false);
  await client.probe();
  assert.equal(client.profile.accountId, "third");
  client.snapshot = () => {
    throw new Error("injected inventory read failure");
  };
  client.clearProfile();
  client.emit();
  assert.deepEqual(failures.at(-1), { preserve: false });
  client.snapshot = original;
});
