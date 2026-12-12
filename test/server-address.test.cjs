const assert = require("node:assert/strict");
const test = require("node:test");
const { createServer } = require("node:http");
const { mkdtemp, rm } = require("node:fs/promises");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { listen, createGateway, windowHeader } = require("../src/gateway.cjs");
const {
  checkServerAddress,
  readServerAddress,
  saveServerAddress,
} = require("../src/server-address.cjs");

test("checks the Orchestrator address, supports prefixes, and saves successful choices", async (context) => {
  const http = createServer((request, response) => {
    if (request.url === "/zen/api/config") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ apiVersion: 2, catalog: true }));
    } else {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end("<h1>Some other website</h1>");
    }
  });
  const address = await listen(http);
  const directory = await mkdtemp(join(tmpdir(), "zenstream-address-"));
  context.after(async () => {
    http.closeAllConnections();
    http.close();
    await rm(directory, { recursive: true, force: true });
  });
  assert.equal(await readServerAddress(join(directory, "missing")), null);
  await assert.rejects(checkServerAddress(""), /Enter your server address/);
  await assert.rejects(checkServerAddress("file:///something"), /full address/);
  await assert.rejects(checkServerAddress(address), /didn’t return ZenStream/);
  const checked = await checkServerAddress(" " + address + "/zen/ ");
  assert.equal(checked.href, address + "/zen");
  const file = join(directory, "server-address");
  await saveServerAddress(file, checked);
  assert.equal((await readServerAddress(file)).href, checked.href);
});

test("previous windows cannot forward cookies after changing servers", async (context) => {
  let calls = 0;
  const http = createServer((request, response) => {
    calls += 1;
    assert.equal(request.headers[windowHeader], undefined);
    response.end(request.headers.cookie);
  });
  const address = await listen(http);
  let key = "active-window";
  const gateway = await createGateway(
    () => new URL(address),
    () => address,
    () => false,
    0,
    () => key,
  );
  context.after(() => {
    gateway.close();
    http.closeAllConnections();
    http.close();
  });
  const get = (value) =>
    fetch(gateway.origin + "/api/auth/me", {
      headers: { [windowHeader]: value, Cookie: "session=local" },
    });
  assert.equal((await get("stale-window")).status, 403);
  assert.equal(await (await get("active-window")).text(), "session=local");
  key = "new-window";
  assert.equal((await get("active-window")).status, 403);
  assert.equal(calls, 1);
});
