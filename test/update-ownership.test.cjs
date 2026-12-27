const assert = require("node:assert/strict");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const ownership = require("../src/update-ownership.cjs");

test("Setup and the updater cannot reserve the same installation at once", async (t) => {
  const profile = await mkdtemp(join(tmpdir(), "zenstream-update-owner-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const lock = ownership.ownershipFile(profile);
  const setup = `setup-${process.pid}`;
  const update = "0".repeat(32);
  const claims = await Promise.allSettled([ownership.reserve(lock, setup), ownership.reserve(lock, update)]);
  assert.equal(claims.filter((claim) => claim.status === "fulfilled").length, 1);
  assert.equal(claims.find((claim) => claim.status === "rejected").reason.code, "EEXIST");
  const current = await ownership.owner(lock);
  const competing = current === setup ? update : setup;
  await ownership.release(lock, competing);
  assert.equal(await ownership.owner(lock), current);
  await ownership.release(lock, current);
  await ownership.reserve(lock, competing);
  assert.equal(await ownership.owner(lock), competing);
});
