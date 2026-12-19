const { test } = require("node:test");
const assert = require("node:assert/strict");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { randomUUID } = require("node:crypto");
const {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  stat,
} = require("node:fs/promises");
const { DesktopDownloads } = require("../src/downloads.cjs");
const { chooseFolder } = require("../src/download-folder.cjs");

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "zen-move-"));
  const settings = {
    directory,
    upstream: new URL("https://example.test"),
    changed() {},
  };
  const service = new DesktopDownloads(settings);
  const { store } = service;
  t.after(async () => {
    service.stop();
    store.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  const root = service.preferences.folder;
  const folder = join(directory, "new");
  await mkdir(folder);
  const saved = randomUUID(),
    paused = randomUUID();
  for (const [id, profile, status, files] of [
    [saved, "one", "saved", ["media", "artwork", "sub-0.vtt"]],
    [paused, "two", "paused", ["partial"]],
  ]) {
    store.write(profile, {
      id,
      itemId: id,
      status,
      total: 5,
      received: 5,
      root,
    });
    await mkdir(join(root, id), { recursive: true });
    for (const name of files) await writeFile(join(root, id, name), name);
  }
  return { settings, service, root, folder, store, saved, paused };
}
test("move switches all profiles, attachments and partial files together and survives restart", async (t) => {
  const { settings, service, root, folder, store, saved, paused } =
    await fixture(t);
  const dialog = {
    showOpenDialog: async () => ({ filePaths: [folder] }),
    showMessageBox: async (_w, options) => {
      assert.equal(options.buttons[0], "移動する");
      return { response: 0 };
    },
  };
  await chooseFolder(service, dialog, null, "ja");
  for (const [id, file] of [
    [saved, "media"],
    [saved, "artwork"],
    [saved, "sub-0.vtt"],
    [paused, "partial"],
  ]) {
    assert.equal(await readFile(join(folder, id, file), "utf8"), file);
    await assert.rejects(stat(join(root, id, file)), { code: "ENOENT" });
  }
  assert.equal(store.find("one", saved).root, folder);
  assert.equal(store.find("two", paused).status, "paused");
  assert.equal(store.find("two", paused).root, folder);
  const restored = new DesktopDownloads({ ...settings, store });
  assert.equal(restored.preferences.folder, folder);
  restored.stop();
});
test("cancel preserves current location, keep changes only future downloads", async (t) => {
  const { service, root, folder, store, saved } = await fixture(t);
  for (const response of [2, 1]) {
    await chooseFolder(
      service,
      {
        showOpenDialog: async () => ({ filePaths: [folder] }),
        showMessageBox: async () => ({ response }),
      },
      null,
      "en",
    );
    assert.equal(service.preferences.folder, response === 2 ? root : folder);
    assert.equal(store.find("one", saved).root, root);
    assert.equal(await readFile(join(root, saved, "media"), "utf8"), "media");
  }
});
test("a destination conflict rolls back copied files without overwriting either library", async (t) => {
  const { service, root, folder, store, saved, paused } = await fixture(t);
  await mkdir(join(folder, paused));
  await writeFile(join(folder, paused, "partial"), "other");
  await assert.rejects(service.moveDownloads(folder), { code: "EEXIST" });
  assert.equal(service.moving, false);
  assert.equal(service.preferences.folder, root);
  assert.equal(store.find("one", saved).root, root);
  assert.equal(
    await readFile(join(folder, paused, "partial"), "utf8"),
    "other",
  );
  assert.equal(await readFile(join(root, saved, "media"), "utf8"), "media");
  await assert.rejects(stat(join(folder, saved)), { code: "ENOENT" });
});
test("database failure preserves all originals and removes staged copies", async (t) => {
  const { service, root, folder, store, saved, paused } = await fixture(t);
  store.db.exec(
    "CREATE TRIGGER fail_move BEFORE UPDATE ON downloads BEGIN SELECT RAISE(ABORT, 'failed move'); END;",
  );
  await assert.rejects(service.moveDownloads(folder), /failed move/);
  assert.equal(service.preferences.folder, root);
  for (const id of [saved, paused]) {
    await assert.rejects(stat(join(folder, id)), { code: "ENOENT" });
    assert.ok((await stat(join(root, id))).isDirectory());
  }
});
