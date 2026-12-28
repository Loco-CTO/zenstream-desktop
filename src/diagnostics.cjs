const { randomUUID } = require("node:crypto");
const {
  mkdir,
  lstat,
  readFile,
  rename,
  rm,
  writeFile,
  appendFile,
} = require("node:fs/promises");
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { promisify } = require("node:util");
const gzip = promisify(require("node:zlib").gzip);

const events = Object.freeze({
  "main.started": "info",
  "main.quitting": "info",
  "main.start-failed": "error",
  "main.crashed": "error",
  "renderer.crashed": "error",
  "renderer.exception": "error",
  "renderer.rejection": "error",
  "child.exited": "warn",
  "web.stderr": "warn",
  "web.exited": "warn",
  "ipc.failed": "error",
  "ipc.timed-out": "warn",
  "inventory.changed": "info",
  "inventory.read-failed": "error",
  "inventory.probe-failed": "warn",
  "profile.changed": "info",
  "connectivity.changed": "info",
  "local.video-started": "info",
  "local.video-stopped": "info",
  "local.video-interrupted": "warn",
  "local.music-started": "info",
  "local.music-stopped": "info",
  "local.music-interrupted": "warn",
  "local.protocol-failed": "warn",
  "local.filesystem-failed": "warn",
  "pip.topmost-opened": "info",
  "pip.topmost-closed": "info",
  "pip.topmost-unavailable": "warn",
  "pip.topmost-mismatch": "warn",
  "pip.topmost-restored": "info",
  "pip.topmost-failed": "warn",
  "updates.action": "info",
  "updates.failed": "error",
});
const allowedCodes = new Set([
  "EACCES",
  "EBUSY",
  "EIO",
  "ENOSPC",
  "ENOENT",
  "ENOTDIR",
  "EPERM",
  "SQLITE_BUSY",
  "SQLITE_READONLY",
  "SQLITE_IOERR",
  "AbortError",
  "TimeoutError",
]);
const states = new Set([
  "online",
  "offline",
  "unavailable",
  "authentication-pending",
]);
const operations = new Set([
  "preferences",
  "storage",
  "folder",
  "snapshot",
  "enqueue",
  "followSeries",
  "action",
  "checkpoint",
  "settings",
  "offline",
  "expireAuthentication",
  "lock",
  "open-logs",
  "export",
  "verbose",
  "check",
  "download",
  "cancel",
  "apply",
  "handoff", "validate-install-location", "verify-manifest", "verify-installer",
  "extract-application", "verify-payload", "verify-worker", "stage-application-binaries",
  "wait-for-desktop-exit", "replace-binaries", "start-replacement", "confirm-registration", "restore",
]);
const reasons = new Set([
  "media-ended",
  "player-closed",
  "media-error",
  "clean-exit",
  "abnormal-exit",
  "killed",
  "crashed",
  "oom",
  "launch-failed",
  "integrity-failure",
  "manual", "space", "permissions", "integrity", "extraction", "startup", "registration", "replacement", "unexpected",
  "publisher", "network",
]);
const versions = /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[a-z0-9.-]{1,30})?$/i;
const id = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function safeVersion(value) {
  return typeof value === "string" && versions.test(value) ? value : null;
}

function auditFields(data) {
  const fields = {};
  for (const key of [
    "before",
    "after",
    "savedBefore",
    "savedAfter",
    "status",
    "durationMs",
  ]) {
    if (Number.isSafeInteger(data[key]) && data[key] >= 0)
      fields[key] = data[key];
  }
  if (allowedCodes.has(data.code)) fields.code = data.code;
  if (states.has(data.state)) fields.state = data.state;
  if (operations.has(data.operation)) fields.operation = data.operation;
  if (reasons.has(data.reason)) fields.reason = data.reason;
  if (typeof data.electronTopmost === "boolean")
    fields.electronTopmost = data.electronTopmost;
  if (typeof data.nativeTopmost === "boolean")
    fields.nativeTopmost = data.nativeTopmost;
  if (typeof data.nativeTopmostAfter === "boolean")
    fields.nativeTopmostAfter = data.nativeTopmostAfter;
  if (typeof data.scope === "string" && id.test(data.scope))
    fields.scope = data.scope;
  return fields;
}

function errorCode(error) {
  return allowedCodes.has(error?.code)
    ? error.code
    : allowedCodes.has(error?.name)
      ? error.name
      : undefined;
}

class Diagnostics {
  constructor(
    directory,
    { desktopVersion, webVersion, limit = 512 * 1024, count = 4 } = {},
  ) {
    this.directory = join(directory, "logs");
    this.desktopVersion = safeVersion(desktopVersion);
    this.webVersion = safeVersion(webVersion);
    this.limit = limit;
    this.count = count;
    this.maxAge = 7 * 24 * 60 * 60 * 1000;
    this.correlation = randomUUID();
    this.queue = Promise.resolve();
    this.pending = 0;
    this.verbose = false;
    this.lastLogged = new Map();
  }

  path(index = 0) {
    return join(
      this.directory,
      index ? `desktop.${index}.jsonl` : "desktop.jsonl",
    );
  }

  async info(path) {
    try {
      const file = await lstat(path);
      if (!file.isFile()) throw new Error("Invalid diagnostic log file.");
      return file;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return null;
    }
  }

  async prepare() {
    if (this.prepared) return;
    await mkdir(this.directory, { recursive: true });
    for (const path of [
      ...Array.from({ length: this.count }, (_, i) => this.path(i)),
      this.crashPath(),
    ]) {
      const file = await this.info(path);
      if (file && Date.now() - file.mtimeMs > this.maxAge) await rm(path);
    }
    this.prepared = true;
  }

  crashPath() {
    return join(this.directory, "desktop-crash.jsonl");
  }

  entry(event, data, verbose = false) {
    if (!Object.hasOwn(events, event)) return null;
    return {
      timestamp: new Date().toISOString(),
      severity: verbose ? "debug" : events[event],
      component: event.split(".")[0],
      event,
      desktopVersion: this.desktopVersion,
      webVersion: this.webVersion,
      correlation: this.correlation,
      ...auditFields(data),
    };
  }

  record(event, data = {}, { verbose = false, interval = 0 } = {}) {
    if ((verbose && !this.verbose) || this.pending >= 128) return;
    const entry = this.entry(event, data, verbose);
    if (!entry) return;
    const now = Date.now();
    if (interval && now - (this.lastLogged.get(event) ?? 0) < interval) return;
    if (interval) this.lastLogged.set(event, now);
    const line = JSON.stringify(entry) + "\n";
    if (Buffer.byteLength(line) > this.limit) return;
    this.pending++;
    this.queue = this.queue
      .then(async () => {
        await this.prepare();
        const file = await this.info(this.path());
        if ((file?.size ?? 0) + Buffer.byteLength(line) > this.limit) {
          await rm(this.path(this.count - 1), { force: true });
          for (let i = this.count - 1; i > 0; i--) {
            try {
              await rename(this.path(i - 1), this.path(i));
            } catch (error) {
              if (error.code !== "ENOENT") throw error;
            }
          }
        }
        await appendFile(this.path(), line, { encoding: "utf8" });
      })
      .catch(() => {
        // Logging failures must never affect playback, networking or shutdown.
      })
      .finally(() => {
        this.pending--;
      });
  }

  crash(error) {
    try {
      const line =
        JSON.stringify(this.entry("main.crashed", { code: errorCode(error) })) +
        "\n";
      writeFileSync(this.crashPath(), line, { flag: "wx" });
    } catch {
      // The last fatal record is retained without replacing an existing file.
    }
  }

  exportTo(destination) {
    const job = this.queue.then(() => this.writeArchive(destination));
    this.queue = job.catch(() => undefined);
    return job;
  }

  async writeArchive(destination) {
    await this.prepare();
    const records = [];
    const paths = Array.from({ length: this.count }, (_, i) =>
      this.path(i),
    ).reverse();
    paths.push(this.crashPath());
    for (const path of paths) {
      const file = await this.info(path);
      if (
        !file ||
        file.size > this.limit ||
        Date.now() - file.mtimeMs > this.maxAge
      )
        continue;
      for (const line of (await readFile(path, "utf8")).split("\n")) {
        if (!line) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        if (
          !entry ||
          typeof entry.event !== "string" ||
          !Object.hasOwn(events, entry.event) ||
          typeof entry.timestamp !== "string" ||
          !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(entry.timestamp)
        )
          continue;
        records.push({
          timestamp: entry.timestamp,
          severity: entry.severity === "debug" ? "debug" : events[entry.event],
          component: entry.event.split(".")[0],
          event: entry.event,
          desktopVersion: safeVersion(entry.desktopVersion),
          webVersion: safeVersion(entry.webVersion),
          correlation:
            typeof entry.correlation === "string" && id.test(entry.correlation)
              ? entry.correlation
              : undefined,
          ...auditFields(entry),
        });
      }
    }
    const header = {
      desktopVersion: this.desktopVersion,
      webVersion: this.webVersion,
    };
    const bytes = await gzip(
      [header, ...records].map((entry) => JSON.stringify(entry)).join("\n") +
        "\n",
    );
    await writeFile(destination, bytes);
  }
}

module.exports = { Diagnostics, errorCode };
