const { createWriteStream } = require("node:fs");
const { mkdtemp, rm, statfs } = require("node:fs/promises");
const { join } = require("node:path");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const {
  verifyInstallerFile,
  verifyUpdateManifest,
} = require("./update-verification.cjs");

async function downloadVerifiedUpdate({
  directory,
  release,
  manifestBytes,
  signature,
  trust,
  expected,
  onProgress = () => {},
  signal,
  fetchInstaller = fetch,
  filesystemStats = statfs,
}) {
  const descriptor = verifyUpdateManifest(manifestBytes, signature, trust, {
    ...expected,
    version: release.version,
  });
  const { bavail, bsize } = await filesystemStats(directory, { bigint: true });
  if (bavail * bsize < BigInt(descriptor.bytes)) {
    const error = new Error(
      "There is not enough free space for the update download.",
    );
    error.code = "ENOSPC";
    throw error;
  }
  const staging = await mkdtemp(join(directory, "update-"));
  const path = join(staging, descriptor.name);
  const discard = () => rm(staging, { recursive: true, force: true });
  const deadline = AbortSignal.timeout(15 * 60 * 1000);
  const downloadSignal = signal
    ? AbortSignal.any([signal, deadline])
    : deadline;
  let received = 0;
  try {
    const response = await fetchInstaller(descriptor.url, {
      signal: downloadSignal,
    });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw Object.assign(new Error("Update download failed. Retry the download."), { code: "UPDATE_NETWORK" });
    }
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        received += chunk.length;
        if (received > descriptor.bytes)
          return callback(
            new Error("Update download exceeds its verified size."),
          );
        try {
          onProgress(received, descriptor.bytes);
          callback(null, chunk);
        } catch (error) {
          callback(error);
        }
      },
    });
    await pipeline(
      Readable.fromWeb(response.body),
      meter,
      createWriteStream(path, { flags: "wx", mode: 0o600 }),
      { signal: downloadSignal },
    );
    await verifyInstallerFile(path, descriptor);
    downloadSignal.throwIfAborted();
    return {
      path,
      descriptor,
      discard,
      verify: () => verifyInstallerFile(path, descriptor),
    };
  } catch (error) {
    await discard();
    throw error;
  }
}

module.exports = { downloadVerifiedUpdate };
