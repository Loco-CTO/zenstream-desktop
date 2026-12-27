const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createServer } = require("node:http");
const {
  createStagingGateway,
  listen,
  windowHeader,
} = require("../src/gateway.cjs");

test("staging gateway accepts only keyed authentication and identity requests", async (t) => {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    response.end("fixture");
  });
  const address = await listen(server);
  const gateway = await createStagingGateway(() => new URL(address));
  t.after(() => {
    gateway.close();
    server.closeAllConnections();
    server.close();
  });
  const headers = { [windowHeader]: gateway.key };
  for (const [method, path] of [
    ["POST", "/api/auth/browser-login"],
    ["GET", "/api/auth/me"],
    ["GET", "/api/offline/capabilities"],
  ]) {
    assert.equal(
      (await fetch(gateway.origin + path, { method, headers })).status,
      200,
    );
  }
  for (const [method, path] of [
    ["GET", "/api/auth/browser-login"],
    ["POST", "/api/auth/me"],
    ["GET", "/api/auth/me?extra=1"],
    ["GET", "/api/catalog/libraries"],
    ["GET", "/"],
  ]) {
    assert.equal(
      (await fetch(gateway.origin + path, { method, headers })).status,
      403,
    );
  }
  assert.equal((await fetch(gateway.origin + "/api/auth/me")).status, 403);
  assert.deepEqual(requests, [
    "POST /api/auth/browser-login",
    "GET /api/auth/me",
    "GET /api/offline/capabilities",
  ]);
});
