const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { DownloadStore } = require("../src/store.cjs");
const {
  promote,
  recover,
  cleanupBackups,
  pendingAcknowledgement,
  acknowledge,
} = require("../src/cookie-handover.cjs");

const origin = "http://127.0.0.1:12345";
const upstream = "http://server.test/";
const oldProfile = {
  accountId: "old",
  serverId: "server",
  scope: '["server","old","http://server.test/"]',
};

function fakeSession(initial = []) {
  const values = initial.map((cookie) => ({ ...cookie }));
  return {
    values,
    cookies: {
      async get() {
        return values.map((cookie) => ({ ...cookie }));
      },
      async set(details) {
        const domain = details.domain || new URL(details.url).hostname;
        const cookie = {
          name: details.name,
          value: details.value,
          domain,
          path: details.path || "/",
          hostOnly: !details.domain,
          secure: Boolean(details.secure),
          httpOnly: Boolean(details.httpOnly),
          sameSite: details.sameSite || "unspecified",
          session: details.expirationDate === undefined,
          ...(details.expirationDate === undefined
            ? {}
            : { expirationDate: details.expirationDate }),
        };
        const index = values.findIndex(
          (v) =>
            v.name === cookie.name &&
            v.domain === cookie.domain &&
            v.path === cookie.path,
        );
        if (index >= 0) values.splice(index, 1);
        values.push(cookie);
      },
      async remove(url, name) {
        const path = new URL(url).pathname;
        const index = values.findIndex(
          (v) => v.name === name && v.path === path,
        );
        if (index >= 0) values.splice(index, 1);
      },
      async flushStore() {},
    },
    async clearStorageData() {
      values.splice(0);
    },
  };
}
function cookie(name, value, cookiePath = "/") {
  return {
    name,
    value,
    domain: "127.0.0.1",
    path: cookiePath,
    hostOnly: true,
    secure: false,
    httpOnly: true,
    sameSite: "strict",
    session: true,
  };
}
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "cookie-handover-"));
  const store = new DownloadStore(directory);
  store.set("profile:" + upstream, oldProfile);
  store.set("offline:" + upstream, true);
  const primary = fakeSession([
    cookie("zenstream-session-9098", "old-secret"),
    cookie("zenstream-refresh-9098", "old-refresh", "/api/auth/refresh"),
  ]);
  const staged = fakeSession([
    cookie("zenstream-session-9098", "new-secret"),
    cookie("zenstream-refresh-9098", "new-refresh", "/api/auth/refresh"),
  ]);
  const backups = new Map();
  const openBackup = async (name) => {
    if (!backups.has(name)) backups.set(name, fakeSession());
    return backups.get(name);
  };
  const stage = {
    session: staged,
    login: { user: { id: "new" } },
    identity: { user: { id: "new", username: "New" } },
    capabilities: { enabled: true, serverInstanceId: "server" },
  };
  t.after(() => {
    store.db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    store,
    primary,
    staged,
    stage,
    expectedProfile: oldProfile,
    openBackup,
    backups,
  };
}
const values = (session) =>
  Object.fromEntries(session.values.map(({ name, value }) => [name, value]));

test("commits staged identity in the existing partition and cleans retired backup", async (t) => {
  const f = fixture(t);
  const result = await promote({ ...f, upstream, origin });
  assert.equal(result.profile.accountId, "new");
  assert.deepEqual(values(f.primary), {
    "zenstream-session-9098": "new-secret",
    "zenstream-refresh-9098": "new-refresh",
    userId: "new",
    username: "New",
  });
  assert.equal(f.store.get("profile:" + upstream, null).accountId, "new");
  assert.equal(f.store.get("auth-cookie-handover:" + upstream, null), null);
  assert.equal(f.store.get("auth-cookie-backups:" + upstream, []).length, 1);
  assert.deepEqual(
    pendingAcknowledgement(f.store, upstream),
    result.acknowledgement,
  );
  await acknowledge(f.store, upstream, result.acknowledgement, f.primary);
  assert.equal(pendingAcknowledgement(f.store, upstream), null);
  await cleanupBackups({ ...f, upstream });
  assert.deepEqual(f.store.get("auth-cookie-backups:" + upstream, []), []);
  assert.equal([...f.backups.values()][0].values.length, 0);
});

test("acknowledgement survives database reopen and is bound to account and server", async (t) => {
  const f = fixture(t);
  const { acknowledgement } = await promote({ ...f, upstream, origin });
  const reopened = new DownloadStore(f.store.directory);
  try {
    assert.deepEqual(
      pendingAcknowledgement(reopened, upstream),
      acknowledgement,
    );
    await assert.rejects(
      acknowledge(
        reopened,
        upstream,
        { ...acknowledgement, accountId: "other" },
        f.primary,
      ),
      /changed/,
    );
    await assert.rejects(
      acknowledge(
        reopened,
        upstream,
        { ...acknowledgement, serverId: "other" },
        f.primary,
      ),
      /changed/,
    );
    assert.deepEqual(
      pendingAcknowledgement(reopened, upstream),
      acknowledgement,
    );
    await acknowledge(reopened, upstream, acknowledgement, f.primary);
    assert.equal(pendingAcknowledgement(reopened, upstream), null);
  } finally {
    reopened.db.close();
  }
});

test("changed primary authentication cookies cannot acknowledge a committed profile", async (t) => {
  const f = fixture(t);
  const { acknowledgement } = await promote({ ...f, upstream, origin });
  f.primary.values.find(
    (cookie) => cookie.name === "zenstream-session-9098",
  ).value = "different-account";
  await assert.rejects(
    acknowledge(f.store, upstream, acknowledgement, f.primary),
    /cookies do not match/,
  );
  assert.deepEqual(pendingAcknowledgement(f.store, upstream), acknowledgement);
});

test("missing unexpired identity cookies retain the acknowledgement", async (t) => {
  const f = fixture(t);
  const { acknowledgement } = await promote({ ...f, upstream, origin });
  f.primary.values.splice(f.primary.values.findIndex((cookie) => cookie.name === "userId"), 1);
  await assert.rejects(acknowledge(f.store, upstream, acknowledgement, f.primary), /cookies do not match/);
  assert.deepEqual(pendingAcknowledgement(f.store, upstream), acknowledgement);
});

test("ordinary restart can acknowledge when session cookies are absent", async (t) => {
  const f = fixture(t);
  const { acknowledgement } = await promote({ ...f, upstream, origin });
  f.primary.values.splice(0, f.primary.values.length, ...f.primary.values.filter((cookie) => !cookie.session));
  await acknowledge(f.store, upstream, acknowledgement, f.primary);
  assert.equal(f.store.get("profile:" + upstream, null).accountId, "new");
});

test("offline acknowledgement does not require cookies that expired during shutdown", async (t) => {
  const f = fixture(t);
  const { acknowledgement } = await promote({ ...f, upstream, origin });
  f.primary.values.splice(0);
  const now = Date.now;
  Date.now = () => now() + 100 * 24 * 60 * 60 * 1000;
  try {
    await acknowledge(f.store, upstream, acknowledgement, f.primary);
    assert.equal(f.store.get("profile:" + upstream, null).accountId, "new");
  } finally { Date.now = now; }
});

for (const phase of [
  "preparing",
  "backup-flushed",
  "prepared",
  "primary-cleared",
  "primary-written",
]) {
  test(`recovers previous profile and cookies after interruption at ${phase}`, async (t) => {
    const f = fixture(t);
    await assert.rejects(
      promote({
        ...f,
        upstream,
        origin,
        checkpoint: async (point) => {
          if (point === phase) throw new Error("simulated interruption");
        },
      }),
    );
    const journal = f.store.get("auth-cookie-handover:" + upstream, null);
    assert.ok(journal);
    assert.equal(JSON.stringify(journal).includes("old-secret"), false);
    assert.deepEqual(f.store.get("profile:" + upstream, null), oldProfile);
    assert.equal(await recover({ ...f, upstream, origin }), true);
    assert.deepEqual(values(f.primary), {
      "zenstream-session-9098": "old-secret",
      "zenstream-refresh-9098": "old-refresh",
    });
    assert.deepEqual(f.store.get("profile:" + upstream, null), oldProfile);
    assert.equal(f.store.get("offline:" + upstream, false), true);
    assert.equal(await recover({ ...f, upstream, origin }), false);
  });
}

test("rejects staged account mismatch before changing the old profile", async (t) => {
  const f = fixture(t);
  f.stage.identity.user.id = "other";
  await assert.rejects(promote({ ...f, upstream, origin }), /staged identity/);
  assert.equal(values(f.primary)["zenstream-session-9098"], "old-secret");
  assert.equal(f.store.get("auth-cookie-handover:" + upstream, null), null);
});

test("rejects account changes that happened while credentials were staged", async (t) => {
  const f = fixture(t);
  f.store.set("profile:" + upstream, { accountId: "other", scope: "other" });
  await assert.rejects(promote({ ...f, upstream, origin }), /state changed/);
  assert.equal(values(f.primary)["zenstream-session-9098"], "old-secret");
  assert.equal(f.store.get("auth-cookie-handover:" + upstream, null), null);
});

test("refuses a tampered backup and retains the recovery marker", async (t) => {
  const f = fixture(t);
  await assert.rejects(
    promote({
      ...f,
      upstream,
      origin,
      checkpoint: async (point) => {
        if (point === "primary-cleared") throw Error("crash");
      },
    }),
  );
  [...f.backups.values()][0].values[0].value = "tampered";
  await assert.rejects(
    recover({ ...f, upstream, origin }),
    /backup could not be verified/,
  );
  assert.ok(f.store.get("auth-cookie-handover:" + upstream, null));
  assert.deepEqual(f.store.get("profile:" + upstream, null), oldProfile);
});

test("does not restore prior credentials after logout or account state changes", async (t) => {
  const f = fixture(t);
  await assert.rejects(
    promote({
      ...f,
      upstream,
      origin,
      checkpoint: async (point) => {
        if (point === "primary-cleared") throw Error("crash");
      },
    }),
  );
  f.store.set("logout-cleanup:" + upstream, true);
  f.store.set("profile:" + upstream, null);
  await assert.rejects(recover({ ...f, upstream, origin }), /state changed/);
  assert.deepEqual(values(f.primary), {});
});

test("restores a prepared handover after the loopback port changes", async (t) => {
  const f = fixture(t);
  await assert.rejects(
    promote({
      ...f,
      upstream,
      origin,
      checkpoint: async (point) => {
        if (point === "primary-written") throw Error("crash");
      },
    }),
  );
  await recover({ ...f, upstream, origin: "http://127.0.0.1:45678" });
  assert.equal(values(f.primary)["zenstream-session-9098"], "old-secret");
  assert.deepEqual(f.store.get("profile:" + upstream, null), oldProfile);
});

test("retains journal and restores old cookies after a profile commit failure", async (t) => {
  const f = fixture(t);
  const original = f.store.set.bind(f.store);
  let failed = false;
  f.store.set = (key, value) => {
    if (
      !failed &&
      key === "profile:" + upstream &&
      value?.accountId === "new"
    ) {
      failed = true;
      throw Error("disk failure");
    }
    return original(key, value);
  };
  await assert.rejects(promote({ ...f, upstream, origin }), /disk failure/);
  assert.equal(
    f.store.get("auth-cookie-handover:" + upstream, null).phase,
    "prepared",
  );
  await recover({ ...f, upstream, origin });
  assert.equal(values(f.primary)["zenstream-session-9098"], "old-secret");
  assert.deepEqual(f.store.get("profile:" + upstream, null), oldProfile);
});

test("retries recovery after a primary cookie flush failure", async (t) => {
  const f = fixture(t);
  const originalFlush = f.primary.cookies.flushStore;
  let calls = 0;
  f.primary.cookies.flushStore = async () => {
    if (++calls === 2) throw Error("cookie write failure");
    return originalFlush();
  };
  await assert.rejects(
    promote({ ...f, upstream, origin }),
    /cookie write failure/,
  );
  assert.equal(
    f.store.get("auth-cookie-handover:" + upstream, null).phase,
    "prepared",
  );
  await recover({ ...f, upstream, origin });
  assert.equal(values(f.primary)["zenstream-session-9098"], "old-secret");
});

test("does not clear the primary partition as a backup", async (t) => {
  const f = fixture(t);
  await promote({ ...f, upstream, origin });
  await assert.rejects(
    cleanupBackups({ ...f, upstream, openBackup: async () => f.primary }),
    /not isolated/,
  );
  assert.equal(values(f.primary)["zenstream-session-9098"], "new-secret");
  assert.equal(f.store.get("auth-cookie-backups:" + upstream, []).length, 1);
});
