const assert = require("node:assert/strict");
const { mkdir, mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { payloadDigest } = require("../src/update-integrity.cjs");
const { stageCandidate } = require("../src/update-staging.cjs");

test("stages and verifies the candidate before the app is allowed to close", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zenstream-staging-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const payload = join(root, "payload");
  const candidate = join(root, "candidate");
  await mkdir(join(payload, "resources"), { recursive: true });
  await writeFile(join(payload, "ZenStream.exe"), "application");
  await writeFile(join(payload, "resources", "app.asar"), "archive");
  const digest = await payloadDigest(payload);

  await stageCandidate({ payload, candidate, digest });
  assert.equal(await readFile(join(candidate, "resources", "app.asar"), "utf8"), "archive");
  await writeFile(join(candidate, "resources", "app.asar"), "tampered");
  await assert.rejects(stageCandidate({ payload, candidate, digest, alreadyStaged: true }), /integrity/);
});
