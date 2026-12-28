const assert = require("node:assert/strict");
const test = require("node:test");
const { randomBytes } = require("node:crypto");
const { mkdir, mkdtemp, open, rename, rm, stat, writeFile } = require("node:fs/promises");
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

test("a refreshable access-token expiry keeps the active inventory and local stream", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zenstream-auth-transition-"));
  let access = "valid";
  let account = "owner";
  const connectivity = [];
  const server = require("node:http").createServer((req, res) => {
    const identity = req.url === "/api/auth/me";
    const status = access === "unavailable" ? 503 : identity && access !== "valid" ? 401 : 200;
    res.writeHead(status, {
      "Content-Type": "application/json",
    });
    res.end(JSON.stringify(identity
      ? { user: { id: account, username: "Fixture" } }
      : { enabled: true, serverInstanceId: "fixture" }));
  });
  const origin = await listen(server);
  const client = new DesktopDownloads({
    directory,
    origin,
    upstream: new URL(origin),
    changed() {},
    diagnostics: { record: (event, data) => {
      if (event === "connectivity.changed") connectivity.push(data.state);
    } },
    cookies: {
      get: async ({ url }) => url.endsWith("/api/auth/refresh") && access !== "gone"
        ? [{ name: "zenstream-refresh", value: "fixture-refresh-only" }]
        : [],
    },
  });
  t.after(async () => {
    client.stop();
    server.closeAllConnections();
    server.close();
    client.store.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  await client.probe();
  const scope = client.profile.scope;
  const id = "00000000-0000-4000-8000-000000000001";
  const content = Buffer.from("fixture-download");
  const folder = client.store.folder(id);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "media"), content);
  client.store.write(scope, {
    id, itemId: "fixture-item", status: "saved", total: content.length,
    mime: "video/mp4", files: { media: true, subtitles: [] },
  });
  const range = () => client.local(new Request(`zenstream-local://downloads/${id}/media`, {
    headers: { Range: "bytes=0-6" },
  }));
  const initial = await range();
  assert.equal(initial.status, 206);
  assert.equal(await initial.text(), "fixture");
  access = "expired";
  await client.probe();
  const streaming = await range();
  assert.deepEqual(
    { entry: client.snapshot().entries[0]?.id, rangeStatus: streaming.status },
    { entry: id, rangeStatus: 206 },
  );
  assert.equal(await streaming.text(), "fixture");
  client.expireAuthentication("another-user");
  assert.equal(client.snapshot().entries[0]?.id, id);
  access = "unavailable";
  await client.probe();
  await client.probe();
  assert.equal(connectivity.at(-1), "unavailable");
  assert.equal(client.snapshot().entries[0]?.id, id);
  access = "valid";
  await client.probe();
  assert.equal(client.snapshot().authenticated, true);
  assert.equal(client.snapshot().entries[0]?.id, id);
  account = "another-user";
  await client.probe();
  assert.deepEqual(client.snapshot().entries, []);
  assert.equal((await range()).status, 404);
  assert.equal(client.store.find(scope, id)?.status, "saved");
});

test("transient failures and credential rejection preserve the scope, while verified revocation locks it", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zenstream-reachability-"));
  let status = 200;
  let account = "me";
  let capabilities = 200;
  let revoked;
  const server = require("node:http").createServer((req, res) => {
    res.writeHead(
      req.url.includes("/auth/")
        ? status
        : capabilities === 200
          ? status
          : capabilities,
      { "Content-Type": "application/json" },
    );
    res.end(
      JSON.stringify(
        req.url.includes("/auth/")
          ? revoked ? { detail: revoked } : { user: { id: account, username: "Owner" } }
          : { enabled: true, serverInstanceId: "server" },
      ),
    );
  });
  const origin = await listen(server);
  const client = new DesktopDownloads({
    directory,
    origin,
    upstream: new URL(origin),
    changed() {},
    cookies: { get: async () => [] },
  });
  t.after(async () => {
    client.stop();
    server.closeAllConnections();
    server.close();
    client.store.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  await client.probe();
  assert.equal(client.snapshot().profile, "Owner");
  await client.setOffline(true);
  await client.checkAvailability();
  assert.equal(client.snapshot().serverAvailable, true);
  assert.equal(client.snapshot().offline, true);
  for (const code of [503, 401, 403]) {
    status = code;
    await client.setOffline(false);
    assert.equal(client.snapshot().offline, true);
    assert.equal(client.snapshot().profile, "Owner");
    assert.equal(client.snapshot().reconnectIssue, code === 503 ? "unavailable" : "authentication");
  }
  status = 200;
  await client.setOffline(false);
  assert.equal(client.snapshot().offline, false);
  status = 503;
  await client.probe();
  assert.equal(client.snapshot().connected, true);
  await client.probe();
  assert.equal(client.snapshot().connected, false);
  assert.equal(client.snapshot().profile, "Owner");
  status = 200;
  await client.probe();
  assert.equal(client.snapshot().authenticated, true);
  await client.setOffline(true);
  status = 401;
  revoked = { code: "SESSION_REVOKED", accountId: "me", serverInstanceId: "other" };
  await client.setOffline(false);
  assert.equal(client.snapshot().profile, "Owner");
  revoked.serverInstanceId = "server";
  await client.setOffline(false);
  assert.equal(client.snapshot().profile, null, "a matching revocation must lock the profile");
  status = 200;
  revoked = undefined;
  await client.probe();
  assert.equal(client.snapshot().authenticated, true);
  account = "new-user";
  capabilities = 503;
  await client.probe();
  assert.equal(client.snapshot().profile, null);
  capabilities = 200;
  await client.probe();
  assert.equal(client.snapshot().authenticated, true);
  status = 401;
  await client.probe();
  client.expireAuthentication("new-user");
  assert.equal(client.snapshot().profile, "Owner");
  assert.equal(client.snapshot().authenticated, false);
  assert.deepEqual(client.snapshot().entries, []);
});

test("downloads resume from disk and play with subtitles after restarting offline", async (context) => {
  const bytes = randomBytes(550_000);
  const { server, transfers, sync } = previewServer({
    video: bytes,
    artwork: Buffer.from("artwork"),
    slow: true,
    originalMime: "video/x-matroska",
    subtitleMetadata: [
      { name: "Signs", language: "ja" },
      { language: "zh-TW" },
      { language: "en" },
    ],
  });
  const address = await listen(server);
  const directory = await mkdtemp(join(tmpdir(), "zenstream-downloads-"));
  let cookiePresent = true;
  const settings = {
    upstream: new URL(address),
    origin: address,
    directory,
    changed() {},
    cookies: {
      get: async () => cookiePresent ? [{ name: "zenstream-session", value: "preview-only" }] : [],
      remove: async () => { cookiePresent = false; },
      flushStore: async () => {},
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
    LibraryId: "shows",
    OriginalTitle: "ラマ",
    UserData: { IsFavorite: true },
    Type: "Episode",
    SeriesId: "caminandes",
    SeriesName: "Caminandes",
  });
  await until(() => desktop.snapshot().entries[0]?.received >= 2 * 48 * 1024);
  const id = desktop.snapshot().entries[0].id;
  const moved = await mkdtemp(join(settings.directory, "relocated-"));
  await desktop.moveDownloads(moved);
  assert.equal(desktop.snapshot().storage.folder, moved);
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
  assert.equal(snapshot.entries[0].libraryId, "shows");
  assert.equal(snapshot.entries[0].originalTitle, "ラマ");
  assert.equal(snapshot.entries[0].favorite, true);
  assert.equal(snapshot.entries.length, 1);
  const entry = snapshot.entries[0];
  assert.equal(entry.quality, "original");
  assert.deepEqual(entry.subtitles.map((track) => track.label), [
    "Signs", "Chinese (Taiwan)", "English",
  ]);
  assert.deepEqual(entry.subtitles.map((track) => track.language), ["ja", "zh-TW", "en"]);
  const scope = restored.profile.scope;
  const legacy = restored.store.find(scope, id);
  assert.ok(legacy.verifiedStamp);
  delete legacy.verifiedStamp;
  legacy.files.subtitles[1].label = "zh-TW";
  restored.store.write(scope, legacy);
  assert.equal(restored.snapshot().entries[0].subtitles[1].label, "Chinese (Taiwan)");
  const response = await restored.local(
    new Request(entry.url, { headers: { Range: "bytes=1000-1010" } }),
  );
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-type"), "video/x-matroska");
  assert.deepEqual(
    Buffer.from(await response.arrayBuffer()),
    bytes.subarray(1000, 1011),
  );
  assert.ok(restored.store.find(scope, id).verifiedStamp);
  const subtitles = await restored.local(new Request(entry.subtitles[0].url));
  assert.match(await subtitles.text(), /WEBVTT/);
  restored.checkpoint(id, 22, 90, false);
  assert.equal(restored.snapshot().entries[0].resumeAt, 22);
  assert.equal(restored.snapshot().pendingSync, 1);
  await restored.setOffline(false);
  await until(() =>
    sync.some(
      (operation) =>
        operation.targetId === "llama-drama" &&
        operation.payload.positionSeconds === 22,
    ),
  );
  await until(() => restored.snapshot().pendingSync === 0);
  const saved = restored.store.find(restored.profile.scope, id);
  const target = join(restored.store.folder(id, saved.root), "media");
  const file = await open(target, "r+");
  try {
    await file.write(Buffer.from([bytes[1000] ^ 255]), 0, 1, 1000);
  } finally {
    await file.close();
  }
  const requested = await Promise.all(
    Array.from({ length: 4 }, () =>
      restored.local(new Request(entry.url, { headers: { Range: "bytes=1000-1000" } })),
    ),
  );
  assert.deepEqual(requested.map((item) => item.status), [404, 404, 404, 404]);
  assert.equal(restored.snapshot().entries[0].status, "failed");
  await restored.action(id, "retry");
  await until(() => restored.snapshot().entries[0].status === "saved");
  const repaired = await restored.local(
    new Request(entry.url, { headers: { Range: "bytes=1000-1000" } }),
  );
  assert.equal(repaired.status, 206);
  assert.deepEqual(Buffer.from(await repaired.arrayBuffer()), bytes.subarray(1000, 1001));
  await rm(target);
  assert.equal((await restored.local(new Request(entry.url))).status, 404);
  assert.equal(restored.snapshot().entries[0].status, "failed");
  await restored.action(id, "retry");
  await until(() => restored.snapshot().entries[0].status === "saved");
  assert.equal(
    (await restored.local(new Request(entry.url, { method: "HEAD" }))).status,
    200,
  );
  await restored.lock();
  assert.equal(cookiePresent, false);
  assert.equal(restored.snapshot().pendingSync, 0);
  assert.equal(restored.snapshot().entries.length, 0);
  assert.equal((await restored.local(new Request(entry.url))).status, 404);
});

test("a single episode retains library, series, season and separate saved artwork", async (context) => {
  const artwork = Buffer.from("fixture artwork");
  const { server } = previewServer({ video: randomBytes(16_384), artwork, includeBundleContext: true });
  const origin = await listen(server);
  const directory = await mkdtemp(join(tmpdir(), "zenstream-context-"));
  const options = {
    upstream: new URL(origin),
    origin,
    directory,
    changed() {},
    cookies: { get: async () => [{ name: "zenstream-session", value: "preview-only" }] },
  };
  const service = new DesktopDownloads(options);
  let reopened;
  context.after(async () => {
    service.stop();
    reopened?.stop();
    server.closeAllConnections();
    server.close();
    service.store.db.close();
    reopened?.store.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  await service.probe();
  await service.enqueue({ Id: "llama-drama", Type: "Episode", Name: "Llama Drama" });
  await until(() => service.snapshot().entries[0]?.status === "saved");
  const saved = service.snapshot().entries[0];
  assert.equal(saved.libraryName, "Open films");
  assert.equal(saved.parentId, "caminandes");
  assert.equal(saved.parentTitle, "Caminandes");
  assert.equal(saved.seasonName, "Season 1");
  assert.match(saved.parentOverview, /stubborn llama/);
  assert.equal(saved.year, 2013);
  assert.equal(saved.parentDetails.year, saved.year);
  assert.deepEqual(saved.genres, ["Animation", "Comedy"]);
  assert.ok(saved.duration > 0);
  await service.setOffline(true);
  service.stop();
  reopened = new DesktopDownloads(options);
  const cold = reopened.snapshot().entries[0];
  for (const [field, suffix] of [
    ["artwork", "artwork"],
    ["parentArtwork", "parent-artwork"],
    ["parentBackdrop", "parent-backdrop"],
    ["seasonArtwork", "season-artwork"],
  ]) {
    assert.ok(cold[field].endsWith("/" + suffix));
    const response = await reopened.local(new Request(cold[field]));
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), artwork);
  }
});

test("repairs missing backdrops for saved media after the prepared asset expires", async (t) => {
  const picture = Buffer.from("backdrop fixture");
  let failBackdrop = true;
  const { server, catalogRequests, imageRequests, assetRequests } = previewServer({
    video: randomBytes(128),
    artwork: picture,
    imageStatus: (id, type) =>
      failBackdrop && id === "caminandes" && type === "Backdrop" ? 503 : 200,
  });
  const origin = await listen(server);
  const directory = await mkdtemp(join(tmpdir(), "zenstream-artwork-repair-"));
  const options = {
    upstream: new URL(origin), origin, directory, changed() {},
    cookies: { get: async () => [{ name: "zenstream-session", value: "preview-only" }] },
  };
  const service = new DesktopDownloads(options);
  let reopened;
  t.after(async () => {
    await service.stop();
    await reopened?.stop();
    server.closeAllConnections();
    server.close();
    service.store.db.close();
    reopened?.store.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  await service.probe();
  const scope = service.profile.scope;
  const id = "00000000-0000-4000-8000-000000000009";
  const folder = service.store.folder(id);
  const media = Buffer.from("saved local media");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "media"), media);
  await writeFile(join(folder, "artwork"), picture);
  service.store.write(scope, {
    id, itemId: "llama-drama", type: "Episode", title: "Llama Drama",
    parentId: "caminandes", parentTitle: "Caminandes", seasonId: "caminandes-season",
    status: "saved", assetId: "expired-asset", catalogueSaved: true,
    resumeAt: 27, favorite: true, completed: false, total: media.length, attachmentBytes: picture.length,
    files: { media: true, artwork: "image/jpeg", images: {}, subtitles: [] },
  });
  await service.refreshLists(true);
  let saved = service.store.find(scope, id);
  assert.equal(saved.resumeAt, 27);
  assert.equal(saved.favorite, true);
  assert.equal(saved.parentDetails.year, 2013);
  assert.equal(saved.files.images["parent-backdrop"], undefined);
  assert.ok(saved.files.images.backdrop);
  assert.ok(saved.presentationRetryAt > Date.now());
  assert.deepEqual(catalogRequests, ["llama-drama", "caminandes", "caminandes-season"]);
  assert.deepEqual(assetRequests, [], "repair must not prepare or replace the media");
  const calls = imageRequests.length;
  await service.refreshLists(true);
  assert.equal(imageRequests.length, calls, "failed artwork is backed off");
  failBackdrop = false;
  service.store.write(scope, { ...saved, presentationRetryAt: 0 });
  const attachments = service.attachments.bind(service);
  service.attachments = async (...args) => {
    const result = await attachments(...args);
    const current = service.store.find(scope, id);
    service.store.write(scope, { ...current, resumeAt: 38, favorite: false });
    return result;
  };
  await service.refreshLists(true);
  saved = service.store.find(scope, id);
  assert.equal(saved.resumeAt, 38, "a concurrent checkpoint survives repair");
  assert.equal(saved.favorite, false);
  assert.ok(saved.files.images["parent-backdrop"]);
  assert.deepEqual(await require("node:fs/promises").readFile(join(folder, "media")), media);
  service.attachments = attachments;
  await service.setOffline(true);
  const parentBackdrop = service.snapshot().entries.find((entry) => entry.id === id).parentBackdrop;
  // A disconnected folder must not invalidate otherwise valid references.
  await rename(folder, folder + "-unavailable");
  try {
    assert.equal((await service.local(new Request(parentBackdrop))).status, 404);
    assert.ok(service.store.find(scope, id).files.images["parent-backdrop"]);
  } finally {
    await rename(folder + "-unavailable", folder);
  }
  await rm(join(folder, "parent-backdrop"));
  const beforeOffline = imageRequests.length;
  assert.equal((await service.local(new Request(parentBackdrop))).status, 404);
  let missing = service.store.find(scope, id);
  assert.equal(missing.files.images["parent-backdrop"], undefined);
  assert.deepEqual(missing.presentationMissing, ["parent-backdrop"]);
  assert.equal(imageRequests.length, beforeOffline, "offline requests must not fetch artwork");
  failBackdrop = true;
  await service.setOffline(false);
  await until(() => service.store.find(scope, id).presentationRetryAt > Date.now());
  await service.listRequest?.done;
  missing = service.store.find(scope, id);
  assert.deepEqual(missing.presentationMissing, ["parent-backdrop"]);
  const afterFailure = imageRequests.length;
  await service.refreshLists(true);
  assert.equal(imageRequests.length, afterFailure, "missing files also use retry backoff");
  failBackdrop = false;
  service.store.write(scope, { ...missing, presentationRetryAt: 0 });
  await service.refreshLists(true);
  const repaired = service.store.find(scope, id);
  assert.ok(repaired.files.images["parent-backdrop"]);
  assert.deepEqual(repaired.presentationMissing, []);
  assert.equal(repaired.attachmentBytes, saved.attachmentBytes, "missing bytes are not counted twice");
  await rm(join(folder, "parent-backdrop"));
  const beforeOnline = imageRequests.length;
  assert.equal((await service.local(new Request(parentBackdrop))).status, 404);
  await until(() => imageRequests.length > beforeOnline &&
    Boolean(service.store.find(scope, id).files.images["parent-backdrop"]));
  await service.listRequest?.done;
  await service.setOffline(true);
  await service.stop();
  reopened = new DesktopDownloads(options);
  const snapshot = reopened.snapshot().entries[0];
  assert.ok(snapshot.parentBackdrop);
  const response = await reopened.local(new Request(snapshot.parentBackdrop));
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), picture);
  assert.equal(reopened.snapshot().offline, true);
});

for (const operation of ["remove", "stop", "move"]) {
  test(`${operation} waits for an in-flight presentation write`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "zenstream-repair-drain-"));
    const service = new DesktopDownloads({
      directory, upstream: new URL("http://localhost"), changed() {},
    });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    t.after(async () => {
      release();
      await service.stop();
      service.store.db.close();
      await rm(directory, { recursive: true, force: true });
    });
    const scope = "fixture";
    const id = "00000000-0000-4000-8000-000000000010";
    const folder = service.store.folder(id);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "media"), "media");
    service.profile = { scope };
    service.authenticated = true;
    service.store.write(scope, {
      id, itemId: "movie", type: "Movie", status: "saved", total: 5,
      files: { media: true, images: {}, subtitles: [] },
    });
    service.json = async () => ({ items: [] });
    service.presentationBundle = async () => ({ items: [{ id: "movie" }], artwork: [] });
    let started;
    const writing = new Promise((resolve) => { started = resolve; });
    service.attachments = async (_folder, entry, _bundle, signal) => {
      started(signal);
      // Model a filesystem write that finishes after its cancellation.
      await gate;
      await writeFile(join(folder, "backdrop"), "image");
      return entry.files;
    };
    const refreshing = service.refreshLists(true);
    const signal = await writing;
    const destination = join(directory, "moved");
    if (operation === "move") await mkdir(destination);
    const draining = operation === "remove" ? service.action(id, "remove")
      : operation === "move" ? service.moveDownloads(destination) : service.stop();
    assert.equal(signal.aborted, true);
    let drained = false;
    void draining.then(() => { drained = true; });
    await new Promise(setImmediate);
    assert.equal(drained, false, "cleanup must wait for the write");
    release();
    await Promise.all([refreshing, draining]);
    if (operation === "remove") {
      assert.equal(service.store.find(scope, id), null);
      await assert.rejects(stat(folder), { code: "ENOENT" });
    } else if (operation === "move") {
      await assert.rejects(stat(folder), { code: "ENOENT" });
      assert.equal((await stat(join(destination, id, "backdrop"))).size, 5);
      assert.equal((await stat(join(destination, id, "media"))).size, 5);
    } else {
      assert.equal(service.store.find(scope, id).presentationCheckedAt, undefined);
    }
  });
}

test("batch enqueue validates every item before writing and deduplicates existing and repeated items", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "zenstream-queue-"));
  const address = "http://127.0.0.1:1";
  let changes = 0;
  const desktop = new DesktopDownloads({
    upstream: new URL(address),
    origin: address,
    directory,
    cookies: { get: async () => [] },
    changed: () => {
      changes += 1;
    },
  });
  desktop.pump = () => {};
  desktop.authenticated = true;
  desktop.profile = { scope: "preview", username: "Preview" };
  assert.equal(desktop.snapshot().quality, "original");
  desktop.supported = ["original", "video-1080p"];
  desktop.updateQuality("video-1080p");
  const changesBeforeEnqueue = changes;
  context.after(async () => {
    desktop.stop();
    desktop.store.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  const episode = { Id: "episode", Name: "Episode", Type: "Episode" };
  const track = { Id: "track", Name: "Track", Type: "Audio" };
  await assert.rejects(
    desktop.enqueue([episode, { Id: "series", Type: "Series" }]),
    /cannot be downloaded/,
  );
  assert.equal(desktop.snapshot().entries.length, 0);
  assert.equal(changes, changesBeforeEnqueue);

  await desktop.enqueue([episode, episode, track]);
  await desktop.enqueue([episode, track]);
  assert.equal(changes, changesBeforeEnqueue + 1);
  assert.deepEqual(
    desktop.snapshot().entries.map((entry) => [entry.itemId, entry.quality]),
    [
      ["track", "original"],
      ["episode", desktop.quality],
    ],
  );
});

test("series downloads persist across restarts and only queue newly added episodes", async (context) => {
  const { createServer } = require("node:http");
  const directory = await mkdtemp(join(tmpdir(), "zenstream-series-"));
  const series = {
    id: "series-1",
    name: "Caminandes",
    type: "series",
    libraryId: "shows",
  };
  const episode = (id) => ({ id, name: id, type: "episode", seasonNumber: 1 });
  const firstSeason = [episode("episode-1"), episode("episode-2")];
  const seasons = [{ id: "season-1", type: "season" }];
  const newSeason = [];

  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const respond = (body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    switch (url.pathname) {
      case "/api/auth/me":
        return respond({ user: { id: "alice" } });
      case "/api/offline/capabilities":
        return respond({
          enabled: true,
          serverInstanceId: "server",
          profiles: ["original", "video-1080p"],
        });
      case "/api/account/sync":
        return respond({ acknowledgements: [] });
      case "/api/catalog/items/series-1":
        return respond(series);
      case "/api/catalog/items": {
        const parent = url.searchParams.get("parentId");
        const page = Number(url.searchParams.get("page"));
        assert.equal(url.searchParams.get("libraryId"), "shows");
        const items =
          parent === series.id
            ? seasons
            : parent === "season-1"
              ? firstSeason
              : newSeason;
        return respond({
          items: items.slice(page - 1, page),
          total: items.length,
        });
      }
      default:
        res.writeHead(404).end();
    }
  });
  const address = await listen(server);
  const settings = {
    upstream: new URL(address),
    origin: address,
    directory,
    changed() {},
    cookies: { get: async () => [] },
  };
  const desktop = new DesktopDownloads(settings);
  desktop.pump = () => {};
  let restored;
  context.after(async () => {
    desktop.stop();
    restored?.stop();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    desktop.store.db.close();
    restored?.store.db.close();
    await rm(directory, { recursive: true, force: true });
  });

  await desktop.probe();
  await desktop.followSeries("series-1", true);
  assert.deepEqual(desktop.snapshot().followedSeries, [
    { id: "series-1", title: "Caminandes" },
  ]);
  const queue = (service) =>
    service
      .snapshot()
      .entries.map(({ itemId }) => itemId)
      .sort();
  assert.deepEqual(queue(desktop), ["episode-1", "episode-2"]);
  const removed = desktop
    .snapshot()
    .entries.find(({ itemId }) => itemId === "episode-1");
  await desktop.action(removed.id, "remove");

  await desktop.setOffline(true);
  desktop.stop();
  seasons.push({ id: "season-2", type: "season" });
  newSeason.push(episode("episode-3"));
  restored = new DesktopDownloads(settings);
  restored.pump = () => {};
  assert.equal(restored.snapshot().offline, true);
  assert.deepEqual(queue(restored), ["episode-2"]);
  await restored.setOffline(false);
  await until(() => queue(restored).includes("episode-3"));
  assert.deepEqual(queue(restored), ["episode-2", "episode-3"]);

  const items = restored.snapshot().entries;
  await restored.action(items[0].id, "remove");
  assert.equal(restored.snapshot().followedSeries.length, 1);
  await restored.action(items[1].id, "remove");
  assert.deepEqual(restored.snapshot().followedSeries, []);
  newSeason.push(episode("episode-4"));
  restored.nextSeriesCheck = 0;
  await restored.refreshSeries();
  assert.deepEqual(queue(restored), []);

  // A pre-upgrade follow may still exist even though its previously queued items were removed.
  restored.store.set("series-follows:" + restored.profile.scope, [
    { id: "series-1", title: "Caminandes", seen: ["episode-1"] },
    { id: "unreleased", title: "Unreleased", seen: [] },
  ]);
  restored.stop();
  const upgraded = new DesktopDownloads({ ...settings, store: restored.store });
  assert.deepEqual(upgraded.snapshot().followedSeries, [
    { id: "unreleased", title: "Unreleased" },
  ]);
  upgraded.stop();
});

test("prepares exactly one item ahead during transfer and reuses its ready asset", async (context) => {
  const states = new Map([["caminandes-short", "queued"]]);
  const firstTransfer = Promise.withResolvers();
  const { server, assetRequests } = previewServer({
    video: randomBytes(550_000),
    artwork: Buffer.from("artwork"),
    assetState: (id) => states.get(id) ?? "ready",
    holdTransfer: (id) =>
      id === "llama-drama" ? firstTransfer.promise : undefined,
  });
  const address = await listen(server);
  const directory = await mkdtemp(join(tmpdir(), "zenstream-lookahead-"));
  const desktop = new DesktopDownloads({
    upstream: new URL(address),
    origin: address,
    directory,
    changed() {},
    cookies: {
      get: async () => [{ name: "zenstream-session", value: "preview-only" }],
    },
  });
  context.after(async () => {
    const requests = [desktop.running?.promise, desktop.preparing?.promise];
    desktop.stop();
    firstTransfer.resolve();
    await Promise.allSettled(requests);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    desktop.store.db.close();
    await rm(directory, { recursive: true, force: true });
  });

  await desktop.probe();
  await desktop.enqueue([
    { Id: "llama-drama", Name: "First", Type: "Episode" },
    { Id: "caminandes-short", Name: "Second", Type: "Movie" },
    { Id: "caminandes-music", Name: "Third", Type: "Audio" },
  ]);
  const entry = (id) =>
    desktop.snapshot().entries.find(({ itemId }) => itemId === id);
  const second = () => entry("caminandes-short");
  const third = () => entry("caminandes-music");

  await until(
    () =>
      second().preparationStage === "server-queue" &&
      entry("llama-drama").received > 0,
  );
  assert.equal(entry("llama-drama").status, "downloading");
  states.set("caminandes-short", "preparing");
  await until(() => second().preparationStage === "server");
  states.set("caminandes-short", "ready");
  await until(() => second().preparationStage === "ready");
  assert.equal(entry("llama-drama").status, "downloading");
  assert.equal(third().status, "queued");
  assert.deepEqual(assetRequests, ["llama-drama", "caminandes-short"]);

  firstTransfer.resolve();
  await until(() =>
    desktop.snapshot().entries.every(({ status }) => status === "saved"),
  );
  assert.deepEqual(assetRequests, [
    "llama-drama",
    "caminandes-short",
    "caminandes-music",
  ]);
});

test("quota, folder persistence, automatic retry and cross-server isolation", async (context) => {
  const { server } = previewServer({
    video: randomBytes(65536),
    artwork: Buffer.from("artwork"),
  });
  const address = await listen(server);
  const directory = await mkdtemp(join(tmpdir(), "zenstream-limit-"));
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
  context.after(async () => {
    await desktop.stop();
    server.closeAllConnections();
    server.close();
    desktop.store.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  await desktop.probe();
  assert.throws(() => desktop.updateStorage({ limitBytes: -1 }));
  assert.throws(() => desktop.setDownloadFolder("relative"));
  desktop.setDownloadFolder(directory);
  desktop.updateStorage({ limitBytes: 1000 });
  await desktop.enqueue({ Id: "llama-drama", Type: "Episode" });
  const first = () => desktop.snapshot().entries[0];
  await until(() => first()?.status === "failed");
  assert.match(first().error, /limit reached/);
  desktop.updateStorage({ limitBytes: 0 });
  const fetch = desktop.fetch.bind(desktop);
  let fail = true;
  desktop.fetch = async (...args) => {
    if (fail && args[0].includes("/offline/")) {
      fail = false;
      throw new TypeError("fetch failed");
    }
    return fetch(...args);
  };
  await desktop.action(first().id, "retry");
  await until(() => first().status === "saved");
  assert.ok(desktop.snapshot().storage.usedBytes > 65536);
  desktop.setDownloadFolder(tmpdir());
  const restored = new DesktopDownloads({ ...settings, store: desktop.store });
  assert.equal(restored.snapshot().storage.folder, tmpdir());
  assert.equal(
    (await restored.local(new Request(first().url, { method: "HEAD" }))).status,
    200,
  );
  restored.stop();
  const other = new DesktopDownloads({
    ...settings,
    store: desktop.store,
    upstream: new URL(address + "/alternate"),
  });
  other.json = desktop.json.bind(desktop);
  await other.probe();
  assert.ok(other.authenticated);
  assert.equal(other.snapshot().entries.length, 0);
  other.stop();
  await desktop.action(first().id, "remove");
  assert.equal(desktop.snapshot().storage.usedBytes, 0);
});

test("smart downloads skip watched episodes, refill in order and keep completed files", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "zenstream-ahead-"));
  const desktop = new DesktopDownloads({
    directory,
    upstream: new URL("http://localhost"),
    changed() {},
  });
  context.after(async () => {
    desktop.stop();
    desktop.store.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  desktop.pump = () => {};
  desktop.sync = async () => {};
  desktop.authenticated = true;
  desktop.profile = { scope: "a" };
  desktop.supported = ["original"];
  desktop.updateStorage({ ahead: 1 });
  const follow = { id: "show", generation: "a" };
  const episodes = [3, 2, 1].map((n) => ({
    Id: String(n),
    Type: "Episode",
    SeriesId: "show",
    IndexNumber: n,
    UserData: { Played: n === 1 },
  }));
  desktop.seriesEpisodes = async () => episodes;
  desktop.saveSeriesEpisodes(
    "a",
    follow,
    episodes,
    true,
    desktop.seriesController.signal,
  );
  const queued = () => desktop.snapshot().entries.map((e) => e.itemId);
  assert.deepEqual(queued(), ["2"]);
  desktop.updateStorage({ autoDownload: false });
  const entry = desktop.store.list("a")[0];
  desktop.store.write("a", { ...entry, status: "saved" });
  desktop.checkpoint(entry.id, 10, 10, true);
  await desktop.refreshSeries();
  assert.deepEqual(queued(), ["2"]);
  desktop.updateStorage({ autoDownload: true });
  await until(() => queued().length === 2);
  assert.deepEqual(queued(), ["3", "2"]);
});

test("offline lists retain downloaded tracks in playlist order and discard late identities", async () => {
  const db = new Map();
  const client = {
    profile: {scope:"first"}, authenticated:true, emit() {},
    store: {get: k => db.get(k), set: (k,v) => db.set(k,v),
      list: () => ["1","2"].map(itemId => ({itemId, type:"Audio",status:"saved"}))},
    json: async path => path.endsWith("following") ? {items:[{id:"1"}]} :
      path.endsWith("playlists") ? {items:[{id:"p",name:"Mix",shareToken:"private"}]} :
        {items:["2","3","1"].map(id => ({item:{id}}))}
  };
  await DesktopDownloads.prototype.refreshLists.call(client, true);
  const saved = db.get("lists:first");
  assert.deepEqual(saved.playlists[0].ids, ["2","1"]);
  assert.equal(saved.playlists[0].shareToken, undefined);
  assert.deepEqual(saved.watchlist, ["1"]);
  client.json = async () => {client.profile.scope = "second"; return {items:[]}};
  await DesktopDownloads.prototype.refreshLists.call(client, true);
  assert.equal(db.size, 1);
  assert.equal(db.get("lists:first"), saved);
});
