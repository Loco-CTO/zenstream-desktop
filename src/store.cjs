const { DatabaseSync } = require("node:sqlite");
const { randomUUID } = require("node:crypto");
const { join } = require("node:path");
const { mkdirSync } = require("node:fs");

const genericDeviceKeys = new Set([
  "legacy",
  "browser-ephemeral",
  "browser-server",
]);

class DownloadStore {
  constructor(directory) {
    mkdirSync(directory, { recursive: true });
    this.directory = directory;
    this.db = new DatabaseSync(join(directory, "downloads.sqlite"));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS downloads (
        id TEXT PRIMARY KEY,
        profile TEXT NOT NULL,
        item TEXT NOT NULL,
        data TEXT NOT NULL,
        UNIQUE(profile, item)
      );
    `);
  }

  get(key, fallback) {
    const row = this.db
      .prepare("SELECT value FROM settings WHERE key=?")
      .get(key);
    return row ? JSON.parse(row.value) : fallback;
  }

  set(key, value) {
    this.db
      .prepare(
        "INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(key, JSON.stringify(value));
  }

  resolveDeviceId(serverAddress, rendererId) {
    const key = "device-id:" + serverAddress;
    const saved = this.get(key);
    if (saved) return saved;
    const validRendererId =
      typeof rendererId === "string" &&
      /^[a-z0-9-]{1,128}$/i.test(rendererId) &&
      !genericDeviceKeys.has(rendererId.toLowerCase());
    const id = validRendererId ? rendererId : randomUUID();
    this.set(key, id);
    return id;
  }

  list(profile) {
    if (!profile) return [];
    return this.db
      .prepare("SELECT data FROM downloads WHERE profile=? ORDER BY rowid DESC")
      .all(profile)
      .map(({ data }) => JSON.parse(data));
  }

  find(profile, id) {
    const row = this.db
      .prepare("SELECT data FROM downloads WHERE profile=? AND id=?")
      .get(profile, id);
    return row ? JSON.parse(row.data) : null;
  }

  write(profile, entry) {
    this.db
      .prepare(
        "INSERT INTO downloads VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      )
      .run(entry.id, profile, entry.itemId, JSON.stringify(entry));
  }

  transaction(write) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      write();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  writeMany(profile, entries, setting) {
    this.transaction(() => {
      for (const entry of entries) this.write(profile, entry);
      if (setting) this.set(setting.key, setting.value);
    });
  }

  delete(profile, id, setting) {
    this.transaction(() => {
      this.db
        .prepare("DELETE FROM downloads WHERE profile=? AND id=?")
        .run(profile, id);
      if (setting) this.set(setting.key, setting.value);
    });
  }

  folder(id, root = join(this.directory, "assets")) {
    return join(root, id);
  }
}

module.exports = { DownloadStore };
