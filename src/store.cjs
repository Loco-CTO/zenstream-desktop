const { randomUUID } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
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
    return this.installationDeviceId(serverAddress, rendererId);
  }

  installationDeviceId(upstream, rendererId) {
    const key = "installation-device:" + upstream;
    const existing = this.get(key, null);
    if (typeof existing === "string" && existing) return existing;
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

  downloadRoots() {
    const paths = new Set([this.get("download-storage", null)?.folder]);
    for (const { data } of this.db.prepare("SELECT data FROM downloads").iterate()) {
      paths.add(JSON.parse(data).root);
    }
    return [...paths].filter(Boolean);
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
        `INSERT INTO downloads VALUES (?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET data=excluded.data
        WHERE downloads.profile=excluded.profile`,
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

  applyAccountTransfer(id, source, destination, cursor, downloads) {
    const receiptKey = "account-transfer:" + id;
    const plan = { source, destination, cursor, downloads };
    let result;
    this.transaction(() => {
      const previous = this.get(receiptKey, null);
      if (previous) {
        if (JSON.stringify(previous.plan) !== JSON.stringify(plan))
          throw new Error("Account transfer receipt does not match.");
        result = { downloads: previous.result, replayed: true };
        return;
      }

      const state = this.get("sync:" + source, null);
      if (state
        ? !Array.isArray(state.pending) || state.pending.length !== 0 ||
          !cursor || cursor.deviceId !== state.deviceId || cursor.sequence !== state.sequence
        : cursor !== null)
        throw new Error("Source download progress has not been reconciled.");

      const sourceEntries = new Map(this.list(source).map((entry) => [entry.itemId, entry]));
      const destinationEntries = new Map(this.list(destination).map((entry) => [entry.itemId, entry]));
      if (downloads.length !== sourceEntries.size)
        throw new Error("Source download inventory has changed.");

      const archive = JSON.stringify({ accountTransfer: id });
      const move = this.db.prepare("UPDATE downloads SET profile=?, data=? WHERE profile=? AND id=?");
      const applied = [];
      for (const { itemId, sourceId, destinationId, choice } of downloads) {
        const incoming = sourceEntries.get(itemId);
        const existing = destinationEntries.get(itemId);
        if (incoming?.id !== sourceId || (existing?.id ?? null) !== destinationId)
          throw new Error("Download inventory differs from the approved account transfer.");
        if (incoming.status !== "saved" || (existing && existing.status !== "saved"))
          throw new Error("Finish or remove the incomplete download before transferring.");

        // The server reconciles account history. Only the local media and catalogue
        // metadata move. An old account's cached history is not authoritative.
        const transferred = { ...incoming, lastPlayedAt: "", resumeAt: 0,
          completed: false, favorite: false, following: false };
        const keepDestination = choice === "keep-destination";
        if (choice === "keep-source")
          move.run(archive, JSON.stringify(existing), destination, existing.id);
        move.run(keepDestination ? archive : destination,
          JSON.stringify(transferred), source, incoming.id);
        applied.push({
          itemId,
          activeId: keepDestination ? existing.id : incoming.id,
          archivedId: keepDestination ? incoming.id : existing?.id ?? null,
        });
      }
      this.set(receiptKey, { plan, result: applied });
      result = { downloads: applied, replayed: false };
    });
    return result;
  }

  folder(id, root = join(this.directory, "assets")) {
    return join(root, id);
  }
}

module.exports = { DownloadStore };
