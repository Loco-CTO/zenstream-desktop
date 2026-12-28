const { createHash } = require("node:crypto");
const { createReadStream } = require("node:fs");
const { copyFile, mkdtemp, readFile, rm, stat, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { extractInstaller } = require("../src/update-extract.cjs");
const { payloadDigest, workerDigest } = require("../src/update-integrity.cjs");

async function buildIntegrity(directory, version, arch, publisherRequired = false) {
  if (process.platform !== "win32" || !/^\d+\.\d+\.\d+(?:-rc\.[1-9]\d*)?$/.test(version) ||
      !["x64", "arm64"].includes(arch)) throw new Error("Invalid integrity build.");
  const name = `ZenStream-Setup-${version}-${arch}.exe`;
  const installer = join(directory, name);
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(installer)) hash.update(chunk);
  const sha512 = hash.digest("hex");
  const { size } = await stat(installer);
  const temporary = await mkdtemp(join(tmpdir(), "zenstream-payload-"));
  try {
    const local = join(temporary, name);
    await copyFile(installer, local);
    const payload = await extractInstaller(local);
    const build = JSON.parse(await readFile(join(payload, "resources", "renderer-build.json"), "utf8"));
    if (build.desktopVersion !== version) throw new Error("Extracted release version differs.");
    const metadata = {
      schema: 1, version, arch, bytes: size, sha512, publisherRequired,
      payloadSha512: await payloadDigest(payload),
      workerSha512: await workerDigest(payload),
    };
    await writeFile(join(directory, `update-integrity-${version}-${arch}.json`),
      JSON.stringify(metadata), { flag: "wx" });
    return metadata;
  } finally {
    await rm(temporary, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (require.main === module) {
  const [directory, version, arch] = process.argv.slice(2);
  buildIntegrity(resolve(directory), version, arch, !!process.env.ZENSTREAM_WINDOWS_PUBLISHER?.trim())
    .catch(() => { console.error("Desktop payload integrity generation failed."); process.exitCode = 1; });
}

module.exports = { buildIntegrity };
