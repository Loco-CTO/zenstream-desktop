const { downloadVerifiedUpdate } = require("./update-download.cjs");
const { updateFailure } = require("./update-errors.cjs");
const {
  selectUpdateRelease,
  verifyUpdateManifest,
  isNewerVersion,
} = require("./update-verification.cjs");

const githubApi = "https://api.github.com/repos/Loco-CTO/zenstream-desktop/";
const webPreview =
  "https://api.github.com/repos/Loco-CTO/zenstream/branches/preview";
const preferencesKey = "desktop-update-preferences";
const pendingInstallKey = "desktop-update-pending-install";

async function requestBytes(fetcher, url, maximum) {
  const response = await fetcher(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw Object.assign(new Error("The update server is unavailable."), { code: "UPDATE_NETWORK" });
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
  diagnose = () => {},
  now = Date.now,
}) {
  const report = (operation, error) => {
    const failure = updateFailure(operation, error);
    diagnose(failure);
    return failure.reason;
  };
  const saved = store.get(preferencesKey, {});
  let preferences = {
    channel: saved?.channel === "preview" ? "preview" : "stable",
    startup: saved?.startup !== false,
  };
  const previousAttempt = store.get(pendingInstallKey, null);
  let state = { status: "idle", available: null };
  if (typeof previousAttempt === "string") {
    try {
      if (isNewerVersion(previousAttempt, installedVersion))
        state = { status: "install-failed", available: null };
    } catch {
      state = { status: "install-failed", available: null };
    }
    store.set(pendingInstallKey, null);
  }
  let release = null;
  let verifiedEnvelope = null;
  let staged = null;
  let pending = false;
  let previewCommit;
  let transfer;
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
    if (pending || staged || !snapshot().canInstall) return snapshot();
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
        const checkpointKey = `desktop-verified-update-${preferences.channel}`;
        const newestSeen = store.get(checkpointKey, null);
        if (
          typeof newestSeen === "string" &&
          isNewerVersion(newestSeen, candidate.version)
        )
          throw new Error(
            "The update feed returned an older release than the last verified release.",
          );
        store.set(checkpointKey, candidate.version);
        verifiedEnvelope = { manifestBytes, signature };
        release = candidate;
      }
      state = {
        status: release ? "available" : "current",
        available: release?.version ?? null,
      };
    } catch (error) {
      release = null;
      state = { status: "check-failed", available: null, error: report("check", error) };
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
    transfer = new AbortController();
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
        signal: transfer.signal,
        onProgress: (received, total) => {
          state = { ...state, received, total };
        },
      });
      state = { status: "ready", available: release.version };
    } catch (error) {
      state = {
        status: transfer.signal.aborted ? "available" : "download-failed",
        available: release.version,
        error: transfer.signal.aborted ? undefined : report("download", error),
      };
    } finally {
      transfer = undefined;
      pending = false;
    }
    return snapshot();
  }

  function cancel() {
    transfer?.abort();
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
      state = { status: "preparing", available: release.version };
      store.set(pendingInstallKey, release.version);
      await install(staged.path, {
        ...verifiedEnvelope,
        expected: { ...policy(), version: release.version },
      });
      state = { status: "installing", available: release.version };
    } catch (error) {
      store.set(pendingInstallKey, null);
      await staged.discard().catch((cleanupError) => report("handoff", cleanupError));
      staged = null;
      state = { status: "install-failed", available: release.version, error: report("handoff", error) };
    } finally {
      pending = false;
    }
    return snapshot();
  }

  return { snapshot, configure, check, download, cancel, apply };
}

module.exports = { projectUpdates };
