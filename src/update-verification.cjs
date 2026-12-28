const {
  createHash,
  createPublicKey,
  timingSafeEqual,
  verify,
} = require("node:crypto");
const { createReadStream } = require("node:fs");

const releasePattern =
  /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-rc\.([1-9]\d{0,8}))?$/;
const releaseBase =
  "https://github.com/Loco-CTO/zenstream-desktop/releases/download/";
const maxManifestBytes = 16 * 1024;
const maxInstallerBytes = 2 ** 31;

function parseVersion(version) {
  const match = typeof version === "string" && releasePattern.exec(version);
  if (!match) throw new Error("Invalid update version.");
  return [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    match[4] ? Number(match[4]) : Infinity,
  ];
}

function isNewerVersion(candidate, installed) {
  const next = parseVersion(candidate);
  const current = parseVersion(installed);
  const firstDifference = next.findIndex(
    (value, index) => value !== current[index],
  );
  return (
    firstDifference !== -1 && next[firstDifference] > current[firstDifference]
  );
}

function selectUpdateRelease(releases, { channel, installedVersion, arch }) {
  let selected = null;
  for (const release of releases) {
    const match =
      typeof release.tag_name === "string" && /^v(.+)$/.exec(release.tag_name);
    if (!match || !releasePattern.test(match[1]) || release.draft) continue;
    const version = match[1];
    const prerelease = Number.isFinite(parseVersion(version)[3]);
    if (prerelease !== Boolean(release.prerelease)) continue;
    if (prerelease && channel !== "preview") continue;
    if (!isNewerVersion(version, selected?.version ?? installedVersion))
      continue;
    const base = `${releaseBase}${release.tag_name}/`;
    const installer = `ZenStream-Setup-${version}-${arch}.exe`;
    const manifest = `ZenStream-Update-${version}-${arch}.json`;
    const assets = new Set(
      release.assets?.flatMap(({ name, browser_download_url }) =>
        browser_download_url === base + name ? [name] : [],
      ) ?? [],
    );
    if (
      ![installer, manifest, manifest + ".sig"].every((name) =>
        assets.has(name),
      )
    )
      continue;
    selected = {
      version,
      manifestUrl: base + manifest,
      signatureUrl: base + manifest + ".sig",
    };
  }
  return selected;
}

function validateUpdateManifest(bytes, signature, trust, expected) {
  if (
    !Buffer.isBuffer(bytes) ||
    bytes.length > maxManifestBytes ||
    !Buffer.isBuffer(signature) ||
    signature.length !== 64
  )
    throw new Error("Invalid update manifest envelope.");
  if (
    !trust.some((publicKey) => {
      const key = createPublicKey(publicKey);
      return (
        key.asymmetricKeyType === "ed25519" &&
        verify(null, bytes, key, signature)
      );
    })
  )
    throw new Error("Update manifest signature is invalid.");

  const manifest = JSON.parse(bytes.toString("utf8"));
  if (
    !manifest ||
    manifest.schema !== 1 ||
    manifest.component !== "zenstream-desktop" ||
    manifest.platform !== "win32" ||
    manifest.arch !== expected.arch ||
    !["x64", "arm64"].includes(manifest.arch)
  )
    throw new Error("Update is incompatible with this application.");

  const version = parseVersion(manifest.version);
  const renderer = parseVersion(manifest.webVersion);
  const preview = Number.isFinite(version[3]);
  const channel = preview ? "preview" : "stable";
  if (
    manifest.version !== expected.version ||
    manifest.channel !== channel ||
    !["stable", "preview"].includes(expected.channel) ||
    (preview && expected.channel !== "preview") ||
    renderer[0] !== version[0] ||
    renderer[1] !== version[1] ||
    Number.isFinite(renderer[3]) !== preview
  )
    throw new Error(
      "Update does not match its release or embedded Web version.",
    );
  if (
    preview &&
    (!/^[a-f0-9]{40}$/i.test(expected.previewCommit ?? "") ||
      manifest.webCommit !== expected.previewCommit)
  )
    throw new Error(
      "The embedded Web revision is outside the current preview channel.",
    );
  if (!isNewerVersion(manifest.version, expected.installedVersion))
    throw new Error("Update is not newer than the installed version.");

  const expires = Date.parse(manifest.expiresAt);
  if (!Number.isFinite(expires) || expires <= (expected.now ?? Date.now()))
    throw new Error("Update manifest has expired.");
  const name = `ZenStream-Setup-${manifest.version}-${manifest.arch}.exe`;
  const url = `${releaseBase}v${manifest.version}/${name}`;
  if (manifest.installer?.layout !== "staged-nsis-v2") {
    const error = new Error("This release requires a manual in-place installation.");
    error.code = "MANUAL_MIGRATION";
    throw error;
  }
  if (
    manifest.installer?.name !== name ||
    manifest.installer.url !== url ||
    !Number.isSafeInteger(manifest.installer.bytes) ||
    manifest.installer.bytes <= 0 ||
    manifest.installer.bytes > maxInstallerBytes ||
    typeof manifest.installer.sha512 !== "string" ||
    !/^[a-f0-9]{128}$/.test(manifest.installer.sha512) ||
    ![manifest.installer.payloadSha512, manifest.installer.workerSha512]
      .every((digest) => typeof digest === "string" && /^[a-f0-9]{128}$/.test(digest)) ||
    typeof manifest.installer.publisherRequired !== "boolean"
  )
    throw new Error("Invalid update installer descriptor.");

  return Object.freeze({ ...manifest.installer, version: manifest.version,
    webCommit: manifest.webCommit, webVersion: manifest.webVersion });
}

function verifyUpdateManifest(bytes, signature, trust, expected) {
  try {
    return validateUpdateManifest(bytes, signature, trust, expected);
  } catch (error) {
    error.code ??= "UPDATE_INTEGRITY";
    throw error;
  }
}

async function verifyInstallerFile(path, descriptor) {
  const hash = createHash("sha512");
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    size += chunk.length;
    if (size > descriptor.bytes)
      throw Object.assign(new Error("Update installer length is invalid."), { code: "UPDATE_INTEGRITY" });
    hash.update(chunk);
  }
  if (
    size !== descriptor.bytes ||
    !timingSafeEqual(hash.digest(), Buffer.from(descriptor.sha512, "hex"))
  )
    throw Object.assign(new Error("Update installer verification failed."), { code: "UPDATE_INTEGRITY" });
}

module.exports = {
  isNewerVersion,
  selectUpdateRelease,
  verifyUpdateManifest,
  verifyInstallerFile,
};
