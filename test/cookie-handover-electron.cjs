// Run twice with an isolated FIXTURE_PROFILE: FIXTURE_PHASE=crash then recover.
const { app, session } = require("electron");
const { mkdirSync } = require("node:fs");
const { join } = require("node:path");
const assert = require("node:assert/strict");
const { DownloadStore } = require("../src/store.cjs");
const {
  promote,
  recover,
  cleanupBackups,
  pendingAcknowledgement,
  acknowledge,
} = require("../src/cookie-handover.cjs");
const profileDirectory = process.env.FIXTURE_PROFILE;
mkdirSync(profileDirectory, { recursive: true });
app.setPath("userData", profileDirectory);
const origin = ["recover", "verify-commit"].includes(process.env.FIXTURE_PHASE)
  ? "http://127.0.0.1:45678"
  : "http://127.0.0.1:12345";
const upstream = "http://fixture-server.test/";

app
  .whenReady()
  .then(async () => {
    const store = new DownloadStore(join(profileDirectory, "offline"));
    const primary = session.fromPartition("persist:fixture-primary");
    const openBackup = async (name) => session.fromPartition(name);
    if (["crash", "commit"].includes(process.env.FIXTURE_PHASE)) {
      store.set("profile:" + upstream, {
        accountId: "old",
        serverId: "fixture-server",
        scope: "fixture-old",
      });
      store.set("offline:" + upstream, true);
      await primary.cookies.set({
        url: origin + "/",
        name: "zenstream-session-9098",
        value: "old-session",
        path: "/",
        httpOnly: true,
        sameSite: "strict",
      });
      await primary.cookies.set({
        url: origin + "/api/auth/refresh",
        name: "zenstream-refresh-9098",
        value: "old-refresh",
        path: "/api/auth/refresh",
        httpOnly: true,
        sameSite: "strict",
        expirationDate: Date.now() / 1000 + 3600,
      });
      await primary.cookies.flushStore();
      const staged = session.fromPartition("fixture-temporary-stage");
      await staged.cookies.set({
        url: origin + "/",
        name: "zenstream-session-9098",
        value: "new-session",
        path: "/",
        httpOnly: true,
        sameSite: "strict",
        expirationDate: Date.now() / 1000 + 3600,
      });
      await promote({
        store,
        upstream,
        origin,
        primary,
        openBackup,
        expectedProfile: store.get("profile:" + upstream, null),
        stage: {
          session: staged,
          login: { user: { id: "new" } },
          identity: { user: { id: "new", username: "New" } },
          capabilities: { enabled: true, serverInstanceId: "fixture-server" },
        },
        checkpoint: async (point) => {
          if (
            process.env.FIXTURE_PHASE === "crash" &&
            point === "primary-written"
          )
            process.exit(47);
        },
      });
      if (process.env.FIXTURE_PHASE === "commit") {
        process.exit(48);
        return;
      }
      throw new Error("Crash checkpoint was not reached.");
    }
    if (process.env.FIXTURE_PHASE === "verify-commit") {
      assert.equal(store.get("profile:" + upstream, null).accountId, "new");
      assert.equal(store.get("auth-cookie-handover:" + upstream, null), null);
      const pending = pendingAcknowledgement(store, upstream);
      assert.equal(pending.accountId, "new");
      assert.equal(pending.serverId, "fixture-server");
      const actual = Object.fromEntries(
        (await primary.cookies.get({})).map(({ name, value }) => [name, value]),
      );
      assert.deepEqual(actual, {
        "zenstream-session-9098": "new-session",
        userId: "new",
        username: "New",
      });
      await acknowledge(store, upstream, pending, primary);
      assert.equal(pendingAcknowledgement(store, upstream), null);
      await cleanupBackups({ store, upstream, primary, openBackup });
      assert.deepEqual(store.get("auth-cookie-backups:" + upstream, []), []);
      store.db.close();
      console.log(
        "Committed new account and identity cookies survived forced process exit; backup cleanup passed.",
      );
      app.exit(0);
      return;
    }
    assert.equal(store.get("profile:" + upstream, null).accountId, "old");
    assert.equal(
      store.get("auth-cookie-handover:" + upstream, null).phase,
      "prepared",
    );
    await recover({ store, upstream, origin, primary, openBackup });
    const actual = Object.fromEntries(
      (await primary.cookies.get({})).map(({ name, value }) => [name, value]),
    );
    assert.deepEqual(actual, {
      "zenstream-session-9098": "old-session",
      "zenstream-refresh-9098": "old-refresh",
    });
    assert.equal(store.get("profile:" + upstream, null).accountId, "old");
    assert.equal(store.get("offline:" + upstream, false), true);
    await cleanupBackups({ store, upstream, primary, openBackup });
    assert.deepEqual(store.get("auth-cookie-backups:" + upstream, []), []);
    store.db.close();
    console.log(
      "Recovered old account and both cookies after forced process exit and loopback port change; backup cleanup passed.",
    );
    app.exit(0);
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
