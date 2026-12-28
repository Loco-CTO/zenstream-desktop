const assert = require("node:assert/strict");
const { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { replacement, renameDirectory } = require("../src/update-replacement.cjs");

test("retries transient Windows directory locks and stops on other errors", async () => {
  let moves = 0;
  let delays = 0;
  await renameDirectory("source", "target", {
    retry: true,
    move: async () => {
      if (++moves < 3) throw Object.assign(new Error("locked"), { code: "EPERM" });
    },
    delay: async () => { delays++; },
  });
  assert.equal(moves, 3);
  assert.equal(delays, 2);
  await assert.rejects(renameDirectory("source", "target", {
    retry: true,
    move: async () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); },
    delay: async () => { throw new Error("must not retry"); },
  }), { code: "ENOENT" });
  moves = 0;
  await assert.rejects(renameDirectory("source", "target", {
    retry: true,
    move: async () => { moves++; throw Object.assign(new Error("locked"), { code: "EBUSY" }); },
    delay: async () => {},
  }), { code: "EBUSY" });
  assert.equal(moves, 40);
});

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "zenstream-replacement-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installation = join(root, "installed");
  const transaction = join(root, "transaction");
  const profile = join(root, "profile");
  await Promise.all([installation, transaction, profile].map((path) => mkdir(path)));
  await writeFile(join(installation, "version"), "previous");
  await writeFile(join(profile, "download"), "saved media");
  const options = {
    installation,
    transaction,
    id: "0".repeat(32),
    protectedPaths: [profile],
  };
  const attempt = await replacement(options);
  await mkdir(attempt.candidate);
  await writeFile(join(attempt.candidate, "version"), "candidate");
  return { options, attempt, profile };
}

test("requires confirmation after exchanging application binaries", async (t) => {
  const { options, attempt, profile } = await fixture(t);
  const steps = [];
  const observed = await replacement({ ...options, onStep: (step) => steps.push(step) });
  await observed.replace();
  assert.deepEqual(steps, ["write-replacement-journal", "move-previous", "move-candidate", "write-replacement-journal"]);
  assert.equal(await attempt.phase(), "verifying");
  assert.equal(await readFile(join(options.installation, "version"), "utf8"), "candidate");
  assert.equal(await readFile(join(attempt.backup, "version"), "utf8"), "previous");
  await attempt.confirm();
  assert.equal(await attempt.phase(), "verified");
  assert.equal(await attempt.restore(), false);
  assert.equal(await readFile(join(profile, "download"), "utf8"), "saved media");
});

test("a fresh process can recover from interruption after moving the previous tree", async (t) => {
  const { options, attempt, profile } = await fixture(t);
  await writeFile(join(options.transaction, "replacement.json"), JSON.stringify({
    id: options.id,
    installed: options.installation,
    phase: "replacing",
  }));
  await rename(options.installation, attempt.backup);
  const resumed = await replacement(options);
  assert.equal(await resumed.restore(), true);
  assert.equal(await resumed.restore(), false);
  assert.equal(await readFile(join(options.installation, "version"), "utf8"), "previous");
  assert.equal(await readFile(join(profile, "download"), "utf8"), "saved media");
});

test("restores previous binaries when candidate startup cannot be confirmed", async (t) => {
  const { options, attempt } = await fixture(t);
  await attempt.replace();
  await attempt.restore();
  assert.equal(await attempt.phase(), "restored");
  assert.equal(await readFile(join(options.installation, "version"), "utf8"), "previous");
});

test("recovers when the candidate was moved before the journal could be updated", async (t) => {
  const { options, attempt, profile } = await fixture(t);
  await writeFile(join(options.transaction, "replacement.json"), JSON.stringify({
    id: options.id, installed: options.installation, phase: "replacing",
  }));
  await rename(options.installation, attempt.backup);
  await rename(attempt.candidate, options.installation);
  const resumed = await replacement(options);
  assert.equal(await resumed.restore(), true);
  assert.equal(await resumed.phase(), "restored");
  assert.equal(await readFile(join(options.installation, "version"), "utf8"), "previous");
  assert.equal(await readFile(join(profile, "download"), "utf8"), "saved media");
});

test("rejects a download or profile inside the application directory", async (t) => {
  const { options } = await fixture(t);
  const folder = join(options.installation, "downloads");
  await mkdir(folder);
  await assert.rejects(replacement({ ...options, protectedPaths: [folder] }), /within/);
});
