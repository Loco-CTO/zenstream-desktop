const assert = require("node:assert/strict");
const test = require("node:test");
const { mkdtemp, mkdir, writeFile, access, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { DesktopDownloads } = require("../src/downloads.cjs");
const { DownloadStore } = require("../src/store.cjs");

test("removes only the confirmed account downloads and follows", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zenstream-delete-all-"));
  const store = new DownloadStore(directory);
  t.after(async () => {
    store.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  const client = Object.create(DesktopDownloads.prototype);
  Object.assign(client, {
    store, profile: { scope: "owner", accountId: "owner" }, offline: true,
    accountTransfer: { stagedScope: () => false }, localStreams: new Set(),
    emit() {}, pump() {},
  });
  for (const [scope, id] of [["owner", "one"], ["owner", "two"], ["other", "three"]]) {
    store.write(scope, { id, itemId: id, status: "saved", type: "Movie" });
    await mkdir(store.folder(id), { recursive: true });
    await writeFile(join(store.folder(id), "media"), "fixture");
  }
  store.set("series-follows:owner", [{ id: "series" }]);
  await assert.rejects(client.removeAll("other"));
  assert.equal(store.list("owner").length, 2);
  await client.removeAll("owner");
  assert.equal(store.list("owner").length, 0);
  assert.deepEqual(store.get("series-follows:owner"), []);
  assert.equal(store.list("other").length, 1);
  await access(join(store.folder("three"), "media"));
  await assert.rejects(access(store.folder("one")));
});