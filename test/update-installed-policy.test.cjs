const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { mkdir, mkdtemp, readFile, realpath, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { promisify } = require("node:util");

test("reading installed publisher policy does not lock the installed ASAR", {
  skip: process.platform !== "win32",
}, async (t) => {
  const { createPackage } = require("@electron/asar");
  const root = await realpath(await mkdtemp(join(tmpdir(), "zenstream-policy-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const source = join(root, "source");
  const installation = join(root, "installed");
  const transaction = join(root, "transaction");
  await mkdir(source);
  await mkdir(join(installation, "resources"), { recursive: true });
  await mkdir(transaction);
  await writeFile(join(source, "package.json"), JSON.stringify({ signedSetup: true }));
  await createPackage(source, join(installation, "resources", "app.asar"));
  const script = `
    const { readInstalledPolicy } = require(process.env.TEST_HELPER);
    const { rename } = require("node:fs/promises");
    (async () => {
      const policy = await readInstalledPolicy(process.env.TEST_INSTALL, process.env.TEST_TRANSACTION);
      await rename(process.env.TEST_INSTALL, process.env.TEST_INSTALL + ".previous");
      console.log("POLICY=" + policy);
    })().catch(() => { process.exitCode = 1; });
  `;
  const runElectron = () => promisify(execFile)(require("electron"), ["-e", script], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", TEST_HELPER: require.resolve("../src/update-installed-policy.cjs"),
      TEST_INSTALL: installation, TEST_TRANSACTION: transaction },
    timeout: 45000, windowsHide: true,
  });
  let result;
  for (let attempt = 0; ; attempt++) {
    try {
      result = await runElectron();
      break;
    } catch (error) {
      if (error.code !== "EBUSY" || attempt >= 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
    }
  }
  const { stdout } = result;
  assert.match(stdout, /POLICY=true/);
  assert.ok((await readFile(join(installation + ".previous", "resources", "app.asar"))).length > 0);
});
