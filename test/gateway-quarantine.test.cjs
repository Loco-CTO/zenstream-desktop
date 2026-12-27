const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createServer } = require("node:http");
const { createGateway, listen, windowHeader } = require("../src/gateway.cjs");

test("gateway quarantine disconnects in-flight requests and refuses new ones", async (t) => {
  let arrived;
  const started = new Promise((resolve) => {
    arrived = resolve;
  });
  let calls = 0;
  const server = createServer((request, response) => {
    calls++;
    if (request.url === "/api/slow") {
      arrived();
      return;
    }
    response.end("new account");
  });
  const address = await listen(server);
  let quarantined = false;
  const gateway = await createGateway(
    () => new URL(address),
    () => address,
    () => quarantined,
    0,
    () => "key",
  );
  t.after(() => {
    gateway.close();
    server.closeAllConnections();
    server.close();
  });
  const headers = { [windowHeader]: "key" };
  const ongoing = fetch(gateway.origin + "/api/slow", { headers }).then(
    (response) => response.status,
    () => 0,
  );
  await started;
  quarantined = true;
  gateway.disconnect();
  assert.notEqual(await ongoing, 200);
  assert.equal(
    (await fetch(gateway.origin + "/api/new", { headers })).status,
    503,
  );
  assert.equal(calls, 1);
  quarantined = false;
  assert.equal(
    await (await fetch(gateway.origin + "/api/new", { headers })).text(),
    "new account",
  );
});
