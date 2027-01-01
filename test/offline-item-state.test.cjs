const assert = require("node:assert/strict");
const test = require("node:test");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { DesktopDownloads } = require("../src/downloads.cjs");
const { queueDraft } = require("../src/item-state.cjs");

test("drafts coalesce by field without erasing independent or explicit playback changes", () => {
  const pending = [];
  for (const kind of ["favorite", "follow", "unfavorite", "watched", "checkpoint", "unwatched"]) {
    queueDraft(pending, { targetId: "movie", kind });
  }
  assert.deepEqual(pending.map((entry) => entry.kind), ["unfavorite", "follow", "watched", "checkpoint", "unwatched"]);
  pending[0].sequence = 1;
  queueDraft(pending, { targetId: "movie", kind: "favorite" });
  assert.equal(pending.at(-1).kind, "favorite");
  assert.equal(pending[0].kind, "unfavorite");
});

test("offline changes persist, validate targets and reconcile only after valid acknowledgements", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zenstream-offline-state-"));
  const settings = { upstream: new URL("http://localhost:12345"), origin: "http://localhost:12346",
    directory, changed() {}, cookies: { get: async () => [] } };
  let client = new DesktopDownloads(settings);
  const open = () => { client.profile = { scope: "fixture", serverId: "server" }; client.offline = true; };
  t.after(async () => {
    await client.stop();
    client.store.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  open();
  client.store.write("fixture", { id: "download1", itemId: "movie", type: "Movie", status: "saved" });
  client.store.write("fixture", { id: "download2", itemId: "episode", parentId: "series", type: "Episode", status: "saved" });
  assert.throws(() => client.setItemState("other", { favorite: true }));
  assert.throws(() => client.setItemState("series", { played: true }));
  assert.throws(() => client.setItemState("episode", { following: true }));
  assert.throws(() => client.setItemState("movie", { favorite: "true" }));
  client.setItemState("movie", { played: true, favorite: true });
  client.setItemState("series", { following: true });
  assert.deepEqual(client.snapshot().itemStates, { movie: { played: true, favorite: true }, series: { following: true } });
  assert.deepEqual(client.store.get("sync:fixture").pending.map((op) => op.kind), ["watched", "favorite", "follow"]);
  await client.stop();
  client.store.db.close();
  client = new DesktopDownloads(settings);
  open();
  assert.equal(client.snapshot().itemStates.movie.played, true);
  client.offline = false;
  client.authenticated = true;
  let valid = false;
  client.json = async (_path, _signal, body) => ({ historyEpoch: 0, privacyEpoch: 0,
    acknowledgements: valid ? body.operations.map(({ id, sequence, targetId, kind }) => ({
      id, sequence, targetId, outcome: kind === "favorite" ? "superseded" : "applied",
      state: { played: true, favorite: false, following: true }, revision: { revision: 2 },
    })) : [] });
  await client.sync();
  assert.equal(client.store.get("sync:fixture").pending.length, 3);
  assert.equal(client.snapshot().itemStates.movie.favorite, true);
  valid = true;
  await client.sync();
  assert.deepEqual(client.store.get("sync:fixture").pending, []);
  assert.equal(client.snapshot().itemStates.movie.favorite, false);
  assert.equal(client.store.get("item-state-revisions:fixture").movie.favorite, 2);
  client.offline = true;
  client.setItemState("movie", { favorite: true });
  assert.equal(client.store.get("sync:fixture").pending[0].baseRevision, 2);
});

test("online refresh preserves pending fields while accepting other server changes", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zenstream-offline-refresh-"));
  const client = new DesktopDownloads({ upstream: new URL("http://localhost:12345"), origin: "http://localhost:12346",
    directory, changed() {}, cookies: { get: async () => [] } });
  t.after(async () => { await client.stop(); client.store.db.close(); await rm(directory, { recursive: true, force: true }); });
  client.profile = { scope: "fixture", serverId: "server" };
  client.offline = true;
  client.store.write("fixture", { id: "download1", itemId: "movie", type: "Movie", status: "saved" });
  client.setItemState("movie", { played: true, favorite: true });
  const sync = client.store.get("sync:fixture");
  sync.pending = sync.pending.filter((op) => op.kind === "watched");
  client.store.set("sync:fixture", sync);
  client.offline = false;
  client.authenticated = true;
  client.json = async () => ({ id: "movie", userState: { played: false, favorite: false } });
  await client.refreshItemStates();
  assert.deepEqual(client.snapshot().itemStates.movie, { played: true, favorite: false });
});
