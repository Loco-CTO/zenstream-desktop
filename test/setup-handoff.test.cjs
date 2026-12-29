const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { randomUUID } = require("node:crypto");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { installWithEngine, setupExitCode, setupLaunchCodes } = require("../src/setup-handoff.cjs");

test("Setup propagates an installer launch failure", async () => {
  const missing = join(tmpdir(), "zenstream-missing-" + randomUUID(), "setup.exe");
  await assert.rejects(installWithEngine(missing, "HKCU", tmpdir()), { code: "ENOENT" });
});

test("Setup requests a launch only for the selected, verified installation scope", async () => {
  assert.equal(setupExitCode(false, "HKCU"), 0);
  assert.equal(setupExitCode(true, "HKCU"), setupLaunchCodes.HKCU);
  assert.equal(setupExitCode(true, "HKLM"), setupLaunchCodes.HKLM);
  assert.throws(() => setupExitCode(true, "unknown"));
  const script = await readFile(join(__dirname, "..", "assets", "setup.nsh"), "utf8");
  for (const [scope, code] of Object.entries(setupLaunchCodes)) {
    assert.match(script, new RegExp(`!define ZENSTREAM_SETUP_LAUNCH_${scope} ${code}\\b`));
  }
});
