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
