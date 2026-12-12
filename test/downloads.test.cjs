const assert = require("node:assert/strict");
const test = require("node:test");
const { randomBytes } = require("node:crypto");
const { mkdtemp, rm } = require("node:fs/promises");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { setTimeout: delay } = require("node:timers/promises");
const { DesktopDownloads, byteRange } = require("../src/downloads.cjs");
const { listen } = require("../src/gateway.cjs");
const { previewServer } = require("./preview-server.cjs");

async function until(check) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(40);
  }
  assert.ok(check(), "Timed out waiting for download state.");
}

test("local byte ranges accept seeking and suffixes and reject malformed requests", () => {
  assert.deepEqual(byteRange(null, 50), { start: 0, end: 49, status: 200 });
  assert.deepEqual(byteRange("bytes=4-12", 50), {
    start: 4,
    end: 12,
    status: 206,
  });
  assert.deepEqual(byteRange("bytes=-5", 50), {
    start: 45,
    end: 49,
    status: 206,
  });
  assert.equal(byteRange("bytes=50-", 50), null);
  assert.equal(byteRange("bytes=0-4,8-9", 50), null);
});

test("downloads resume from disk and play with subtitles after restarting offline", async (context) => {
  const bytes = randomBytes(550_000);
  const { server, transfers, sync } = previewServer({
    video: bytes,
    artwork: Buffer.from("artwork"),
    slow: true,
  });
  const address = await listen(server);
  const directory = await mkdtemp(join(tmpdir(), "zenstream-downloads-"));
  const settings = {
    upstream: new URL(address),
    origin: address,
    directory,
    changed() {},
    cookies: {
      get: async () => [{ name: "zenstream-session", value: "preview-only" }],
    },
  };
  const desktop = new DesktopDownloads(settings);
  let restored;
  context.after(async () => {
    desktop.stop();
    restored?.stop();
    server.closeAllConnections();
    server.close();
    desktop.store.db.close();
    restored?.store.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  await desktop.probe();
  assert.equal(desktop.snapshot().authenticated, true);
  await desktop.enqueue({
    Id: "llama-drama",
    Name: "Llama Drama",
    Type: "Episode",
    SeriesId: "caminandes",
    SeriesName: "Caminandes",
  });
  await until(() => desktop.snapshot().entries[0]?.received >= 2 * 48 * 1024);
  const id = desktop.snapshot().entries[0].id;
  await desktop.action(id, "pause");
  assert.equal(desktop.snapshot().entries[0].status, "paused");
  await desktop.action(id, "retry");
  await until(() => desktop.snapshot().entries[0]?.status === "saved");
  assert.ok(
    transfers.some(({ start }) => start > 0),
    "resumed download should request a range",
  );
  await desktop.setOffline(true);
  desktop.stop();
  restored = new DesktopDownloads(settings);
  const snapshot = restored.snapshot();
  assert.equal(snapshot.offline, true);
  assert.equal(snapshot.entries.length, 1);
  const entry = snapshot.entries[0];
  const response = await restored.local(
    new Request(entry.url, { headers: { Range: "bytes=1000-1010" } }),
  );
  assert.equal(response.status, 206);
  assert.deepEqual(
    Buffer.from(await response.arrayBuffer()),
    bytes.subarray(1000, 1011),
  );
  const subtitles = await restored.local(new Request(entry.subtitles[0].url));
  assert.match(await subtitles.text(), /WEBVTT/);
  restored.checkpoint(id, 22, 90, false);
  assert.equal(restored.snapshot().entries[0].resumeAt, 22);
  await restored.setOffline(false);
  await until(() =>
    sync.some(
      (operation) =>
        operation.targetId === "llama-drama" &&
        operation.payload.positionSeconds === 22,
    ),
  );
  await restored.lock();
  assert.equal(restored.snapshot().entries.length, 0);
  assert.equal((await restored.local(new Request(entry.url))).status, 404);
});
