const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { join } = require("node:path");
const { test } = require("node:test");
const { setupExitCode, setupLaunchCodes } = require("../src/setup-handoff.cjs");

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
