const assert = require("node:assert/strict");
const { createHash, generateKeyPairSync, sign } = require("node:crypto");
const {
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const test = require("node:test");
const { downloadVerifiedUpdate } = require("../src/update-download.cjs");
const { projectUpdates } = require("../src/project-updates.cjs");
const { signInstaller } = require("../scripts/sign-desktop-update.cjs");

test("known insufficient disk space rejects a verified download before fetching", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zenstream-update-space-"));
  t.after(() => rm(directory, { recursive: true }));
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  await assert.rejects(
    downloadVerifiedUpdate({
      directory,
      release: { version: manifest.version },
      manifestBytes,
      trust,
      expected,
      signature: sign(null, manifestBytes, privateKey),
      filesystemStats: async () => ({ bavail: 0n, bsize: 4096n }),
      fetchInstaller: async () =>
        assert.fail("must not start an oversized download"),
    }),
    { code: "ENOSPC" },
  );
  assert.deepEqual(await readdir(directory), []);
});
const {
  selectUpdateRelease,
  verifyUpdateManifest,
  verifyInstallerFile,
} = require("../src/update-verification.cjs");

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const trust = [publicKey.export({ type: "spki", format: "pem" })];
const previewCommit = "a".repeat(40);
const base = "https://github.com/Loco-CTO/zenstream-desktop/releases/download/";
const fixture = Buffer.from("development installer fixture");
const name = "ZenStream-Setup-1.13.0-rc.2-x64.exe";
const manifest = {
  schema: 1,
  component: "zenstream-desktop",
  platform: "win32",
  arch: "x64",
  version: "1.13.0-rc.2",
  webVersion: "1.13.0-rc.1",
  webCommit: previewCommit,
  channel: "preview",
  expiresAt: "2027-01-01T00:00:00Z",
  installer: {
    name,
    layout: "staged-nsis-v2",
    payloadSha512: "a".repeat(128),
    workerSha512: "b".repeat(128),
    publisherRequired: false,
    url: base + "v1.13.0-rc.2/" + name,
    bytes: fixture.length,
    sha512: createHash("sha512").update(fixture).digest("hex"),
  },
};
const expected = {
  channel: "preview",
  installedVersion: "1.12.1",
  version: manifest.version,
  arch: "x64",
  previewCommit,
  now: Date.parse("2026-12-01T00:00:00Z"),
};

test("release signer verifies provenance and signs a same-build installer with the expected key", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zenstream-update-sign-"));
  t.after(() => rm(directory, { recursive: true }));
  const build = {
    desktopVersion: manifest.version,
    desktopSha: "b".repeat(40),
    webVersion: manifest.webVersion,
    webSha: previewCommit,
  };
  await writeFile(
    join(directory, "renderer-build.json"),
    JSON.stringify(build),
  );
  await writeFile(join(directory, name), fixture);
  const integrityPath = join(directory, `update-integrity-${manifest.version}-x64.json`);
  const integrity = {
    schema: 1, version: manifest.version, arch: "x64", bytes: fixture.length,
    sha512: manifest.installer.sha512, payloadSha512: manifest.installer.payloadSha512,
    workerSha512: manifest.installer.workerSha512, publisherRequired: false,
  };
  await writeFile(integrityPath, JSON.stringify(integrity));
  const hash = createHash("sha512").update(fixture).digest("base64");
  await writeFile(
    join(directory, "latest.yml"),
    `path: ${name}\nsha512: ${hash}\nsize: ${fixture.length}\n`,
  );
  const provenance = { ...build, tag: `v${manifest.version}` };
  await assert.rejects(
    signInstaller(
      directory,
      "x64",
      privateKey,
      { ...provenance, webSha: "c".repeat(40) },
      trust,
    ),
    /provenance/,
  );
  await assert.rejects(
    signInstaller(directory, "x64", privateKey, provenance, []),
    /signature/,
  );
  await signInstaller(directory, "x64", privateKey, provenance, trust);
  const output = join(
    directory,
    `ZenStream-Update-${manifest.version}-x64.json`,
  );
  const verified = verifyUpdateManifest(
    await readFile(output),
    await readFile(output + ".sig"),
    trust,
    expected,
  );
  await verifyInstallerFile(join(directory, name), verified);
  assert.equal(verified.payloadSha512, integrity.payloadSha512);
  assert.equal(verified.workerSha512, integrity.workerSha512);
});

test("an interrupted download removes the partial installer", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zenstream-update-cancel-"));
  t.after(() => rm(directory, { recursive: true }));
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  const controller = new AbortController();
  await assert.rejects(
    downloadVerifiedUpdate({
      directory,
      release: { version: manifest.version },
      manifestBytes,
      trust,
      expected,
      signature: sign(null, manifestBytes, privateKey),
      signal: controller.signal,
      fetchInstaller: async () =>
        new Response(
          new ReadableStream({
            start(stream) {
              stream.enqueue(fixture.subarray(0, 3));
            },
          }),
        ),
      onProgress: () => controller.abort(),
    }),
    { name: "AbortError" },
  );
  assert.deepEqual(await readdir(directory), []);
});

function validate(value = manifest, policy = expected) {
  const bytes = Buffer.from(JSON.stringify(value));
  return verifyUpdateManifest(
    bytes,
    sign(null, bytes, privateKey),
    trust,
    policy,
  );
}

test("verified releases honor channel, compatibility, freshness and rollback rules", () => {
  assert.equal(validate().version, manifest.version);
  assert.throws(
    () => validate(manifest, { ...expected, channel: "stable" }),
    /release/,
  );
  assert.throws(
    () => validate(manifest, { ...expected, installedVersion: "1.13.0" }),
    /newer/,
  );
  assert.throws(
    () =>
      validate(manifest, { ...expected, now: Date.parse(manifest.expiresAt) }),
    /expired/,
  );
  assert.throws(
    () => validate({ ...manifest, webVersion: "1.12.1" }),
    /embedded Web/,
  );
  assert.throws(
    () => validate({ ...manifest, webCommit: "b".repeat(40) }),
    /preview channel/,
  );
  assert.throws(
    () =>
      validate({
        ...manifest,
        installer: {
          ...manifest.installer,
          url: "https://example.invalid/Setup.exe",
        },
      }),
    /descriptor/,
  );
});

test("tampered metadata and untrusted keys fail closed", () => {
  const bytes = Buffer.from(JSON.stringify(manifest));
  const signature = sign(null, bytes, privateKey);
  assert.throws(
    () => verifyUpdateManifest(bytes, signature, [], expected),
    /signature/,
  );
  bytes[0] ^= 1;
  assert.throws(
    () => verifyUpdateManifest(bytes, signature, trust, expected),
    /signature/,
  );
});

test("legacy and incomplete payload descriptors cannot fall back to publisher checks", () => {
  assert.throws(() => validate({ ...manifest, installer: {
    ...manifest.installer, layout: "staged-nsis-v1",
  } }), { code: "MANUAL_MIGRATION" });
  for (const field of ["payloadSha512", "workerSha512", "publisherRequired"]) {
    const installer = { ...manifest.installer };
    delete installer[field];
    assert.throws(() => validate({ ...manifest, installer }), /descriptor/);
  }
});

test("verify the staged bytes before accepting an installer", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "zenstream-update-test-"));
  t.after(() => rm(folder, { recursive: true }));
  const path = join(folder, name);
  const descriptor = validate();
  await writeFile(path, fixture);
  await verifyInstallerFile(path, descriptor);
  const corrupt = Buffer.from(fixture);
  corrupt[0] ^= 1;
  await writeFile(path, corrupt);
  await assert.rejects(
    verifyInstallerFile(path, descriptor),
    /verification failed/,
  );
  await writeFile(path, corrupt.subarray(0, 1));
  await assert.rejects(
    verifyInstallerFile(path, descriptor),
    /verification failed/,
  );
});

test("release discovery requires all same-tag assets and honors the selected channel", () => {
  function release(version, prerelease, commit, complete = true) {
    const tag = "v" + version;
    const stem = `ZenStream-Update-${version}-x64.json`;
    return {
      tag_name: tag,
      prerelease,
      target_commitish: commit,
      assets: [
        `ZenStream-Setup-${version}-x64.exe`,
        stem,
        ...(complete ? [stem + ".sig"] : []),
      ].map((name) => ({
        name,
        browser_download_url: base + tag + "/" + name,
      })),
    };
  }
  const releases = [
    release("1.13.0-rc.3", true, "current", false),
    release("1.13.0-rc.2", true, "current"),
    release("1.12.2", false),
  ];
  const policy = { ...expected, previewCommit: "current" };
  assert.equal(selectUpdateRelease(releases, policy).version, "1.13.0-rc.2");
  assert.equal(
    selectUpdateRelease(releases, { ...policy, channel: "stable" }).version,
    "1.12.2",
  );
});

test("stages a verified download and removes a failed partial file", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zenstream-update-stage-"));
  t.after(() => rm(directory, { recursive: true }));
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  const options = {
    directory,
    release: { version: manifest.version },
    manifestBytes,
    trust,
    expected,
    signature: sign(null, manifestBytes, privateKey),
    fetchInstaller: async (url) => {
      assert.equal(url, manifest.installer.url);
      return new Response(fixture);
    },
  };
  const progress = [];
  const staged = await downloadVerifiedUpdate({
    ...options,
    onProgress: (received, total) => progress.push([received, total]),
  });
  await staged.verify();
  assert.deepEqual(progress.at(-1), [fixture.length, fixture.length]);
  await staged.discard();
  await assert.rejects(
    downloadVerifiedUpdate({
      ...options,
      fetchInstaller: async () => new Response(fixture.subarray(1)),
    }),
    /verification failed/,
  );
  assert.deepEqual(await readdir(directory), []);
});

test("persists channel and waits for separate user actions to download and install", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zenstream-update-actions-"));
  t.after(() => rm(directory, { recursive: true }));
  const values = new Map();
  const bytes = Buffer.from(JSON.stringify(manifest));
  const tag = "v" + manifest.version;
  const manifestName = `ZenStream-Update-${manifest.version}-x64.json`;
  const assets = [name, manifestName, manifestName + ".sig"].map((asset) => ({
    name: asset,
    browser_download_url: base + tag + "/" + asset,
  }));
  let downloads = 0;
  let installs = 0;
  const options = {
    store: {
      get: (key, fallback) => values.get(key) ?? fallback,
      set: (key, value) => values.set(key, value),
    },
    directory,
    trust,
    installedVersion: "1.12.1",
    arch: "x64",
    now: () => expected.now,
    fetcher: async (url) => {
      if (url.endsWith("/branches/preview"))
        return Response.json({ commit: { sha: previewCommit } });
      if (url.endsWith("/releases?per_page=100"))
        return Response.json([
          {
            tag_name: tag,
            prerelease: true,
            target_commitish: previewCommit,
            assets,
          },
        ]);
      if (url.endsWith(".sig"))
        return new Response(sign(null, bytes, privateKey));
      if (url.endsWith(".json")) return new Response(bytes);
      downloads++;
      return new Response(fixture);
    },
    stageUpdate: (parameters) =>
      downloadVerifiedUpdate({
        ...parameters,
        expected: { ...parameters.expected, now: expected.now },
      }),
    install: async (path) => {
      await verifyInstallerFile(path, validate());
      installs++;
    },
  };
  const updates = projectUpdates(options);
  await updates.configure({ channel: "preview", startup: false });
  assert.equal(projectUpdates(options).snapshot().startup, false);
  assert.equal(projectUpdates(options).snapshot().channel, "preview");
  assert.equal((await updates.check()).status, "available");
  assert.equal(values.get("desktop-verified-update-preview"), manifest.version);
  assert.equal(downloads, 0);
  assert.equal((await updates.download()).status, "ready");
  assert.equal(installs, 0);
  assert.equal((await updates.apply()).status, "installing");
  assert.equal((await updates.apply()).status, "installing");
  assert.equal(installs, 1);
  const reopened = projectUpdates(options);
  assert.equal(reopened.snapshot().status, "install-failed");
  values.set("desktop-verified-update-preview", "1.13.0-rc.3");
  assert.equal((await reopened.check()).status, "check-failed");
});
