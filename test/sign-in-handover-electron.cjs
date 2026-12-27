// Hidden Electron integration fixture. FIXTURE_PROFILE must be disposable.
const { app, session } = require("electron");
const assert = require("node:assert/strict");
const http = require("node:http");
const { join } = require("node:path");
const {
  createGateway,
  createStagingGateway,
  listen,
  windowHeader,
} = require("../src/gateway.cjs");
const { DownloadStore } = require("../src/store.cjs");
const { stageAuthentication } = require("../src/staged-auth.cjs");
const { signInHandover } = require("../src/sign-in-handover.cjs");
const {
  promote,
  recover,
  acknowledge,
  cleanupBackups,
  pendingAcknowledgement,
} = require("../src/cookie-handover.cjs");

app.setPath("userData", process.env.FIXTURE_PROFILE);
app
  .whenReady()
  .then(async () => {
    const server = http.createServer(async (request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url === "/api/auth/browser-login") {
        let body = "";
        for await (const chunk of request) body += chunk;
        if (JSON.parse(body).password !== "fixture-correct") {
          response.writeHead(401).end("{}");
          return;
        }
        response.setHeader(
          "set-cookie",
          "zenstream-session=new-fixture; Path=/; HttpOnly; SameSite=Strict",
        );
        response.end(JSON.stringify({ user: { id: "new", username: "New" } }));
      } else if (
        !request.headers.cookie?.includes("zenstream-session=new-fixture")
      ) {
        response.writeHead(401).end("{}");
      } else if (request.url === "/api/auth/me") {
        response.end(JSON.stringify({ user: { id: "new", username: "New" } }));
      } else {
        response.end(
          JSON.stringify({ enabled: true, serverInstanceId: "fixture-server" }),
        );
      }
    });
    const upstream = new URL(await listen(server));
    const store = new DownloadStore(join(process.env.FIXTURE_PROFILE, "store"));
    const upstreamKey = upstream.href;
    const oldProfile = {
      scope: "old-scope",
      accountId: "old",
      serverId: "fixture-server",
    };
    store.set("profile:" + upstreamKey, oldProfile);
    let quarantined = false;
    const primaryKey = "fixture-window-key";
    const gateway = await createGateway(
      () => upstream,
      () => upstream.origin,
      () => quarantined,
      0,
      () => primaryKey,
    );
    const primary = session.fromPartition("persist:fixture-primary");
    await primary.cookies.set({
      url: gateway.origin,
      name: "zenstream-session",
      value: "old-fixture",
      httpOnly: true,
    });
    await primary.cookies.flushStore();
    const openBackup = async (name) => session.fromPartition(name);
    const stageLogin = async (password) => {
      const temporary = await createStagingGateway(() => upstream);
      const isolated = session.fromPartition("fixture-stage-" + password);
      try {
        if (password === "fixture-network") temporary.close();
        const stage = await stageAuthentication({
          session: isolated,
          origin: temporary.origin,
          windowHeader,
          windowKey: temporary.key,
          credentials: { username: "fixture", password },
        });
        const dispose = stage.dispose;
        stage.dispose = async () => {
          try {
            await dispose();
          } finally {
            temporary.close();
          }
        };
        return stage;
      } catch (error) {
        temporary.close();
        throw error;
      }
    };
    const argumentsFor = (password) => ({
      store,
      upstream: upstreamKey,
      origin: gateway.origin,
      primary,
      openBackup,
      stageLogin: () => stageLogin(password),
      assertCurrent: () => {},
      assertAcknowledgement: (received, expected) =>
        assert.deepEqual(received, expected),
      enterQuarantine: () => {
        quarantined = true;
        gateway.disconnect();
      },
      synchronizeProfile: () => {},
      leaveQuarantine: () => {
        quarantined = false;
      },
      promote,
      recover,
      acknowledge,
      cleanupBackups,
    });
    await assert.rejects(signInHandover(argumentsFor("fixture-wrong")), /401/);
    assert.deepEqual(store.get("profile:" + upstreamKey), oldProfile);
    assert.equal(
      (await primary.cookies.get({ name: "zenstream-session" }))[0].value,
      "old-fixture",
    );
    await assert.rejects(signInHandover(argumentsFor("fixture-network")));
    assert.deepEqual(store.get("profile:" + upstreamKey), oldProfile);
    assert.equal(
      (await primary.cookies.get({ name: "zenstream-session" }))[0].value,
      "old-fixture",
    );
    const pending = await signInHandover(argumentsFor("fixture-correct"));
    assert.equal(quarantined, true);
    assert.equal(store.get("profile:" + upstreamKey).accountId, "new");
    assert.equal(
      (await primary.cookies.get({ name: "zenstream-session" }))[0].value,
      "new-fixture",
    );
    assert.equal(
      (
        await fetch(gateway.origin + "/api/auth/me", {
          headers: { [windowHeader]: primaryKey },
        })
      ).status,
      503,
    );
    assert.equal(pendingAcknowledgement(store, upstreamKey).accountId, "new");
    await pending.acknowledge(pending.acknowledgement);
    assert.equal(quarantined, false);
    assert.equal(pendingAcknowledgement(store, upstreamKey), null);
    gateway.close();
    store.db.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    console.log(
      "Fixture verified failed login preservation and quarantined account handover.",
    );
    app.exit(0);
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
