const assert = require("node:assert/strict");
const { mkdir, mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { resumeOnLaunch } = require("../src/update-worker.cjs");

test("launch clears ownership after a completed or restored update", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zenstream-resume-"));
  const original = process.env.ZENSTREAM_DESKTOP_USER_DATA;
  process.env.ZENSTREAM_DESKTOP_USER_DATA = root;
  t.after(async () => {
    if (original === undefined) delete process.env.ZENSTREAM_DESKTOP_USER_DATA;
    else process.env.ZENSTREAM_DESKTOP_USER_DATA = original;
    await rm(root, { recursive: true, force: true });
  });
  const id = "0".repeat(32);
  const updates = join(root, "updates");
  const transaction = join(updates, id);
  await mkdir(transaction, { recursive: true });
  for (const phase of ["verified", "restored"]) {
    await writeFile(join(updates, "active"), id);
    await writeFile(join(transaction, "replacement.json"), JSON.stringify({ phase }));
    assert.equal(await resumeOnLaunch({}), false);
    await assert.rejects(readFile(join(updates, "active")), { code: "ENOENT" });
  }
});
