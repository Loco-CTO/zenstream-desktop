const { randomUUID } = require("node:crypto");
const nativeFs = process.versions.electron ? require("original-fs") : require("node:fs");
const { readFile } = require("node:fs/promises");
const { join } = require("node:path");

async function readInstalledPolicy(installation, transaction) {
  const archive = join(installation, "resources", "app.asar");
  const snapshot = join(transaction, `installed-policy-${randomUUID()}.asar`);
  // Electron retains virtual ASAR handles for the process lifetime. Open only
  // the snapshot through its ASAR filesystem so the installation can be moved.
  await nativeFs.promises.copyFile(archive, snapshot, nativeFs.constants.COPYFILE_EXCL);
  const metadata = JSON.parse(await readFile(join(snapshot, "package.json"), "utf8"));
  if (typeof metadata.signedSetup !== "boolean") throw new Error("Invalid installed publisher policy.");
  return metadata.signedSetup;
}

module.exports = { readInstalledPolicy };
