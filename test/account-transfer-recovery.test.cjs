const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { once } = require("node:events");
const { mkdtemp, mkdir, writeFile, readFile, rm } = require("node:fs/promises");
const { createServer } = require("node:http");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { DesktopDownloads } = require("../src/downloads.cjs");

const id = (number) => "00000000-0000-4000-8000-" + String(number).padStart(12, "0");
const media = (id) => new Request("zenstream-local://downloads/" + id + "/media");

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), "zs-account-transfer-"));
  const committed = { version: 1, operationId: id(100), serverInstanceId: "server",
    destinationAccountId: "destination", state: "committed",
    committedAt: "2026-12-27T17:00:00Z", transferred: { favorites: 2 } };
  const remote = { accountId: "destination", serverId: "server", receiptStatus: 200,
    receipt: committed, receiptRequests: 0 };
  const server = createServer(async (request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.headers.cookie !== "zenstream-session=fixture") {
      response.writeHead(401).end("{}");
    } else if (request.url === "/srv/api/auth/me") {
      response.end(JSON.stringify({ user: { id: remote.accountId } }));
    } else if (request.url === "/srv/api/offline/capabilities") {
      response.end(JSON.stringify({ enabled: true, serverInstanceId: remote.serverId }));
    } else if (request.url === "/srv/api/account/consolidation-preparations/" + id(100) + "/receipt") {
      remote.receiptRequests++;
      response.writeHead(remote.receiptStatus).end(JSON.stringify(remote.receipt));
    } else if (request.url === "/srv/api/account/consolidation-preparations") {
      response.end(JSON.stringify({ preparations: [{
        operationId: id(100), serverInstanceId: "server", state: "preparing",
        sourceAccountId: "source", destinationAccountId: "destination",
      }] }));
    } else if (request.url?.endsWith("/recover-device")) {
      const bytes = [];
      for await (const part of request) bytes.push(part);
      const body = JSON.parse(Buffer.concat(bytes).toString());
      const answer = remote.native?.(request.url.split("/").at(-1), body, request.headers);
      response.writeHead(answer?.status ?? 404).end(JSON.stringify(answer?.body ?? {}));
    } else {
      response.writeHead(404).end("{}");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const upstream = new URL("http://127.0.0.1:" + server.address().port + "/srv/");
  const options = {
    directory, upstream, origin: "http://127.0.0.1:40000", changed() {},
    cookies: { get: async () => [{ name: "zenstream-session", value: "fixture" }] },
  };
  let client;
  const reopen = () => {
    if (client) {
      client.stop();
      client.store.db.close();
    }
    client = new DesktopDownloads(options);
    return client;
  };
  t.after(async () => {
    client.stop();
    client.store.db.close();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  reopen();
  const source = JSON.stringify(["server", "source", upstream.href]);
  const destination = JSON.stringify(["server", "destination", upstream.href]);
  const signIn = (accountId, scope) => {
    client.profile = { accountId, scope, serverId: "server", username: accountId };
    client.store.set(client.profileKey, client.profile);
    client.authenticated = true;
  };
  const save = async (scope, id, itemId, bytes) => {
    const root = join(directory, "assets");
    const folder = client.store.folder(id, root);
    await mkdir(folder, { recursive: true });
    const path = join(folder, "media");
    await writeFile(path, bytes);
    client.store.write(scope, { id, itemId, status: "saved", root, total: bytes.length,
      files: { media: true, subtitles: [] }, mime: "video/mp4", resumeAt: 143, favorite: true });
    return path;
  };
  const receipt = { id: id(100), upstream: upstream.href, serverId: "server",
    sourceAccountId: "source", destinationAccountId: "destination", sourceCursor: null, downloads: [] };
  signIn("destination", destination);
  return { reopen, signIn, save, remote, source, destination, receipt, get client() { return client; } };
}

test("historical staged journals recover only a verified committed destination plan", async (t) => {
  const fixture = await setup(t);
  const { save, source, destination, signIn, remote } = fixture;
  const path = await save(source, id(1), "film", "local bytes");
  const client = fixture.client;
  const deviceId = client.store.installationDeviceId(client.upstream.href);
  const cursor = { deviceId, sequence: 0, acknowledgedOperationId: null };
  const journal = {
    id: id(100), upstream: client.upstream.href, serverId: "server", deviceId,
    sourceAccountId: "source", destinationAccountId: "destination",
    sourceScope: source, destinationScope: destination, stageId: id(101), stageSecret: "fixture-secret",
    sourceCursor: cursor, destinationCursor: cursor,
    downloads: [{ itemId: "film", sourceId: id(1), destinationId: null, choice: "move" }],
  };
  const { id: operationId, serverId, sourceAccountId, destinationAccountId,
    sourceCursor, destinationCursor, downloads } = journal;
  journal.inventoryDigest = createHash("sha256").update(JSON.stringify({
    id: operationId, serverId, sourceAccountId, destinationAccountId, deviceId,
    sourceCursor, destinationCursor, downloads,
  })).digest("hex");
  client.store.set(client.accountTransfer.key, journal);
  assert.equal(client.accountTransfer.stage, undefined);
  remote.accountId = "source";
  signIn("source", source);
  client.checkpoint(id(1), 1, 2, false);
  assert.equal(client.store.get("sync:" + source, null), null);
  await assert.rejects(client.action(id(1), "remove"), /staged/);
  remote.accountId = "destination";
  const reopened = fixture.reopen();
  signIn("destination", destination);
  let recovery = "pending";
  let wrongDigest = false;
  remote.native = (action, body, headers) => {
    assert.equal(action, "recover-device");
    assert.equal(headers.origin, reopened.upstream.origin);
    assert.equal(body.stageSecret, journal.stageSecret);
    return { status: 200, body: {
      version: 1, operationId, serverInstanceId: serverId, sourceAccountId, destinationAccountId,
      state: recovery, deviceId, stageId: journal.stageId,
      inventoryDigest: wrongDigest ? "unmatched" : journal.inventoryDigest, sourceCursor, destinationCursor,
    } };
  };
  await reopened.accountTransfer.recover();
  assert.equal(reopened.store.list(destination).length, 0);
  recovery = "committed";
  wrongDigest = true;
  await reopened.accountTransfer.recover();
  assert.equal(reopened.store.list(destination).length, 0);
  assert.equal(reopened.accountTransfer.hasStage(), true);
  wrongDigest = false;
  await reopened.accountTransfer.recover();
  assert.equal(reopened.accountTransfer.hasStage(), false);
  assert.equal(reopened.store.list(source).length, 0);
  assert.equal(await readFile(path, "utf8"), "local bytes");
  const finalClient = fixture.reopen();
  remote.receiptStatus = 503;
  assert.equal(await (await finalClient.local(media(id(1)))).text(), "local bytes");
});

test("download handover rolls back before its receipt and replays after reopening SQLite", async (t) => {
  const fixture = await setup(t);
  const { save, source, destination, receipt, signIn, remote } = fixture;
  const path = await save(source, id(1), "first", "fixture bytes");
  await save(source, id(2), "second", "more bytes");
  receipt.downloads = [
    { itemId: "first", sourceId: id(1), destinationId: null, choice: "move" },
    { itemId: "second", sourceId: id(2), destinationId: null, choice: "move" },
  ];
  fixture.client.store.db.exec(`
    CREATE TRIGGER interrupt_receipt BEFORE INSERT ON settings
    WHEN NEW.key LIKE 'account-transfer:%'
    BEGIN SELECT RAISE(ABORT, 'receipt could not be saved'); END;
  `);
  await assert.rejects(fixture.client.recoverAccountTransfer(receipt), /receipt could not be saved/);
  let client = fixture.reopen();
  assert.equal(client.store.list(source).length, 2);
  assert.equal(client.store.list(destination).length, 0);
  assert.equal(await readFile(path, "utf8"), "fixture bytes");
  client.store.db.exec("DROP TRIGGER interrupt_receipt");
  await assert.rejects(client.recoverAccountTransfer(receipt), /Sign in to the destination/);
  signIn("destination", destination);
  const result = await client.recoverAccountTransfer(receipt);
  assert.equal(result.replayed, false);
  assert.equal(client.store.list(source).length, 0);
  assert.equal(client.snapshot().entries.find((entry) => entry.id === id(1)).resumeAt, 0);
  assert.equal(client.snapshot().entries.find((entry) => entry.id === id(1)).favorite, false);
  client.store.write(source, { id: id(1), itemId: "first", resumeAt: 999 });
  assert.equal(client.store.find(destination, id(1)).resumeAt, 0);
  assert.equal(await (await client.local(media(id(1)))).text(), "fixture bytes");

  client = fixture.reopen();
  remote.receiptStatus = 503;
  assert.equal(await (await client.local(media(id(1)))).text(), "fixture bytes");
  signIn("destination", destination);
  await assert.rejects(client.recoverAccountTransfer(receipt), /returned 503/);
  assert.equal(await (await client.local(media(id(1)))).text(), "fixture bytes");
  remote.receiptStatus = 200;
  receipt.downloads.reverse();
  assert.deepEqual(await client.recoverAccountTransfer(receipt), { ...result, replayed: true });
  await assert.rejects(client.recoverAccountTransfer({ ...receipt, downloads: [] }), /receipt does not match/);
  signIn("source", source);
  assert.equal((await client.local(media(id(1)))).status, 404);
  assert.equal(await readFile(path, "utf8"), "fixture bytes");
});

test("reviewed collision preserves both file variants and hides the archived ID", async (t) => {
  const { client, save, source, destination, receipt } = await setup(t);
  const firstSource = await save(source, id(1), "first", "first source");
  const firstDestination = await save(destination, id(2), "first", "first destination");
  const secondSource = await save(source, id(3), "second", "second source");
  const secondDestination = await save(destination, id(4), "second", "second destination");
  receipt.downloads = [
    { itemId: "first", sourceId: id(1), destinationId: null, choice: "move" },
    { itemId: "second", sourceId: id(3), destinationId: id(4), choice: "keep-destination" },
  ];
  await assert.rejects(client.recoverAccountTransfer(receipt), /inventory differs/);
  assert.equal(client.store.list(source).length, 2);
  assert.equal(client.store.list(destination).length, 2);

  receipt.downloads[0].destinationId = id(2);
  receipt.downloads[0].choice = "keep-source";
  const result = await client.recoverAccountTransfer(receipt);
  assert.deepEqual(result.downloads, [
    { itemId: "first", activeId: id(1), archivedId: id(2) },
    { itemId: "second", activeId: id(4), archivedId: id(3) },
  ]);
  assert.equal(await (await client.local(media(id(1)))).text(), "first source");
  assert.equal(await (await client.local(media(id(4)))).text(), "second destination");
  assert.equal((await client.local(media(id(2)))).status, 404);
  assert.equal((await client.local(media(id(3)))).status, 404);
  assert.deepEqual(await Promise.all([
    firstSource, firstDestination, secondSource, secondDestination,
  ].map((path) => readFile(path, "utf8"))), [
    "first source", "first destination", "second source", "second destination",
  ]);
  assert.equal(client.store.db.prepare("SELECT COUNT(*) AS count FROM downloads").get().count, 4);
});

test("account transfer requires matching session, server, origin and an exact drained source cursor", async (t) => {
  const { client, save, source, destination, receipt, remote } = await setup(t);
  await save(source, id(1), "film", "bytes");
  receipt.downloads = [{ itemId: "film", sourceId: id(1), destinationId: null, choice: "move" }];
  receipt.sourceCursor = { deviceId: "source-sync", sequence: 1 };
  const state = { deviceId: "source-sync", sequence: 1, pending: [{ id: id(3), sequence: 1 }] };
  client.store.set("sync:" + source, state);
  await assert.rejects(client.recoverAccountTransfer({ ...receipt, upstream: client.upstream.origin + "/" }),
    /Invalid account transfer plan/);
  remote.serverId = "wrong-server";
  await assert.rejects(client.recoverAccountTransfer(receipt), /could not be verified/);
  remote.serverId = "server";
  remote.accountId = "source";
  await assert.rejects(client.recoverAccountTransfer(receipt), /could not be verified/);
  remote.accountId = "destination";
  await assert.rejects(client.recoverAccountTransfer(receipt), /progress has not been reconciled/);
  assert.deepEqual(client.store.get("sync:" + source), state);
  const drained = { ...state, pending: [] };
  client.store.set("sync:" + source, drained);
  await assert.rejects(client.recoverAccountTransfer({
    ...receipt, sourceCursor: { ...receipt.sourceCursor, sequence: 0 },
  }), /progress has not been reconciled/);
  const destinationQueue = { deviceId: "destination-sync", sequence: 9, pending: [] };
  client.store.set("sync:" + destination, destinationQueue);
  await client.recoverAccountTransfer(receipt);
  assert.deepEqual(client.store.get("sync:" + source), drained);
  assert.deepEqual(client.store.get("sync:" + destination), destinationQueue);
});

test("only the matching authenticated committed server receipt permits an ownership write", async (t) => {
  const { client, save, source, destination, receipt, remote } = await setup(t);
  await save(source, id(1), "film", "bytes");
  receipt.downloads = [{ itemId: "film", sourceId: id(1), destinationId: null, choice: "move" }];
  const committed = remote.receipt;
  const unchanged = () => {
    assert.equal(client.store.get("account-transfer:" + receipt.id, null), null);
    assert.equal(client.store.list(source).length, 1);
    assert.equal(client.store.list(destination).length, 0);
  };
  for (const [label, status] of [["missing", 404], ["unauthorized", 401]]) {
    await t.test(label, async () => {
      remote.receiptStatus = status;
      await assert.rejects(client.recoverAccountTransfer(receipt), new RegExp("returned " + status));
      unchanged();
    });
  }
  remote.receiptStatus = 200;
  for (const [label, patch] of [
    ["wrong operation", { operationId: id(101) }],
    ["wrong destination", { destinationAccountId: "third-account" }],
    ["wrong server", { serverInstanceId: "another-server" }],
    ["not committed", { state: "pending" }],
    ["unsupported version", { version: 2 }],
    ["malformed timestamp", { committedAt: "yesterday" }],
    ["malformed summary", { transferred: { favorites: -1 } }],
  ]) {
    await t.test(label, async () => {
      remote.receipt = { ...committed, ...patch };
      await assert.rejects(client.recoverAccountTransfer(receipt), /committed account transfer could not be verified/);
      unchanged();
    });
  }
  remote.receipt = committed;
  assert.equal((await client.recoverAccountTransfer(receipt)).replayed, false);
  assert.equal(remote.receiptRequests, 10);
  assert.equal(client.store.list(source).length, 0);
  assert.equal(await (await client.local(media(id(1)))).text(), "bytes");
});
