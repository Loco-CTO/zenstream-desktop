const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { createHash } = require("node:crypto");
const { promisify } = require("node:util");
const { mkdir, mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { payloadDigest, workerDigest, copyWorker, verifyTree, recoveryScript } =
  require("../src/update-integrity.cjs");
const { updateFailure } = require("../src/update-errors.cjs");
const { recoveryCommand, publisherPolicy } = require("../src/update-windows.cjs");

test("parallel tree hashing preserves the signed path and digest format", async (t) => {
  const { createHash } = require("node:crypto");
  const root = await mkdtemp(join(tmpdir(), "zenstream-tree-order-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const names = ["z.txt", "A.txt", "a-1.txt", "é.txt"];
  for (const name of names) await writeFile(join(root, name), name);
  const hash = (bytes) => createHash("sha512").update(bytes).digest("hex");
  const entries = names.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    .map((name) => [name, Buffer.byteLength(name), hash(name)]);
  const expected = hash(entries.map((entry) => JSON.stringify(entry) + "\n").join(""));
  assert.equal(await payloadDigest(root), expected);
});

test("signed tree and worker digests cover additions, omissions, names and bytes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zenstream-integrity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const payload = join(root, "payload");
  const transaction = join(root, "updates", "0".repeat(32));
  const runtime = join(transaction, "runtime");
  await mkdir(transaction, { recursive: true });
  await mkdir(join(payload, "resources", "update-ui"), { recursive: true });
  await mkdir(join(payload, "locales"));
  await writeFile(join(payload, "ZenStream.exe"), "executable");
  await writeFile(join(payload, "example.dll"), "library");
  await writeFile(join(payload, "resources", "app.asar"), "application");
  await writeFile(join(payload, "resources", "update-ui", "index.html"), "ui");
  await writeFile(join(payload, "locales", "en.pak"), "locale");
  await writeFile(join(payload, "resources", "web.js"), "renderer");
  const whole = await payloadDigest(payload);
  const worker = await workerDigest(payload);
  await copyWorker(payload, runtime);
  await verifyTree(runtime, worker);
  assert.equal(await readFile(join(runtime, "Updater.exe"), "utf8"), "executable");
  const script = await recoveryScript(runtime, worker);
  assert.match(script, /Get-FileHash/);
  assert.doesNotMatch(script, /renderer/);
  await writeFile(join(payload, "resources", "web.js"), "tampered");
  await assert.rejects(verifyTree(payload, whole), /integrity/);
  await writeFile(join(runtime, "extra.dll"), "injected");
  await assert.rejects(verifyTree(runtime, worker), /integrity/);
  await assert.rejects(recoveryScript(runtime, worker), /integrity/);
  await rm(join(runtime, "extra.dll"));
  await rm(join(runtime, "resources", "app.asar"));
  await assert.rejects(verifyTree(runtime, worker), /integrity/);
});

test("Windows recovery verifies the runtime before launching it", { skip: process.platform !== "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zenstream-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const transaction = join(root, "0".repeat(32));
  const runtime = join(transaction, "runtime");
  await mkdir(join(runtime, "resources", "locales"), { recursive: true });
  await writeFile(join(runtime, "Updater.exe"), "worker");
  const nested = join(runtime, "resources", "locales", "en.pak");
  await writeFile(nested, "locale");
  const digest = await payloadDigest(runtime);
  const script = join(root, "recovery.ps1");
  await writeFile(script, "\ufeff" + await recoveryScript(runtime, digest));
  // Replace Start-Process in this test so no executable is launched.
  const command = "function Start-Process { $global:launched = $true }; $global:launched = $false; & $env:TEST_RECOVERY_SCRIPT; if (!$global:launched) { exit 2 }";
  const run = () => promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive",
    "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")],
  { env: { ...process.env, TEST_RECOVERY_SCRIPT: script } });
  await run();
  await writeFile(nested, "tampered");
  await assert.rejects(run(), /Recovery runtime verification failed/);
  await writeFile(nested, "locale");
  await writeFile(join(runtime, "Updater.exe"), "tampered");
  await assert.rejects(run(), /Recovery runtime verification failed/);
});

test("the Windows Run command checks the recovery script before executing it", { skip: process.platform !== "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zenstream-run-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = "a".repeat(32);
  const script = join(root, id.slice(0, 8) + ".ps1");
  const marker = join(root, "launched");
  const contents = " [IO.File]::WriteAllText($env:TEST_MARKER, 'ok')";
  await writeFile(script, contents);
  const hash = createHash("sha256").update(contents).digest("hex");
  const command = recoveryCommand(id, hash);
  assert.ok(command.length <= 259);
  const expression = command.slice(command.indexOf(' -c "') + 5, -1);
  const run = () => promisify(execFile)("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass",
    "-EncodedCommand", Buffer.from(expression, "utf16le").toString("base64")],
  { env: { ...process.env, APPDATA: root, TEST_MARKER: marker } });
  await run();
  assert.equal(await readFile(marker, "utf8"), "ok");
  await rm(marker);
  await writeFile(script, "throw 'tampered'");
  await run();
  await assert.rejects(readFile(marker), { code: "ENOENT" });
});

test("diagnostics contain only fixed categories and allowlisted codes", () => {
  assert.deepEqual(updateFailure("verify-payload", new Error("C:/private/token")), {
    operation: "verify-payload", reason: "integrity",
  });
  assert.deepEqual(updateFailure("untrusted path", { code: "secret", message: "token" }), {
    operation: "handoff", reason: "unexpected",
  });
  assert.deepEqual(updateFailure("handoff", { code: "ENOSPC" }), {
    operation: "handoff", reason: "space", code: "ENOSPC",
  });
});

test("a signed installation cannot fall back to an unsigned update", () => {
  assert.doesNotThrow(() => publisherPolicy(false, { publisherRequired: false }));
  assert.doesNotThrow(() => publisherPolicy(true, { publisherRequired: true }));
  assert.doesNotThrow(() => publisherPolicy(false, { publisherRequired: true }));
  assert.throws(() => publisherPolicy(true, { publisherRequired: false }), { code: "PUBLISHER_INVALID" });
  assert.throws(() => publisherPolicy(undefined, { publisherRequired: false }), { code: "PUBLISHER_INVALID" });
});
