// Offline verification for a manually downloaded release. This command never
// executes the installer. Obtain this script and its trust root from a trusted
// Desktop checkout before using it to verify downloaded files.
const { createPublicKey, verify } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const { basename } = require("node:path");
const trust = require("../src/update-trust.cjs");
const { verifyInstallerFile } = require("../src/update-verification.cjs");

async function verifyRelease(manifestPath, signaturePath, installerPath, version) {
  if (!/^\d+\.\d+\.\d+(?:-rc\.[1-9]\d*)?$/.test(version ?? "")) throw new Error("Invalid version.");
  const bytes = await readFile(manifestPath);
  const signature = await readFile(signaturePath);
  if (bytes.length > 16384 || signature.length !== 64 || !trust.some((pem) => {
    const key = createPublicKey(pem);
    return key.asymmetricKeyType === "ed25519" && verify(null, bytes, key, signature);
  })) throw new Error("Release signature is invalid.");
  const manifest = JSON.parse(bytes.toString("utf8"));
  const name = `ZenStream-Setup-${version}-x64.exe`;
  const installer = manifest.installer;
  if (manifest.schema !== 1 || manifest.component !== "zenstream-desktop" ||
      manifest.platform !== "win32" || manifest.arch !== "x64" || manifest.version !== version ||
      manifest.channel !== (version.includes("-rc.") ? "preview" : "stable") ||
      !Number.isFinite(Date.parse(manifest.expiresAt)) || Date.parse(manifest.expiresAt) <= Date.now() ||
      installer?.name !== name || basename(installerPath) !== name ||
      installer.url !== `https://github.com/Loco-CTO/zenstream-desktop/releases/download/v${version}/${name}` ||
      !Number.isSafeInteger(installer.bytes) || installer.bytes <= 0 || installer.bytes > 2 ** 31 ||
      !/^[a-f0-9]{128}$/.test(installer.sha512 ?? "")) throw new Error("Release descriptor is invalid.");
  await verifyInstallerFile(installerPath, installer);
  return manifest;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  (args.length === 4 ? verifyRelease(...args) : Promise.reject(new Error("Invalid arguments.")))
    .then(() => console.log("Desktop release signature and installer verified."))
    .catch(() => { console.error("Desktop release verification failed."); process.exitCode = 1; });
}

module.exports = { verifyRelease };
