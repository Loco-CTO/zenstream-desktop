const assert = require("node:assert/strict");
const { test } = require("node:test");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { DesktopDownloads } = require("../src/downloads.cjs");

test("logout preparation persists empty scope, keeps cookies and blocks probe before restart", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zs-logout-preparation-"));
  const upstream = new URL("http://127.0.0.1:12999/");
  let cookieReads = 0;
  const opts = {
    directory,
    origin: upstream.origin,
    upstream,
    cookies: {
      get: async () => {
        cookieReads++;
        return [];
      },
      flushStore: async () => {},
    },
    changed() {},
  };
  const client = new DesktopDownloads(opts);
  const profile = {
    scope: JSON.stringify(["server", "owner", upstream.href]),
    accountId: "owner",
    username: "Owner",
    serverId: "server",
  };
  client.profile = profile;
  client.store.set(client.profileKey, profile);
  let requests = 0;
  client.json = async () => {
    requests++;
    throw new Error("must not probe");
  };
  client.prepareLogout();
  assert.equal(cookieReads, 0);
  assert.equal(client.store.get(client.profileKey, profile), null);
  await client.probe();
  assert.equal(requests, 0);
  client.stop();
  client.store.db.close();
  const restored = new DesktopDownloads(opts);
  t.after(async () => {
    restored.stop();
    restored.store.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  assert.equal(restored.profile, null);
  assert.equal(restored.cleanupRequired, true);
  restored.json = async () => {
    throw new Error("must clean cookies before authentication");
  };
  await restored.probe();
  assert.equal(restored.cleanupRequired, false);
  assert.equal(restored.handoverPending, false);
  assert.equal(restored.store.get(restored.cleanupKey, true), false);
});
for (const failure of ["get", "remove", "mode"]) {
  test(`cleanup failure in ${failure} retries before any account probe`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "zs-logout-retry-"));
    const upstream = new URL("http://127.0.0.1:12999/");
    let fail = true;
    let present = true;
    let authProbes = 0;
    const cookies = {
      flushStore: async () => {},
      get: async () => {
        if (failure === "get" && fail) {
          fail = false;
          throw new Error("cookie get failed");
        }
        return present ? [{ name: "zenstream-session", path: "/" }] : [];
      },
      remove: async () => {
        if (failure === "remove" && fail) {
          fail = false;
          throw new Error("cookie remove failed");
        }
        present = false;
      },
    };
    const client = new DesktopDownloads({
      directory,
      origin: upstream.origin,
      upstream,
      cookies,
      changed() {},
    });
    t.after(async () => {
      client.stop();
      client.store.db.close();
      await rm(directory, { recursive: true, force: true });
    });
    const scope = JSON.stringify(["server", "owner", upstream.href]);
    client.profile = {
      scope,
      accountId: "owner",
      username: "Owner",
      serverId: "server",
    };
    client.store.set(client.profileKey, client.profile);
    const write = client.store.set.bind(client.store);
    client.store.set = (key, value) => {
      if (
        failure === "mode" &&
        key === client.modeKey &&
        value === false &&
        fail
      ) {
        fail = false;
        throw new Error("mode write failed");
      }
      return write(key, value);
    };
    client.json = async () => {
      authProbes++;
      throw new Error("unexpected auth probe");
    };
    await assert.rejects(client.lock());
    assert.equal(client.profile, null);
    assert.equal(client.handoverPending, true);
    await client.probe();
    assert.equal(
      authProbes,
      0,
      "cleanup retry must not call authentication endpoints",
    );
    assert.equal(present, false, "old authentication cookies must be removed");
    assert.equal(
      client.handoverPending,
      false,
      "successful cleanup must permit later recovery",
    );
    assert.equal(client.profile, null);
  });
}

test("failed cleanup marker write rolls back scope removal and keeps the current profile", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zs-logout-atomic-"));
  const upstream = new URL("http://127.0.0.1:12999/");
  const opts = {
    directory,
    origin: upstream.origin,
    upstream,
    cookies: { get: async () => [] },
    changed() {},
  };
  const client = new DesktopDownloads(opts);
  const profile = {
    scope: JSON.stringify(["server", "owner", upstream.href]),
    accountId: "owner",
    username: "Owner",
    serverId: "server",
  };
  client.profile = profile;
  client.authenticated = true;
  client.store.set(client.profileKey, profile);
  const write = client.store.set.bind(client.store);
  client.store.set = (key, value) => {
    if (key === client.cleanupKey) throw new Error("marker write failed");
    return write(key, value);
  };
  assert.throws(() => client.prepareLogout(), /marker write failed/);
  assert.equal(client.profile.accountId, "owner");
  assert.equal(client.authenticated, true);
  assert.equal(client.store.get(client.profileKey, null).accountId, "owner");
  assert.equal(client.store.get(client.cleanupKey, false), false);
  client.stop();
  client.store.db.close();
  const restored = new DesktopDownloads(opts);
  t.after(async () => {
    restored.stop();
    restored.store.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  assert.equal(restored.profile.accountId, "owner");
});
test("failed cookie cleanup survives restart and retries without rebinding the old account", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zs-logout-restart-"));
  const upstream = new URL("http://127.0.0.1:12999/");
  let fail = true;
  let cookiePresent = true;
  let authProbes = 0;
  const cookies = {
    flushStore: async () => {},
    get: async () =>
      cookiePresent ? [{ name: "zenstream-session", path: "/" }] : [],
    remove: async () => {
      if (fail) {
        fail = false;
        throw new Error("injected cookie failure");
      }
      cookiePresent = false;
    },
  };
  const opts = {
    directory,
    origin: upstream.origin,
    upstream,
    cookies,
    changed() {},
  };
  const client = new DesktopDownloads(opts);
  const profile = {
    scope: JSON.stringify(["server", "owner", upstream.href]),
    accountId: "owner",
    username: "Owner",
    serverId: "server",
  };
  client.profile = profile;
  client.store.set(client.profileKey, profile);
  await assert.rejects(client.lock(), /injected cookie failure/);
  assert.equal(client.store.get(client.cleanupKey, false), true);
  client.stop();
  client.store.db.close();
  const restored = new DesktopDownloads(opts);
  t.after(async () => {
    restored.stop();
    restored.store.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  restored.json = async () => {
    authProbes++;
    throw new Error("must not authenticate during cleanup");
  };
  assert.equal(restored.profile, null);
  assert.equal(restored.cleanupRequired, true);
  await restored.probe();
  assert.equal(authProbes, 0);
  assert.equal(cookiePresent, false);
  assert.equal(restored.store.get(restored.cleanupKey, true), false);
  assert.equal(restored.handoverPending, false);
});

test("missing cookie removal capability keeps cleanup locked", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zs-logout-no-remove-"));
  const upstream = new URL("http://127.0.0.1:12999/");
  const client = new DesktopDownloads({
    directory,
    origin: upstream.origin,
    upstream,
    cookies: { get: async () => [{ name: "zenstream-session", path: "/" }] },
    changed() {},
  });
  t.after(async () => {
    client.stop();
    client.store.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  await assert.rejects(client.lock(), /cookies could not be cleared/);
  await client.probe();
  assert.equal(client.cleanupRequired, true);
  assert.equal(client.handoverPending, true);
  assert.equal(client.profile, null);
});
test("concurrent lock and recovery requests share one cookie cleanup", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zs-logout-concurrent-"));
  const upstream = new URL("http://127.0.0.1:12999/");
  const gate = Promise.withResolvers();
  let gets = 0;
  let auth = 0;
  const cookies = {
    flushStore: async () => {},
    get: async () => {
      gets++;
      if (gets === 1) await gate.promise;
      return [];
    },
    remove: async () => {},
  };
  const client = new DesktopDownloads({
    directory,
    origin: upstream.origin,
    upstream,
    cookies,
    changed() {},
  });
  t.after(async () => {
    client.stop();
    client.store.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  client.json = async () => {
    auth++;
    throw new Error("unexpected auth");
  };
  const first = client.lock();
  const second = client.lock();
  const retry = client.probe();
  assert.equal(gets, 1);
  assert.equal(auth, 0);
  gate.resolve();
  await Promise.all([first, second, retry]);
  assert.equal(gets, 4);
  assert.equal(auth, 0);
  assert.equal(client.cleanupRequired, false);
});

test("a no-op cookie removal keeps the account locked", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zs-logout-noop-remove-"));
  const upstream = new URL("http://127.0.0.1:12999/");
  const client = new DesktopDownloads({
    directory,
    origin: upstream.origin,
    upstream,
    cookies: {
      get: async () => [{ name: "zenstream-session", path: "/" }],
      remove: async () => {},
    },
    changed() {},
  });
  t.after(async () => {
    client.stop();
    client.store.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  await assert.rejects(client.lock(), /cookies could not be cleared/);
  assert.equal(client.cleanupRequired, true);
  assert.equal(client.handoverPending, true);
  assert.equal(client.store.get(client.cleanupKey, false), true);
});

test("failed cookie flush retains the cleanup marker through restart and retries before authentication", async t => {
 const directory = await mkdtemp(join(tmpdir(), "zs-logout-flush-"));
 const upstream = new URL("http://127.0.0.1:12999/");
 let diskPresent = true, memoryPresent = true, fail = true, auth = 0;
 const cookies = {
  get: async () => memoryPresent ? [{ name: "zenstream-session", path: "/" }] : [],
  remove: async () => { memoryPresent = false; },
  flushStore: async () => { if (fail) throw Error("cookie flush failed"); diskPresent = memoryPresent; },
 };
 const opts = { directory, upstream, origin: upstream.origin, cookies, changed() {} };
 const client = new DesktopDownloads(opts);
 await assert.rejects(client.lock(), /cookie flush failed/);
 assert.equal(client.store.get(client.cleanupKey, false), true);
 assert.equal(diskPresent, true);
 client.stop(); client.store.db.close();
 memoryPresent = diskPresent; fail = false;
 const restored = new DesktopDownloads(opts);
 t.after(async () => { restored.stop(); restored.store.db.close(); await rm(directory, { recursive: true, force: true }); });
 restored.json = async () => { auth++; throw Error("unexpected auth"); };
 assert.equal(restored.cleanupRequired, true);
 await restored.probe();
 assert.equal(auth, 0);
 assert.equal(diskPresent, false);
 assert.equal(restored.store.get(restored.cleanupKey, true), false);
});

test("missing cookie flush capability leaves cleanup durably locked", async t => {
 const directory = await mkdtemp(join(tmpdir(), "zs-logout-no-flush-"));
 const upstream = new URL("http://127.0.0.1:12999/");
 const client = new DesktopDownloads({ directory, upstream, origin: upstream.origin, cookies: { get: async () => [] }, changed() {} });
 t.after(async () => { client.stop(); client.store.db.close(); await rm(directory, { recursive: true, force: true }); });
 await assert.rejects(client.lock(), /flush/i);
 assert.equal(client.cleanupRequired, true);
 assert.equal(client.store.get(client.cleanupKey, false), true);
});
