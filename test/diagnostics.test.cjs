const test = require("node:test");
const assert = require("node:assert/strict");
const {
  appendFile,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
} = require("node:fs/promises");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { gunzipSync } = require("node:zlib");
const { Diagnostics, errorCode } = require("../src/diagnostics.cjs");

test("diagnostics export includes only structured, allowlisted fields", async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), "zenstream-diagnostics-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const logger = new Diagnostics(fixture, {
    desktopVersion: "1.13.0-rc.4",
    webVersion: "1.13.0",
  });
  logger.record("main.started");
  logger.record("renderer.exception", {
    password: "fixture-secret",
    mediaUrl: "https://private.invalid/media",
    code: "fixture-secret",
  });
  logger.record("pip.topmost-restored", {
    electronTopmost: true,
    nativeTopmost: false,
    nativeTopmostAfter: true,
    windowTitle: "fixture-secret",
    windowHandle: "fixture-secret",
  });
  logger.record(
    "inventory.changed",
    { before: 2, after: 3 },
    { verbose: true },
  );
  logger.verbose = true;
  logger.record(
    "inventory.changed",
    { before: 3, after: 3 },
    { verbose: true },
  );
  await logger.queue;
  logger.crash(Object.assign(new Error("fixture-secret"), { code: "EIO" }));
  await appendFile(
    logger.path(),
    JSON.stringify({
      timestamp: new Date().toISOString(),
      event: "ipc.failed",
      headers: { Cookie: "fixture-secret" },
      durationMs: 50,
    }) + "\n",
  );
  const archive = join(fixture, "export.jsonl.gz");
  await logger.exportTo(archive);
  const lines = gunzipSync(await readFile(archive)).toString();
  const [header, ...events] = lines.trim().split("\n").map(JSON.parse);
  assert.deepEqual(header, {
    desktopVersion: "1.13.0-rc.4",
    webVersion: "1.13.0",
  });
  assert.doesNotMatch(lines, /fixture-secret|private\.invalid|Cookie|password/);
  assert.deepEqual(
    events
      .filter(({ event }) => event === "pip.topmost-restored")
      .map(({ electronTopmost, nativeTopmost, nativeTopmostAfter }) => [
        electronTopmost,
        nativeTopmost,
        nativeTopmostAfter,
      ]),
    [[true, false, true]],
  );
  assert.deepEqual(
    events
      .filter(({ severity }) => severity === "debug")
      .map(({ before, after }) => [before, after]),
    [[3, 3]],
  );
  assert.equal(
    events.find(({ event }) => event === "main.crashed").code,
    "EIO",
  );
  assert.equal(errorCode(new Error("fixture-secret")), undefined);
});

test("rotation caps the file count and bytes while retaining the latest event", async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), "zenstream-log-rotation-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const logger = new Diagnostics(fixture, { limit: 512, count: 2 });
  for (let i = 0; i < 16; i++)
    logger.record("inventory.changed", { before: i, after: i + 1 });
  await logger.queue;
  assert.deepEqual((await readdir(logger.directory)).sort(), [
    "desktop.1.jsonl",
    "desktop.jsonl",
  ]);
  for (const name of await readdir(logger.directory)) {
    assert.ok((await stat(join(logger.directory, name))).size <= 512);
  }
  const entries = (await readFile(logger.path(), "utf8"))
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert.equal(entries.at(-1).after, 16);
});
