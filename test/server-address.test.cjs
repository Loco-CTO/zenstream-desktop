const assert = require("node:assert/strict");
const test = require("node:test");
const { createServer } = require("node:http");
const { mkdtemp, rm } = require("node:fs/promises");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { listen, createGateway, windowHeader } = require("../src/gateway.cjs");
const { DownloadStore } = require("../src/store.cjs");
const {
  checkServerAddress,
  readServerAddress,
  saveServerAddress,
  stageServerAddress,
} = require("../src/server-address.cjs");

test("preserves the migrated device ID on restart and keeps server identities separate", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "zenstream-device-"));
  let store = new DownloadStore(directory);
  context.after(async () => {
    store.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  const home = "https://home.invalid/";
  const work = "https://work.invalid/";
  assert.equal(
    store.resolveDeviceId(home, "existing-rc2-device"),
    "existing-rc2-device",
  );
  const workId = store.resolveDeviceId(work, "browser-ephemeral");
  assert.match(workId, /^[a-f0-9-]{36}$/i);
  store.db.close();
  store = new DownloadStore(directory);
  assert.equal(
    store.resolveDeviceId(home, "new-loopback-origin"),
    "existing-rc2-device",
  );
  assert.equal(store.resolveDeviceId(work, "browser-ephemeral"), workId);
});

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

test("legacy address, offline switching, rename, deduplication and shortcut removal", async (context) => {
  const {
    serverProfiles,
    resolveServerAddress,
    forgetServer,
  } = require("../src/server-address.cjs");
  const { writeFile } = require("node:fs/promises");
  const directory = await mkdtemp(join(tmpdir(), "zenstream-profiles-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "server-address");
  const home = new URL("https://home.invalid/");
  const work = new URL("https://home.invalid/work");
  await writeFile(file, home.href);
  await saveServerAddress(file, work, " Work ", home);
  assert.equal((await readServerAddress(file)).href, work.href);
  assert.equal((await resolveServerAddress(file, home.href)).href, home.href);
  await saveServerAddress(file, home, "Home");
  await saveServerAddress(file, home);
  assert.deepEqual(await serverProfiles(file), [
    { address: home.href, name: "Home" },
    { address: work.href, name: "Work" },
  ]);
  await assert.rejects(forgetServer(file, home.href, home), /Switch/);
  await forgetServer(file, work.href, home);
  assert.deepEqual(await serverProfiles(file), [
    { address: home.href, name: "Home" },
  ]);
  await assert.rejects(
    resolveServerAddress(file, "file:///bad"),
    /full address/,
  );
});

test("only development forwards same-origin Next hot reload upgrades", async (context) => {
  const server = createServer();
  const seen = [];
  server.on("upgrade", (req, socket) => {
    seen.push(req.url);
    socket.destroy();
  });
  const web = await listen(server);
  context.after(() => server.close());
  for (const development of [false, true]) {
    const gateway = await createGateway(
      () => null,
      () => web,
      () => true,
      0,
      undefined,
      development,
    );
    context.after(gateway.close);
    for (const [url, origin] of [
      ["/_next/hmr?id=1", gateway.origin],
      ["/_next/hmr", "http://example.org"],
      ["/other", gateway.origin],
    ]) {
      await new Promise((resolve) => {
        const req = require("node:http").get(gateway.origin + url, {
          headers: { origin, connection: "Upgrade", upgrade: "websocket" },
        });
        req.on("error", resolve);
      });
    }
    assert.deepEqual(seen, development ? ["/_next/hmr?id=1"] : []);
  }
});

test("server selection can be discarded without changing the current profile", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "zenstream-address-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "server-address");
  const current = new URL("https://current.invalid/");
  const target = new URL("https://replacement.invalid/");
  await saveServerAddress(file, current, "Current");

  const stage = () => stageServerAddress(file, target, "Replacement", current);
  const cancelled = await stage();
  assert.equal((await readServerAddress(file)).href, current.href);
  await cancelled.discard();
  assert.equal((await readServerAddress(file)).href, current.href);

  const validated = await stage();
  validated.commit();
  assert.equal((await readServerAddress(file)).href, target.href);
});
