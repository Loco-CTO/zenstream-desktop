const assert = require("node:assert/strict");
const test = require("node:test");
const { createServer } = require("node:http");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { DesktopDownloads } = require("../src/downloads.cjs");
const { listen } = require("../src/gateway.cjs");

test("invalid replies preserve the complete durable outbox through restart and duplicate replay", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zenstream-sync-ack-"));
  let mode = "partial";
  const seen = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    seen.push(body.operations);
    const acknowledgements = body.operations.map((operation, index) => ({
      id: operation.id,
      sequence: operation.sequence,
      targetId: operation.targetId,
      outcome: index === 0 ? "duplicate" : "privacy_blocked",
    }));
    if (mode === "partial") acknowledgements.pop();
    if (mode === "duplicate") acknowledgements[1] = { ...acknowledgements[0] };
    if (mode === "unknown") acknowledgements[1].id = "unknown";
    if (mode === "sequence") acknowledgements[1].sequence = 99;
    if (mode === "target") acknowledgements[1].targetId = "other";
    if (mode === "outcome") acknowledgements[1].outcome = "pending";
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ historyEpoch: 5, privacyEpoch: mode === "epochs" ? -1 : 6, acknowledgements }));
  });
  const origin = await listen(server);
  const settings = { upstream: new URL(origin), origin, directory, changed() {}, cookies: { get: async () => [] } };
  let client = new DesktopDownloads(settings);
  const openProfile = () => { client.profile = { scope: "fixture", serverId: "server" }; client.authenticated = true; client.offline = false; };
  t.after(async () => { client.stop(); client.store.db.close(); server.closeAllConnections(); server.close(); await rm(directory, { recursive: true, force: true }); });
  openProfile();
  const pending = [
    { id: "1c73cfc9-b145-48b2-b96e-721044ca2c01", sequence: 1, targetId: "first", kind: "checkpoint" },
    { id: "1c73cfc9-b145-48b2-b96e-721044ca2c02", sequence: 2, targetId: "second", kind: "checkpoint" },
  ];
  client.store.set("sync:fixture", { deviceId: "device", sequence: 2, pending });
  client.store.set("epochs:fixture", { historyEpoch: 2, privacyEpoch: 3 });
  for (mode of ["partial", "duplicate", "unknown", "sequence", "target", "outcome", "epochs"]) {
    await client.sync();
    assert.deepEqual(client.store.get("sync:fixture").pending, pending, mode);
    assert.deepEqual(client.store.get("epochs:fixture"), { historyEpoch: 2, privacyEpoch: 3 }, mode);
  }
  client.stop(); client.store.db.close();
  client = new DesktopDownloads(settings); openProfile(); mode = "complete";
  await client.sync();
  assert.ok(seen.every((batch) => JSON.stringify(batch) === JSON.stringify(seen[0])));
  assert.deepEqual(client.store.get("sync:fixture").pending, []);
  assert.deepEqual(client.store.get("epochs:fixture"), { historyEpoch: 5, privacyEpoch: 6 });
});

test("historical download queues bind from a durable acknowledgement after reopen without sending playback history", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zenstream-sync-binding-"));
  const proof = "c".repeat(64);
  const operation = {
    id: "1c73cfc9-b145-48b2-b96e-721044ca2c42",
    sequence: 42,
    kind: "checkpoint",
    targetId: "private-item",
    payload: { positionSeconds: 90 },
  };
  let bindingStatus = 503;
  const observed = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    observed.push([request.url, body, request.headers.origin]);
    if (request.url === "/api/account/sync") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        historyEpoch: 1,
        privacyEpoch: 2,
        acknowledgements: body.operations.map(({ id, sequence, targetId }) => ({
          id, sequence, targetId, outcome: "applied", continuityProof: proof,
        })),
      }));
    } else {
      response.writeHead(bindingStatus, { "content-type": "application/json" });
      response.end(JSON.stringify({
        version: 1, bound: true, serverInstanceId: "server", syncDeviceId: "historical-queue",
      }));
    }
  });
  const origin = await listen(server);
  const settings = { upstream: new URL(origin), origin, directory, changed() {}, cookies: { get: async () => [] } };
  let client = new DesktopDownloads(settings);
  const setup = () => {
    client.profile = { scope: "existing-profile", serverId: "server" };
    client.authenticated = true;
    client.offline = false;
    client.desktopSyncContinuity = true;
  };
  t.after(async () => {
    client.stop();
    client.store.db.close();
    server.closeAllConnections();
    server.close();
    await rm(directory, { recursive: true, force: true });
  });
  setup();
  const installation = client.store.installationDeviceId(client.upstream.href);
  const key = "sync:existing-profile";
  client.store.set(key, { deviceId: "historical-queue", sequence: 42, pending: [operation] });
  await client.sync();
  const continuity = { sequence: 42, operationId: operation.id, continuityProof: proof };
  assert.deepEqual(client.store.get(key), {
    deviceId: "historical-queue", sequence: 42, pending: [], continuity,
  });
  assert.equal(client.boundTransferScope, undefined);
  client.stop();
  client.store.db.close();

  client = new DesktopDownloads(settings);
  setup();
  bindingStatus = 200;
  assert.equal(client.store.installationDeviceId(client.upstream.href), installation);
  await client.sync();
  await client.sync();
  const bindings = observed.filter(([url]) => url.endsWith("/consolidation-device-binding"));
  assert.equal(bindings.length, 2);
  for (const [, body, suppliedOrigin] of bindings) {
    assert.deepEqual(body, { serverInstanceId: "server", syncDeviceId: "historical-queue", ...continuity });
    assert.equal(suppliedOrigin, origin);
  }
  assert.equal(client.store.get(key).deviceId, "historical-queue");
  assert.equal(client.store.get(key).sequence, 42);
  assert.equal(client.boundTransferScope, "existing-profile");
});
