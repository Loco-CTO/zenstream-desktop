const { downloadVerifiedUpdate } = require("./update-download.cjs");
const {
  selectUpdateRelease,
  verifyUpdateManifest,
} = require("./update-verification.cjs");

const githubApi = "https://api.github.com/repos/Loco-CTO/zenstream-desktop/";
const webPreview =
  "https://api.github.com/repos/Loco-CTO/zenstream/branches/preview";
const preferencesKey = "desktop-update-preferences";

async function requestBytes(fetcher, url, maximum) {
  const response = await fetcher(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("The update server is unavailable.");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maximum)
      throw new Error("The update response exceeded its size limit.");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, size);
}

function projectUpdates({
  store,
  directory,
  trust,
  installedVersion,
  arch,
  fetcher = fetch,
  stageUpdate = downloadVerifiedUpdate,
  install,
  now = Date.now,
}) {
  const saved = store.get(preferencesKey, {});
  let preferences = {
    channel: saved?.channel === "preview" ? "preview" : "stable",
    startup: saved?.startup !== false,
  };
  let state = { status: "idle", available: null };
  let release = null;
  let verifiedEnvelope = null;
  let staged = null;
  let pending = false;
  let previewCommit;
  const snapshot = () => ({
    ...state,
    ...preferences,
    installedVersion,
    canInstall: trust.length > 0 && typeof install === "function",
  });

  async function configure(value) {
    if (pending || state.status === "installing") return snapshot();
    if (
      !value ||
      !["stable", "preview"].includes(value.channel) ||
      typeof value.startup !== "boolean"
    )
      throw new Error("Invalid update preferences.");
    pending = true;
    try {
      if (value.channel !== preferences.channel) {
        await staged?.discard();
        staged = null;
        release = null;
        verifiedEnvelope = null;
        state = { status: "idle", available: null };
      }
      const next = { channel: value.channel, startup: value.startup };
      store.set(preferencesKey, next);
      preferences = next;
    } finally {
      pending = false;
    }
    return snapshot();
  }

  const policy = () => ({
    installedVersion,
    arch,
    channel: preferences.channel,
    previewCommit,
    now: now(),
  });
  const readJson = async (path) =>
    JSON.parse(
      (await requestBytes(fetcher, githubApi + path, 4 * 1024 * 1024)).toString(
        "utf8",
      ),
    );

  async function check() {
    if (pending || staged) return snapshot();
    pending = true;
    state = { status: "checking", available: null };
    release = null;
    verifiedEnvelope = null;
    try {
      const branch =
        preferences.channel === "preview"
          ? JSON.parse(
              (await requestBytes(fetcher, webPreview, 65536)).toString("utf8"),
            )
          : null;
      if (branch && !/^[a-f0-9]{40}$/i.test(branch.commit?.sha ?? ""))
        throw new Error("The preview branch could not be verified.");
      const releases =
        preferences.channel === "stable"
          ? [await readJson("releases/latest")]
          : await readJson("releases?per_page=100");
      previewCommit = branch?.commit.sha;
      const candidate = selectUpdateRelease(releases, policy());
      if (candidate) {
        const [manifestBytes, signature] = await Promise.all([
          requestBytes(fetcher, candidate.manifestUrl, 16 * 1024),
          requestBytes(fetcher, candidate.signatureUrl, 64),
        ]);
        verifyUpdateManifest(manifestBytes, signature, trust, {
          ...policy(),
          version: candidate.version,
        });
        verifiedEnvelope = { manifestBytes, signature };
        release = candidate;
      }
      state = {
        status: release ? "available" : "current",
        available: release?.version ?? null,
      };
    } catch {
      release = null;
      state = { status: "check-failed", available: null };
    } finally {
      pending = false;
    }
    return snapshot();
  }

  async function download() {
    if (
      pending ||
      staged ||
      !release ||
      !verifiedEnvelope ||
      !snapshot().canInstall
    )
      return snapshot();
    pending = true;
    state = {
      status: "downloading",
      available: release.version,
      received: 0,
      total: null,
    };
    try {
      staged = await stageUpdate({
        directory,
        release,
        ...verifiedEnvelope,
        trust,
        expected: policy(),
        fetchInstaller: fetcher,
        onProgress: (received, total) => {
          state = { ...state, received, total };
        },
      });
      state = { status: "ready", available: release.version };
    } catch {
      state = { status: "download-failed", available: release.version };
    } finally {
      pending = false;
    }
    return snapshot();
  }

  async function apply() {
    if (
      pending ||
      state.status !== "ready" ||
      !staged ||
      !snapshot().canInstall
    )
      return snapshot();
    pending = true;
    try {
      verifyUpdateManifest(
        verifiedEnvelope.manifestBytes,
        verifiedEnvelope.signature,
        trust,
        {
          ...policy(),
          version: release.version,
        },
      );
      await staged.verify();
      await install(staged.path);
      state = { status: "installing", available: release.version };
    } catch {
      await staged.discard();
      staged = null;
      state = { status: "install-failed", available: release.version };
    } finally {
      pending = false;
    }
    return snapshot();
  }

  return { snapshot, configure, check, download, apply };
}

module.exports = { projectUpdates };
