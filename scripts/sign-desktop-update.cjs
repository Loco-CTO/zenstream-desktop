const { createHash, createPrivateKey, sign } = require("node:crypto");
const { createReadStream } = require("node:fs");
const { readFile, readdir, stat, writeFile } = require("node:fs/promises");
const { join } = require("node:path");
const trust = require("../src/update-trust.cjs");
const { verifyUpdateManifest } = require("../src/update-verification.cjs");

async function signInstaller(
  directory,
  architecture,
  privateKey,
  expectedBuild,
  trustedKeys = trust,
) {
  const build = JSON.parse(
    await readFile(join(directory, "renderer-build.json"), "utf8"),
  );
  if (
    build.desktopSha !== expectedBuild.desktopSha ||
    build.webSha !== expectedBuild.webSha ||
    `v${build.desktopVersion}` !== expectedBuild.tag ||
    !/^[a-f0-9]{40}$/.test(build.desktopSha) ||
    !/^[a-f0-9]{40}$/.test(build.webSha) ||
    !["x64", "arm64"].includes(architecture)
  )
    throw new Error(
      "Installer provenance does not match the resolved release.",
    );
  const version = build.desktopVersion;
  const name = `ZenStream-Setup-${version}-${architecture}.exe`;
  const path = join(directory, name);
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  const digest = hash.digest();
  const { size } = await stat(path);
  const integrity = JSON.parse(await readFile(
    join(directory, `update-integrity-${version}-${architecture}.json`), "utf8"));
  if (integrity.schema !== 1 || integrity.version !== version || integrity.arch !== architecture ||
      integrity.bytes !== size || integrity.sha512 !== digest.toString("hex") ||
      typeof integrity.publisherRequired !== "boolean" ||
      ![integrity.payloadSha512, integrity.workerSha512].every((v) => /^[a-f0-9]{128}$/.test(v ?? ""))) {
    throw new Error("Installer payload integrity does not match the release.");
  }
  const manifests = await Promise.all(
    (await readdir(directory))
      .filter((name) => /^(latest|rc|beta|preview)(?:-arm64)?\.yml$/.test(name))
      .map((name) => readFile(join(directory, name), "utf8")),
  );
  if (
    !manifests.some(
      (metadata) =>
        metadata.includes(name) &&
        metadata.includes(digest.toString("base64")) &&
        metadata.includes(`size: ${size}`),
    )
  )
    throw new Error("Installer does not match the build's update metadata.");
  const channel = version.includes("-rc.") ? "preview" : "stable";
  const manifest = Buffer.from(
    JSON.stringify({
      schema: 1,
      component: "zenstream-desktop",
      platform: "win32",
      arch: architecture,
      version,
      channel,
      webVersion: build.webVersion,
      webCommit: build.webSha,
      expiresAt: new Date(Date.now() + 90 * 86400000).toISOString(),
      installer: {
        name,
        layout: "staged-nsis-v2",
        bytes: size,
        sha512: digest.toString("hex"),
        payloadSha512: integrity.payloadSha512,
        workerSha512: integrity.workerSha512,
        publisherRequired: integrity.publisherRequired,
        url: `https://github.com/Loco-CTO/zenstream-desktop/releases/download/v${version}/${name}`,
      },
    }),
  );
  const signature = sign(null, manifest, privateKey);
  verifyUpdateManifest(manifest, signature, trustedKeys, {
    version,
    channel,
    arch: architecture,
    installedVersion: "0.0.0",
    previewCommit: build.webSha,
  });
  const output = join(
    directory,
    `ZenStream-Update-${version}-${architecture}.json`,
  );
  await writeFile(output, manifest, { flag: "wx" });
  await writeFile(output + ".sig", signature, { flag: "wx" });
}

if (require.main === module) {
  const key = process.env.DESKTOP_UPDATE_SIGNING_PRIVATE_KEY;
  if (!key) {
    console.error("Desktop signing secret is missing.");
    process.exitCode = 1;
  } else {
    delete process.env.DESKTOP_UPDATE_SIGNING_PRIVATE_KEY;
    Promise.resolve()
      .then(() =>
        signInstaller(process.argv[2], process.argv[3], createPrivateKey(key), {
          desktopSha: process.env.GITHUB_SHA,
          webSha: process.env.WEB_SHA,
          tag: process.env.TARGET_TAG,
        }),
      )
      .catch(() => {
        // Never log input, crypto errors that may include input, or private key data.
        console.error(
          "Desktop signing failed. Verify installer provenance and the configured trust root.",
        );
        process.exitCode = 1;
      });
  }
}

module.exports = { signInstaller };
