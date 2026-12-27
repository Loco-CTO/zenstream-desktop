// Run with Electron and a disposable FIXTURE_PROFILE; no windows are opened.
const { app, session } = require("electron");
const assert = require("node:assert/strict");
const http = require("node:http");
const {
  createGateway,
  createStagingGateway,
  listen,
  windowHeader,
} = require("../src/gateway.cjs");
const { stageAuthentication } = require("../src/staged-auth.cjs");

app.setPath("userData", process.env.FIXTURE_PROFILE);
app
  .whenReady()
  .then(async () => {
    const upstreamServer = http.createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/auth/browser-login") {
        res.setHeader(
          "set-cookie",
          "zenstream-session=staged; Path=/; HttpOnly; SameSite=Strict",
        );
        res.end(JSON.stringify({ user: { id: "staged-owner" } }));
      } else if (!req.headers.cookie?.includes("zenstream-session=staged")) {
        res.writeHead(401).end();
      } else if (req.url === "/api/auth/me") {
        res.end(JSON.stringify({ user: { id: "staged-owner" } }));
      } else {
        res.end(
          JSON.stringify({ enabled: true, serverInstanceId: "fixture-server" }),
        );
      }
    });
    const upstream = new URL(await listen(upstreamServer));
    const key = "fixture-window-key";
    const gateway = await createGateway(
      () => upstream,
      () => upstream.origin,
      () => true,
      0,
      () => key,
    );
    const stagingGateway = await createStagingGateway(() => upstream);
    assert.equal(
      (
        await fetch(gateway.origin + "/api/auth/me", {
          headers: { [windowHeader]: key },
        })
      ).status,
      503,
    );
    const primary = session.fromPartition(
      "persist:staged-auth-fixture-primary",
    );
    const isolated = session.fromPartition("staged-auth-fixture");
    await primary.cookies.set({
      url: gateway.origin,
      name: "zenstream-session",
      value: "old",
      httpOnly: true,
    });
    const staged = await stageAuthentication({
      session: isolated,
      origin: stagingGateway.origin,
      windowHeader,
      windowKey: stagingGateway.key,
      credentials: { username: "fixture", password: "fixture" },
    });
    assert.equal(staged.identity.user.id, "staged-owner");
    assert.equal(
      (await primary.cookies.get({ url: gateway.origin }))[0].value,
      "old",
    );
    assert.equal(
      (await isolated.cookies.get({ url: gateway.origin }))[0].value,
      "staged",
    );
    await staged.dispose();
    assert.equal(
      (await isolated.cookies.get({ url: gateway.origin })).length,
      0,
    );
    stagingGateway.close();
    gateway.close();
    upstreamServer.closeAllConnections();
    await new Promise((resolve) => upstreamServer.close(resolve));
    console.log(
      "Electron isolated sign-in verified; primary cookie preserved and staging cleared.",
    );
    app.exit(0);
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
