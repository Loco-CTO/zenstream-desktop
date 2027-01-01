const { createHash, randomUUID } = require("node:crypto");
const { createReadStream, createWriteStream } = require("node:fs");
const { mkdir, rename, rm, stat, writeFile } = require("node:fs/promises");
const { statfsSync, accessSync, constants, statSync } = require("node:fs");
const { join, isAbsolute } = require("node:path");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { setTimeout: delay } = require("node:timers/promises");
const { DownloadStore } = require("./store.cjs");
const { DesktopAccountTransfer } = require("./account-transfer.cjs");
const { errorCode } = require("./diagnostics.cjs");
const { subtitleLabel } = require("./subtitle-language.cjs");
const { queueDraft, stateField, stateKind } = require("./item-state.cjs");

const qualities = ["original", "video-720p", "video-1080p"];
const seriesCheckInterval = 5 * 60 * 1000;
const active = ["queued", "preparing", "downloading"];
const assetPending = ["queued", "preparing", "running"];
const idPattern = /^[a-f0-9-]{36}$/i;
const sessionCookie =
  /^(?:__Host-zenstream-session|zenstream-session(?:-[a-z0-9-]+)?)$/i;
const refreshCookie = /^(?:__Host-)?zenstream-refresh(?:-[a-z0-9-]+)?$/i;

function fileStamp(data) {
  return [data.dev, data.ino, data.size, data.mtimeNs, data.ctimeNs].join(":");
}

async function hashMedia(path, signal) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path, { signal })) hash.update(bytes);
  return hash.digest("hex");
}

class HttpError extends Error {
  constructor(status, detail) {
    super("Orchestrator returned " + status);
    this.status = status;
    this.detail = detail;
  }
}

function mediaUrl(id, file) {
  return "zenstream-local://downloads/" + id + "/" + file;
}

function byteRange(value, size) {
  if (value === null) return { start: 0, end: size - 1, status: 200 };
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1]
    ? Number(match[1])
    : Math.max(0, size - Number(match[2]));
  const end =
    match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (
    start >= size ||
    start > end ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end)
  )
    return null;
  return { start, end, status: 206 };
}

function text(value, max = 300) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function itemSnapshot(item) {
  if (
    !item ||
    !text(item.Id, 201) ||
    item.Id.length > 200 ||
    !["Movie", "Episode", "Audio", "MusicAlbum"].includes(item.Type)
  ) {
    throw new Error("This title cannot be downloaded.");
  }
  return {
    itemId: item.Id,
    libraryId: text(item.LibraryId),
    libraryName: text(item.LibraryName),
    originalTitle: text(item.OriginalTitle),
    artistId: text(item.ArtistId),
    lastPlayedAt: text(item.UserData?.LastPlayedAt),
    artist: text(item.AlbumArtist) || text(item.Artists?.[0]),
    favorite: item.UserData?.IsFavorite === true,
    following: item.UserData?.IsFollowing === true,
    completed: item.UserData?.Played === true,
    title: text(item.Name) || "Untitled",
    type: item.Type,
    parentId: text(item.Type === "Episode" ? item.SeriesId : item.AlbumId),
    parentTitle: text(item.Type === "Episode" ? item.SeriesName : item.Album),
    seasonId: text(item.SeasonId),
    seasonName: text(item.SeasonName),
    disc: Number.isSafeInteger(item.DiscNumber) ? item.DiscNumber : undefined,
    season: Number.isSafeInteger(item.ParentIndexNumber)
      ? item.ParentIndexNumber
      : null,
    index: Number.isSafeInteger(item.IndexNumber) ? item.IndexNumber : null,
    overview: text(item.Overview, 6000),
    year: Number.isSafeInteger(item.ProductionYear)
      ? item.ProductionYear
      : null,
    resumeAt: Math.max(
      0,
      Number(item.UserData?.PlaybackPositionTicks) / 10_000_000 || 0,
    ),
  };
}

function belongsToSeries(entry, follow) {
  return (
    entry.type === "Episode" &&
    (entry.parentId === follow.id || follow.seen?.includes(entry.itemId))
  );
}

function displayDetails(item) {
  if (!item) return {};
  const metadata = item.metadata ?? {};
  const releaseDate = text(metadata.date) || text(metadata.releaseDate);
  const year = [metadata.year, releaseDate]
    .map((value) => /^(\d{4})/.exec(String(value ?? "")))
    .find(Boolean);
  const genres = metadata.genres ?? metadata.tags;
  const duration = [item.durationSeconds, metadata.durationSeconds, metadata.runtimeMinutes * 60]
    .find((seconds) => Number.isFinite(seconds) && seconds > 0);
  return {
    ...(year ? { year: Number(year[1]) } : {}),
    ...(releaseDate ? { releaseDate } : {}),
    ...(duration ? { duration } : {}),
    ...(Array.isArray(genres) ? { genres: genres.slice(0, 50).map((genre) => text(genre)).filter(Boolean) } : {}),
    ...(metadata.officialRating || metadata.certification
      ? { officialRating: text(metadata.officialRating) || text(metadata.certification) } : {}),
    ...(Number.isFinite(metadata.communityRating) ? { communityRating: metadata.communityRating } : {}),
  };
}

function catalogueContext(entry, bundle) {
  const items = Array.isArray(bundle.items) ? bundle.items : [];
  const saved = items.find((item) => item?.id === entry.itemId);
  const parentId = text(entry.type === "Episode" ? saved?.seriesId : saved?.albumId) || entry.parentId;
  const seasonId = text(saved?.seasonId) || entry.seasonId;
  const parent = items.find((item) => item?.id === parentId);
  const season = items.find((item) => item?.id === seasonId);
  const parentMetadata = parent?.metadata;
  return {
    ...displayDetails(saved),
    title: text(saved?.name) || entry.title,
    libraryId: text(saved?.libraryId) || entry.libraryId,
    libraryName: text(saved?.libraryName) || entry.libraryName,
    parentId,
    parentTitle: text(parent?.name) || text(saved?.seriesName) || text(saved?.metadata?.album) || entry.parentTitle,
    parentOverview: text(parentMetadata?.overview, 6000) || entry.parentOverview,
    parentYear: displayDetails(parent).year ?? saved?.seriesProductionYear ?? entry.parentYear,
    parentDetails: { ...entry.parentDetails, ...displayDetails(parent) },
    seasonId,
    seasonName: text(season?.name) || entry.seasonName,
    season: saved?.seasonNumber ?? entry.season,
    index: (entry.type === "Audio" ? saved?.trackNumber : saved?.episodeNumber) ?? entry.index,
    disc: saved?.discNumber ?? entry.disc,
    originalTitle: text(saved?.metadata?.originalTitle) || entry.originalTitle,
    overview: text(saved?.metadata?.overview, 6000) || entry.overview,
    artistId: text(saved?.artistId) || entry.artistId,
    artist: text(saved?.metadata?.albumArtist) || entry.artist,
    following: saved?.userState?.following ?? entry.following,
    favorite: saved?.userState?.favorite ?? entry.favorite,
    catalogueSaved: Boolean(saved) &&
      (entry.type !== "Episode" || Boolean(parent && season)),
  };
}

// Match the offline bundle's policy for artwork. Persist only same-origin
// catalog image routes and their public version/language parameters.
function catalogueArtwork(items) {
  const result = [];
  for (const item of items) {
    for (const type of ["Primary", "Backdrop"]) {
      const image = item.metadata?.images?.[type];
      if (!image || typeof image !== "object" || ["deezer", "utaitedb"].includes(image.provider))
        continue;
      let original;
      try { original = new URL(image.url || "", "https://catalog.invalid"); }
      catch { continue; }
      if (!image.url || /^artist-[a-f0-9]{64}$/.test(original.searchParams.get("v") ?? ""))
        continue;
      const query = new URLSearchParams();
      for (const key of ["language", "v"]) {
        const value = original.searchParams.get(key);
        if (value) query.set(key, value);
      }
      query.set("w", type === "Backdrop" ? "1280" : "320");
      result.push({
        itemId: item.id,
        type,
        url: "/api/catalog/items/" + encodeURIComponent(item.id) + "/images/" + type + "?" + query,
      });
    }
  }
  return result;
}

function needsPresentationRepair(entry) {
  if (!entry.id || !entry.itemId) return false;
  const images = entry.files?.images ?? {};
  const backdrop = images.backdrop || entry.files?.artworkIsBackdrop;
  return Boolean(entry.presentationMissing?.length) || !entry.catalogueSaved || !entry.files?.artwork ||
    (entry.type === "Movie" && !backdrop) ||
    (entry.type === "Episode" && (!images["parent-artwork"] || !images["parent-backdrop"]));
}

const presentationImages = ["backdrop", "parent-artwork", "parent-backdrop", "season-artwork"];

function forgetPresentationFile(files, name) {
  if (name === "artwork") {
    delete files.artwork;
    delete files.artworkIsBackdrop;
  } else if (presentationImages.includes(name)) {
    delete files.images[name];
  }
}

async function savedAttachmentBytes(folder, files) {
  const names = [
    ...(files.artwork ? ["artwork"] : []),
    ...presentationImages.filter((name) => files.images?.[name]),
    ...(files.subtitles ?? []).slice(0, 16).map((track) => track.name)
      .filter((name) => /^sub-\d+\.vtt$/.test(name)),
  ];
  const sizes = await Promise.all(names.map(async (name) => {
    try {
      const data = await stat(join(folder, name));
      return data.isFile() ? data.size : 0;
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return 0;
      throw error;
    }
  }));
  return sizes.reduce((total, size) => total + size, 0);
}

class CapacityError extends Error {}

function available(folder) {
  try {
    const { bavail, bsize } = statfsSync(folder);
    return bavail * bsize;
  } catch {
    return null;
  }
}

class DesktopDownloads {
  constructor({
    upstream,
    origin,
    cookies,
    directory,
    store,
    diagnostics,
    changed,
    inventoryUnavailable = () => {},
    onOffline = () => {},
  }) {
    this.upstream = upstream;
    this.origin = origin;
    this.cookies = cookies;
    this.store = store ?? new DownloadStore(directory);
    this.changed = changed;
    this.inventoryUnavailable = inventoryUnavailable;
    this.diagnostics = diagnostics;
    this.onOffline = onOffline;
    this.profileKey = "profile:" + upstream.href;
    this.cleanupKey = "logout-cleanup:" + upstream.href;
    this.signInJournalKey = "auth-cookie-handover:" + upstream.href;
    this.signInAcknowledgementKey = "auth-cookie-pending-ack:" + upstream.href;
    this.cleanupRequired = this.store.get(this.cleanupKey, false) === true;
    this.handoverPending = this.cleanupRequired || Boolean(this.store.get(this.signInJournalKey, null)) ||
      Boolean(this.store.get(this.signInAcknowledgementKey, null));
    this.handoverController = new AbortController();
    this.profile = this.cleanupRequired ? null : this.store.get(this.profileKey, null);
    if (this.profile) {
      const { scope } = this.profile;
      const owner = this.store.get("scope-owner:" + scope, null);
      if (owner && owner !== upstream.href) this.profile = null;
      else {
        this.store.set("scope-owner:" + scope, upstream.href);
        this.pruneEmptySeriesFollows(scope);
      }
    }
    this.preferences = this.store.get("download-storage", {
      limitBytes: 0,
      autoDownload: true,
      ahead: 0,
      folder: join(this.store.directory, "assets"),
    });
    this.modeKey = "offline:" + upstream.href;
    this.offline = Boolean(this.profile) && this.store.get(this.modeKey, false);
    this.quality = this.store.get("quality", "original");
    this.probeFailures = 0;
    this.connected = false;
    this.authenticated = false;
    this.authenticationChecks = 0;
    this.seriesController = new AbortController();
    this.localStreams = new Set();
    this.nextSeriesCheck = 0;
    this.nextItemStateRefresh = 0;
    this.itemStateCursor = 0;
    this.accountTransfer = new DesktopAccountTransfer(this);
  }

  updateStorage({
    limitBytes = this.preferences.limitBytes,
    autoDownload = this.preferences.autoDownload,
    ahead = this.preferences.ahead,
  }) {
    if (this.handoverPending) throw new Error("Account handover is pending.");
    if (
      !Number.isSafeInteger(limitBytes) ||
      limitBytes < 0 ||
      typeof autoDownload !== "boolean" ||
      !Number.isInteger(ahead) ||
      ahead < 0 ||
      ahead > 100
    )
      throw new Error("Invalid download preferences.");
    this.savePreferences({ limitBytes, autoDownload, ahead });
    this.nextSeriesCheck = 0;
    void this.refreshSeries();
  }

  savePreferences(change) {
    const next = { ...this.preferences, ...change };
    this.store.set("download-storage", next);
    this.preferences = next;
    this.emit();
  }

  async moveDownloads(folder) {
    if (this.handoverPending) throw new Error("Account handover is pending.");
    if (this.accountTransfer.hasStage())
      throw new Error("Downloads are staged for an account transfer.");
    if (this.moving || this.stopped || !isAbsolute(folder))
      throw Error("Cannot move downloads");
    this.moving = true;
    try {
      this.emit();
      const lists = this.listRequest;
      lists?.controller.abort();
      const jobs = [this.running, this.preparing].filter(Boolean);
      for (const job of jobs) job.controller.abort();
      await Promise.all([lists?.done, ...jobs.map((job) => job.promise)]);
      return await require("./download-folder.cjs").relocate(this, folder);
    } finally {
      this.moving = false;
      this.emit();
      this.pump();
    }
  }

  setDownloadFolder(folder) {
    if (this.handoverPending) throw new Error("Account handover is pending.");
    if (this.moving) throw Error("Moving downloads");
    if (!isAbsolute(folder) || !statSync(folder).isDirectory())
      throw new Error("Choose an existing download folder.");
    accessSync(folder, constants.W_OK);
    this.savePreferences({ folder });
  }

  usedBytes(exclude = "") {
    return this.store.db
      .prepare(
        "SELECT TOTAL(COALESCE(json_extract(data,'$.received'),0) + COALESCE(json_extract(data,'$.attachmentBytes'),0)) AS bytes FROM downloads WHERE id <> ?",
      )
      .get(exclude).bytes;
  }

  checkCapacity(entry, size, remaining, folder) {
    const limit = this.preferences.limitBytes;
    if (limit && this.usedBytes(entry.id) + size > limit)
      throw new CapacityError(
        "Download storage limit reached. Increase the limit or remove downloads, then retry.",
      );
    const free = available(folder);
    if (free !== null && free < remaining + 64 * 1024 * 1024)
      throw new CapacityError(
        "Not enough free disk space. Free up space and retry.",
      );
  }

  snapshot() {
    const profile = this.handoverPending ? null : this.profile;
    return {
      handoverPending: this.handoverPending,
      profile: profile?.username ?? null,
      accountId: profile?.accountId,
      pendingSync: profile
        ? (this.store.get("sync:" + profile.scope, null)?.pending?.length ?? 0)
        : 0,
      offline: this.offline,
      connected: this.connected,
      unavailable: this.probeFailures >= 2,
      serverAvailable: this.serverAvailable === true,
      reconnectIssue: this.reconnectIssue ?? null,
      authenticated: this.handoverPending ? false : this.authenticated,
      authenticationPending: this.handoverPending ? undefined : this.authenticationPending,
      quality: this.quality,
      storage: {
        moving: !!this.moving,
        ...this.preferences,
        usedBytes: this.usedBytes(),
        freeBytes: available(
          this.preferences.folder === join(this.store.directory, "assets")
            ? this.store.directory
            : this.preferences.folder,
        ),
      },
      followedSeries: profile
        ? this.seriesFollows(profile.scope).map(({ id, title }) => ({
            id,
            title,
          }))
        : [],
      lists: profile ? this.store.get("lists:" + profile.scope, null) : null,
      itemStates: profile ? this.store.get("item-states:" + profile.scope, {}) : {},
      entries: this.store
        .list(profile?.scope)
        .map(({ root, files, assetId, selectionId, verifiedStamp, ...entry }) => ({
          ...entry,
          bytesPerSecond:
            entry.status === "downloading" &&
            this.running?.id === entry.id &&
            performance.now() - this.running.rateAt < 5000
              ? this.running.bytesPerSecond
              : undefined,
          url: files?.media ? mediaUrl(entry.id, "media") : null,
          artwork: files?.artwork ? mediaUrl(entry.id, "artwork") : null,
          backdrop: files?.images?.backdrop
            ? mediaUrl(entry.id, "backdrop")
            : files?.artworkIsBackdrop ? mediaUrl(entry.id, "artwork") : null,
          parentArtwork: files?.images?.["parent-artwork"] ? mediaUrl(entry.id, "parent-artwork") : null,
          parentBackdrop: files?.images?.["parent-backdrop"] ? mediaUrl(entry.id, "parent-backdrop") : null,
          seasonArtwork: files?.images?.["season-artwork"] ? mediaUrl(entry.id, "season-artwork") : null,
          subtitles: (files?.media ? (files.subtitles ?? []) : []).map(
            ({ name, ...track }) => ({
              ...track,
              label: subtitleLabel(track.label, track.language),
              url: mediaUrl(entry.id, name),
            }),
          ),
        })),
    };
  }

  emit() {
    let snapshot;
    try {
      snapshot = this.snapshot();
    } catch (error) {
      this.diagnostics?.record("inventory.read-failed", { code: errorCode(error) }, { interval: 1000 });
      this.inventoryUnavailable(error, {
        preserve: !this.handoverPending && this.publishedScope !== undefined && this.profile?.scope === this.publishedScope,
      });
      return;
    }
    this.publishedScope = this.handoverPending ? null : this.profile?.scope ?? null;
    if (this.diagnostics) {
      const scope = this.profile?.scope;
      if (scope !== this.loggedScope) {
        this.loggedScope = scope;
        this.scopeTrace = scope ? randomUUID() : undefined;
        this.diagnostics.record("profile.changed", { scope: this.scopeTrace });
      }
      const count = snapshot.entries.length;
      const saved = snapshot.entries.filter(({ status }) => status === "saved").length;
      const state = snapshot.offline ? "offline"
        : !snapshot.connected ? "unavailable"
        : snapshot.authenticationPending ? "authentication-pending" : "online";
      if (state !== this.loggedConnection) {
        this.loggedConnection = state;
        this.diagnostics.record("connectivity.changed", { state, scope: this.scopeTrace });
      }
      if (count !== this.loggedCount || saved !== this.loggedSaved) {
        this.diagnostics.record("inventory.changed", {
          before: this.loggedCount ?? 0, after: count,
          savedBefore: this.loggedSaved ?? 0, savedAfter: saved, scope: this.scopeTrace,
        });
        this.loggedCount = count;
        this.loggedSaved = saved;
      } else {
        this.diagnostics.record("inventory.changed", {
          before: count, after: count, savedBefore: saved, savedAfter: saved, scope: this.scopeTrace,
        }, { verbose: true, interval: 8000 });
      }
    }
    this.changed(snapshot);
  }

  start() {
    this.timer = setInterval(() => {
      if (this.cleanupRequired || !this.offline) void this.probe();
      else if (Date.now() >= (this.nextAvailability ?? 0)) {
        this.nextAvailability = Date.now() + 60000;
        void this.checkAvailability();
      }
    }, 8000);
    this.pump();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.handoverController.abort();
    this.stopActive();
    this.stopLocalStreams();
    // A cancelled presentation repair can still have a filesystem write in
    // flight. Callers disposing the store or its files must wait for it.
    return Promise.allSettled([
      this.listRequest?.done, this.running?.promise, this.preparing?.promise,
    ]);
  }

  beginSignInHandover() {
    if (this.handoverPending || this.cleanupRequired || this.moving || this.stopped)
      throw new Error("Account handover is unavailable.");
    this.handoverPending = true;
    this.handoverController.abort();
    this.stopActive();
    this.stopLocalStreams();
    this.emit();
  }

  synchronizeSignInHandover() {
    if (!this.handoverPending || this.cleanupRequired || this.stopped)
      throw new Error("Account handover is unavailable.");
    this.profile = this.store.get(this.profileKey, null);
    this.offline = Boolean(this.profile) && this.store.get(this.modeKey, false);
    this.authenticated = false;
    this.connected = false;
    this.authenticationPending = undefined;
    this.handoverController = new AbortController();
  }

  finishSignInHandover() {
    if (!this.handoverPending || this.cleanupRequired || this.stopped)
      throw new Error("Account handover is unavailable.");
    if (this.store.get(this.signInJournalKey, null) || this.store.get(this.signInAcknowledgementKey, null))
      throw new Error("Account handover acknowledgement is pending.");
    if (JSON.stringify(this.profile) !== JSON.stringify(this.store.get(this.profileKey, null)))
      throw new Error("Account state changed during handover.");
    this.handoverPending = false;
    this.emit();
    if (!this.offline) void this.probe();
  }

  // The native coordinator supplies the approved device-local plan. The
  // server receipt confirms commitment but carries no device-local decisions.
  async recoverAccountTransfer(plan) {
    const { id, upstream, serverId, sourceAccountId, destinationAccountId,
      sourceCursor, downloads } = plan;
    if (!idPattern.test(id ?? "") || upstream !== this.upstream.href ||
        typeof serverId !== "string" || !serverId ||
        typeof sourceAccountId !== "string" || !sourceAccountId ||
        typeof destinationAccountId !== "string" || !destinationAccountId ||
        sourceAccountId === destinationAccountId || !Array.isArray(downloads) ||
        (sourceCursor !== null && (typeof sourceCursor?.deviceId !== "string" ||
          !sourceCursor.deviceId || !Number.isSafeInteger(sourceCursor.sequence) ||
          sourceCursor.sequence < 0)))
      throw new Error("Invalid account transfer plan.");

    const seen = new Set();
    const approved = downloads.map(({ itemId, sourceId, destinationId, choice }) => {
      if (typeof itemId !== "string" || !itemId || seen.has(itemId) ||
          !idPattern.test(sourceId ?? "") ||
          (destinationId === null
            ? choice !== "move"
            : !idPattern.test(destinationId ?? "") || sourceId === destinationId ||
              !["keep-source", "keep-destination"].includes(choice)))
        throw new Error("Invalid download transfer decision.");
      seen.add(itemId);
      return { itemId, sourceId, destinationId, choice };
    }).sort((a, b) => a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0);
    const cursor = sourceCursor && { deviceId: sourceCursor.deviceId, sequence: sourceCursor.sequence };
    const scopeFor = (accountId) => {
      const scoped = JSON.stringify([serverId, accountId, upstream]);
      const legacy = JSON.stringify([serverId, accountId]);
      if (this.store.get("scope-owner:" + legacy, null) !== upstream) return scoped;
      if (this.store.list(scoped).length || this.store.get("sync:" + scoped, null))
        throw new Error("Multiple local download scopes require review.");
      return legacy;
    };
    const profile = this.profile;
    const verifyDestination = () => {
      if (this.stopped || this.handoverPending || this.offline || !this.authenticated ||
          this.moving || !profile || this.profile !== profile || profile.serverId !== serverId ||
          profile.accountId !== destinationAccountId || profile.scope !== scopeFor(destinationAccountId))
        throw new Error("Sign in to the destination account on the reviewed server.");
    };
    verifyDestination();
    const signal = AbortSignal.timeout(5000);
    const capabilities = await this.json("/api/offline/capabilities", signal);
    const { user } = await this.json("/api/auth/me", signal);
    if (!capabilities.enabled || capabilities.serverInstanceId !== serverId || user?.id !== destinationAccountId)
      throw new Error("The destination account or server could not be verified.");

    const receipt = await this.json(
      "/api/account/consolidation-preparations/" + encodeURIComponent(id) + "/receipt",
      signal,
    );
    signal.throwIfAborted();
    verifyDestination();
    if (receipt?.version !== 1 || receipt.operationId !== id || receipt.serverInstanceId !== serverId ||
        receipt.destinationAccountId !== destinationAccountId || receipt.state !== "committed" ||
        typeof receipt.committedAt !== "string" || !Number.isFinite(Date.parse(receipt.committedAt)) ||
        !receipt.transferred || typeof receipt.transferred !== "object" || Array.isArray(receipt.transferred) ||
        Object.values(receipt.transferred).some((count) => !Number.isSafeInteger(count) || count < 0))
      throw new Error("The committed account transfer could not be verified.");

    const source = scopeFor(sourceAccountId);
    if ([this.running, this.preparing].some((job) => job?.scope === source || job?.scope === profile.scope))
      throw new Error("Wait for active downloads before applying the account transfer.");
    const result = this.store.applyAccountTransfer(id, source, profile.scope, cursor, approved);
    if (!result.replayed) {
      this.stopLocalStreams();
      this.listRequest?.controller.abort();
      this.emit();
    }
    return result;
  }

  async fetch(resource, options = {}) {
    if (this.handoverPending) throw new Error("Account handover is pending.");
    const handoverSignal = this.handoverController.signal;
    if (this.offline && !(options.signal === this.reconnectSignal && this.reconnectSignal &&
        ["/api/auth/me", "/api/offline/capabilities"].includes(resource) && options.method === "GET"))
      throw new Error("ZenStream is offline.");
    if (!resource.startsWith("/api/"))
      throw new Error("Invalid download address.");
    const url = new URL(this.upstream.origin);
    const relative = new URL(resource, url);
    if (
      relative.origin !== url.origin ||
      !relative.pathname.startsWith("/api/")
    )
      throw new Error("Invalid download address.");
    url.pathname =
      this.upstream.pathname.replace(/\/$/, "") + relative.pathname;
    url.search = relative.search;
    const values = await this.cookies.get({
      url: this.origin + relative.pathname,
    });
    handoverSignal.throwIfAborted();
    if (this.handoverPending) throw new Error("Account handover is pending.");
    const headers = new Headers(options.headers);
    headers.set(
      "Cookie",
      values
        .filter(({ name }) => sessionCookie.test(name) ||
          (relative.pathname === "/api/auth/me" && refreshCookie.test(name)))
        .map(({ name, value }) => name + "=" + value)
        .join("; "),
    );
    const response = await fetch(url, {
      ...options,
      headers,
      signal: options.signal ? AbortSignal.any([options.signal, handoverSignal]) : handoverSignal,
      redirect: "error",
    });
    if (!response.ok) {
      let detail;
      if (relative.pathname === "/api/auth/me" && response.status === 401) {
        detail = (await response.json().catch(() => null))?.detail;
      } else {
        await response.body?.cancel();
      }
      throw new HttpError(response.status, detail);
    }
    return response;
  }

  async json(resource, signal, payload, method) {
    const response = await this.fetch(resource, {
      signal,
      method: method || (payload ? "POST" : "GET"),
      headers: {
        Accept: "application/json",
        ...(payload ? { "Content-Type": "application/json" } : {}),
      },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    return response.json();
  }

  async presentationBundle(entry, signal) {
    const get = (id) => this.json("/api/catalog/items/" + encodeURIComponent(id), signal);
    const item = await get(entry.itemId);
    const type = { Movie: "movie", Episode: "episode", Audio: "track" }[entry.type];
    if (!type || item?.id !== entry.itemId || item.type !== type)
      throw new Error("The saved title could not be verified.");
    const items = [item];
    const related = entry.type === "Episode"
      ? [[item.seriesId || entry.parentId, "series"], [item.seasonId || entry.seasonId, "season"]]
      : entry.type === "Audio"
        ? [[item.albumId || entry.parentId, "release"]]
        : [];
    for (const [id, expectedType] of related) {
      if (!id || id === item.id || items.some((value) => value.id === id)) continue;
      try {
        const value = await get(id);
        if (value?.id === id && value.type === expectedType) items.push(value);
      } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 404) throw error;
      }
    }
    return { items, artwork: catalogueArtwork(items) };
  }

  // Scope the projection to the server, origin and user. Never store share tokens.
  async refreshLists(force = false) {
    const scope = this.profile?.scope;
    if (!scope || !this.authenticated || this.offline || this.stopped || this.moving) return;
    const key = "lists:" + scope;
    const old = this.store.get(key, null);
    if (!force && Date.now() - old?.updated < 120000) return;
    if (this.listRequest) {
      if (force || this.listRequest.scope !== scope) this.refreshAgain = true;
      return;
    }
    const entries = this.store.list(scope).filter(e => e.status === "saved");
    if (!entries.length) return;
    const controller = new AbortController();
    let complete;
    const done = new Promise((resolve) => { complete = resolve; });
    this.listRequest = { controller, scope, done };
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]);
    const allowed = new Set(entries.flatMap(e => [e.itemId, e.parentId, e.artistId]).filter(Boolean));
    const valid = () => !signal.aborted && !this.stopped && this.authenticated &&
      !this.offline && this.profile?.scope === scope;
    try {
      const next = { ...old, updated: Date.now() };
      const libraryIds = new Set(entries.map(e => e.libraryId).filter(Boolean));
      if (libraryIds.size) {
        try {
          const { libraries } = await this.json("/api/catalog/libraries", signal);
          if (!valid()) return;
          if (Array.isArray(libraries)) next.libraries = libraries
            .filter(l => libraryIds.has(l.id))
            .map(l => ({ id: l.id, name: text(l.name), type: text(l.type) }));
        } catch { /* Retain the last verified library order on older servers. */ }
      }
      if (entries.some(e => e.type === "Episode")) {
        try {
          const { nextUp } = await this.json("/api/catalog/home?section=nextUp&view=card&limit=18", signal);
          if (!valid()) return;
          if (Array.isArray(nextUp)) next.nextUp = nextUp.map(i => i.id).filter(id => allowed.has(id));
        } catch { /* Never substitute arbitrary downloaded episodes. */ }
      }
      if (!valid()) return;
      try {
        const { items } = await this.json("/api/catalog/following", signal);
        next.watchlist = items.map(i => i.id).filter(id => allowed.has(id));
      } catch {
        // Older servers may lack this endpoint. Keep their last successful snapshot.
      }
      if (!valid()) return;
      this.store.set(key, next);
      // Repair incomplete presentation data from the authenticated catalog. A
      // prepared asset can expire after the download, so it cannot be the
      // only way to recover artwork for an existing local file.
      const due = entries
        .filter((item) => needsPresentationRepair(item) && !(item.presentationRetryAt > Date.now()))
        .sort((a, b) => (a.presentationCheckedAt ?? 0) - (b.presentationCheckedAt ?? 0))
        .slice(0, 3);
      for (const entry of due) {
        if (!valid() || this.moving) break;
        try {
          const bundle = await this.presentationBundle(entry, signal);
          if (!bundle || !valid() || this.moving) continue;
          const context = catalogueContext(entry, bundle);
          context.libraryName = next.libraries?.find((library) => library.id === context.libraryId)?.name
            || context.libraryName;
          // Use a copy so checkpoints written during artwork requests are retained.
          const repair = { ...entry, ...context };
          const folder = this.store.folder(entry.id, entry.root);
          if (entry.presentationMissing?.length) {
            // Missing files were included in the old byte count.
            repair.attachmentBytes = await savedAttachmentBytes(folder, entry.files ?? {});
          }
          const files = await this.attachments(
            folder, repair, bundle, signal,
            entry.total, entry.total, true,
          );
          const current = this.store.find(scope, entry.id);
          if (valid() && !this.moving && current?.status === "saved" &&
              current.root === entry.root && current.assetId === entry.assetId) {
            const newlyMissing = (current.presentationMissing ?? [])
              .filter((name) => !(entry.presentationMissing ?? []).includes(name));
            for (const name of newlyMissing) forgetPresentationFile(files, name);
            const missingFiles = (current.presentationMissing ?? [])
              .filter((name) => name === "artwork" ? !files.artwork : !files.images?.[name]);
            const missing = missingFiles.length || bundle.artwork.some(({ itemId, type }) => {
              if (itemId === repair.itemId)
                return type === "Primary" ? !files.artwork : !(files.images?.backdrop || files.artworkIsBackdrop);
              if (itemId === repair.parentId)
                return type === "Primary" ? !files.images?.["parent-artwork"] : !files.images?.["parent-backdrop"];
              return itemId === repair.seasonId && type === "Primary" && !files.images?.["season-artwork"];
            });
            const now = Date.now();
            this.store.write(scope, { ...current, ...context, files, attachmentBytes: repair.attachmentBytes,
              following: current.following, favorite: current.favorite,
              presentationMissing: missingFiles,
              presentationCheckedAt: now,
              presentationRetryAt: newlyMissing.length ? 0 : now + (missing ? 300_000 : 86_400_000) });
            if (newlyMissing.length) this.refreshAgain = true;
          }
        } catch {
          const current = this.store.find(scope, entry.id);
          if (valid() && !this.moving && current?.status === "saved" &&
              current.root === entry.root && current.assetId === entry.assetId) {
            const now = Date.now();
            this.store.write(scope, { ...current, presentationCheckedAt: now, presentationRetryAt: now + 300_000 });
          }
        }
      }
      if (entries.some(e => e.type === "Audio")) {
        const { items } = await this.json("/api/account/playlists", signal);
        const playlists = [];
        for (const list of items) {
          if (!valid()) return;
          const cached = old?.playlists?.find(p => p.id === list.id);
          const data = !force && list.updatedAt && cached?.revision === list.updatedAt
            ? cached.ids
            : (await this.json("/api/account/playlists/" + encodeURIComponent(list.id), signal))
                .items.map(row => row.item.id);
          const ids = data.filter(id => allowed.has(id));
          if (ids.length) playlists.push({ id: text(list.id), name: text(list.name),
            revision: list.updatedAt, ids });
        }
        if (!valid()) return;
        this.store.set(key, { ...next, playlists });
      }
    } catch {
      // Preserve the previous complete playlist set on partial reads.
    } finally {
      this.listRequest = null;
      complete();
      if (valid()) this.emit();
      if (this.refreshAgain) {
        this.refreshAgain = false;
        void this.refreshLists(true);
      }
    }
  }

  async checkAvailability() {
    // No cookies, redirects or account data during deliberate offline use.
    const profile = this.profile;
    if (!profile || !this.offline || this.stopped || this.handoverPending) return;
    const url = new URL(this.upstream.origin);
    url.pathname = this.upstream.pathname.replace(/\/$/, "") + "/api/auth/me";
    let available = false;
    try {
      const result = await fetch(url, { redirect: "error", credentials: "omit", signal: AbortSignal.timeout(3500) });
      available = result.ok || result.status === 401 || result.status === 403;
      await result.body?.cancel();
    } catch {}
    if (!this.stopped && this.offline && this.profile === profile && this.serverAvailable !== available) {
      this.serverAvailable = available;
      this.emit();
    }
  }

  async probe(reconnect = false) {
    if (this.stopped) return;
    if (this.cleanupRequired) {
      try { await this.lock(); } catch { /* Keep the account locked and retry later. */ }
      return;
    }
    if (this.handoverPending || (this.offline && !reconnect) || this.probeController) return;
    const controller = new AbortController();
    this.probeController = controller;
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(3500),
    ]);
    if (reconnect) this.reconnectSignal = signal;
    try {
      const { user } = await this.json("/api/auth/me", signal);
      signal.throwIfAborted();
      if (reconnect && (!user?.id || user.id !== JSON.parse(this.profile.scope)[1])) {
        this.reconnectIssue = "authentication";
        if (user?.id) this.invalidateReconnect();
        return;
      }
      const reconnecting = !this.connected || !this.authenticated;
      if (!user?.id) {
        this.connected = true;
        this.clearProfile();
        return;
      }
      // Identity changes take effect even if capability discovery fails.
      const previous = this.profile && JSON.parse(this.profile.scope);
      if (previous && previous[1] !== user.id) {
        this.clearProfile(false);
        this.emit();
      }
      const info = await this.json("/api/offline/capabilities", signal);
      signal.throwIfAborted();
      if (reconnect) {
        if (!info.enabled || !info.serverInstanceId || info.serverInstanceId !== this.profile?.serverId) {
          this.reconnectIssue = "identity";
          if (info.serverInstanceId && info.serverInstanceId !== this.profile?.serverId)
            this.invalidateReconnect();
          return;
        }
        this.store.set(this.modeKey, false);
        this.offline = false;
        this.reconnectIssue = null;
        this.serverAvailable = false;
      }
      this.connected = true;
      this.probeFailures = 0;
      if (this.profile && info.serverInstanceId && info.serverInstanceId !== this.profile.serverId) {
        this.clearProfile(false);
      }
      if (!info.enabled || !info.serverInstanceId) {
        this.authenticated = false;
        this.resetSeriesChecks();
        return;
      }
      const legacy = JSON.stringify([info.serverInstanceId, user.id]);
      const scope =
        this.store.get("scope-owner:" + legacy, null) === this.upstream.href
          ? legacy
          : JSON.stringify([
              info.serverInstanceId,
              user.id,
              this.upstream.href,
            ]);
      if (this.profile?.scope !== scope) {
        this.running?.controller.abort();
        this.preparing?.controller.abort();
        this.stopLocalStreams();
        this.resetSeriesChecks();
        this.pruneEmptySeriesFollows(scope);
      } else if (reconnecting) {
        this.nextSeriesCheck = 0;
      }
      this.profile = {
        scope,
        accountId: user.id,
        username: user.username || "ZenStream",
        serverId: info.serverInstanceId,
      };
      this.supported = info.profiles ?? [];
      this.desktopSyncContinuity = info.desktopSyncContinuity === true;
      this.clockOffset = Number.isFinite(Date.parse(info.serverTime))
        ? Date.parse(info.serverTime) - Date.now()
        : null;
      this.authenticated = true;
      this.authenticationPending = undefined;
      this.store.set(this.profileKey, this.profile);
      void this.accountTransfer.recover().catch(() => {});
      void this.refreshLists(reconnecting);
      void this.sync();
      void this.refreshItemStates();
      void this.refreshSeries();
    } catch (error) {
      if (controller.signal.aborted) return;
      this.diagnostics?.record("inventory.probe-failed", {
        status: error instanceof HttpError ? error.status : undefined,
        code: errorCode(error),
        scope: this.scopeTrace,
      }, { interval: 4000 });
      const authRejected = error instanceof HttpError && [401, 403].includes(error.status);
      const detail = authRejected ? error.detail : undefined;
      if (this.profile && detail?.code === "SESSION_REVOKED" &&
          detail.accountId === this.profile.accountId &&
          detail.serverInstanceId === this.profile.serverId) {
        this.invalidateReconnect();
        this.connected = true;
        return;
      }
      if (reconnect && this.offline) {
        this.reconnectIssue = authRejected ? "authentication" : "unavailable";
        return;
      }
      if (authRejected) {
        this.stopActive();
        if (this.profile && error.status === 401)
          this.authenticationPending ??= ++this.authenticationChecks;
        this.connected = true;
      } else if (!this.profile) {
        this.connected = error instanceof HttpError;
      } else if (++this.probeFailures < 2) {
        return;
      } else {
        this.connected = false;
      }
      this.authenticated = false;
      this.resetSeriesChecks();
    } finally {
      this.reconnectSignal = null;
      this.probeController = null;
      this.emit();
      this.pump();
    }
  }

  async enqueue(selection) {
    if (this.deletingAll) throw new Error("Downloads are being removed.");
    if (this.handoverPending) throw new Error("Account handover is pending.");
    const items = Array.isArray(selection) ? selection : [selection];
    if (!this.authenticated) await this.probe();
    if (this.stopped || this.handoverPending || !this.profile || !this.authenticated || this.offline)
      throw new Error("Connect and sign in to start a download.");

    const scope = this.profile.scope;
    const entries = this.queueEntries(scope, items);
    if (!entries.length) return;
    this.store.writeMany(scope, entries);
    this.emit();
    this.pump();
  }

  queueEntries(scope, items) {
    if (this.accountTransfer.stagedScope(scope))
      throw new Error("Downloads are staged for an account transfer.");
    const known = new Set(this.store.list(scope).map((entry) => entry.itemId));
    const entries = [];
    for (const item of items) {
      const metadata = itemSnapshot(item);
      if (known.has(metadata.itemId)) continue;
      const quality =
        metadata.type === "Audio" || metadata.type === "MusicAlbum"
          ? "original"
          : this.quality;
      if (!this.supported.includes(quality))
        throw new Error(
          "Orchestrator cannot prepare the selected offline format.",
        );
      known.add(metadata.itemId);
      entries.push({
        ...metadata,
        root: this.preferences.folder,
        id: randomUUID(),
        quality,
        status: "queued",
        received: 0,
        total: 0,
        pending: [],
      });
    }
    return entries;
  }

  seriesFollows(scope) {
    return this.store.get("series-follows:" + scope, []);
  }

  pruneEmptySeriesFollows(scope) {
    const follows = this.seriesFollows(scope);
    if (!follows.some((follow) => follow.seen?.length)) return;
    const entries = this.store.list(scope);
    const remaining = follows.filter(
      (follow) =>
        !follow.seen?.length ||
        entries.some((item) => belongsToSeries(item, follow)),
    );
    if (remaining.length !== follows.length)
      this.store.set("series-follows:" + scope, remaining);
  }

  resetSeriesChecks() {
    this.seriesController.abort();
    this.seriesController = new AbortController();
    this.nextSeriesCheck = 0;
  }

  async catalogChildren(libraryId, parentId, signal) {
    const pageSize = 100;
    const children = [];
    for (let page = 1; ; page += 1) {
      const params = new URLSearchParams({
        libraryId,
        parentId,
        page: String(page),
        pageSize: String(pageSize),
        view: "card",
      });
      const result = await this.json(
        "/api/catalog/items?" + params,
        AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      );
      if (!Array.isArray(result.items))
        throw new Error("Invalid catalog page.");
      children.push(...result.items);
      if (
        !result.items.length ||
        (result.total == null
          ? result.items.length < pageSize
          : children.length >= result.total)
      ) {
        return children;
      }
    }
  }

  async seriesEpisodes(follow, signal) {
    const children = await this.catalogChildren(
      follow.libraryId,
      follow.id,
      signal,
    );
    const episodes = children.filter((child) => child.type === "episode");
    for (const season of children.filter((child) => child.type === "season")) {
      const items = await this.catalogChildren(
        follow.libraryId,
        season.id,
        signal,
      );
      episodes.push(...items.filter((item) => item.type === "episode"));
    }
    return episodes.map((episode) => ({
      Id: episode.id,
      Type: "Episode",
      Name: episode.metadata?.title ?? episode.name,
      LibraryId: episode.libraryId || follow.libraryId,
      SeriesId: follow.id,
      SeriesName: follow.title,
      ParentIndexNumber: episode.seasonNumber,
      IndexNumber: episode.episodeNumber,
      Overview: episode.metadata?.overview ?? episode.metadata?.description,
      ProductionYear: Number(episode.metadata?.year) || null,
      UserData: {
        IsFavorite: episode.userState?.favorite,
        IsFollowing: episode.userState?.following,
        Played: episode.userState?.played,
        PlaybackPositionTicks:
          Number(episode.userState?.positionSeconds) * 10_000_000,
      },
    }));
  }

  saveSeriesEpisodes(scope, follow, episodes, isNew, signal) {
    if (this.deletingAll) return;
    signal.throwIfAborted();
    if (this.accountTransfer.stagedScope(scope)) return;
    if (
      this.stopped ||
      this.offline ||
      !this.authenticated ||
      this.profile?.scope !== scope
    )
      throw new Error("Connect and sign in to start a download.");
    const follows = this.seriesFollows(scope);
    const current = follows.find(({ id }) => id === follow.id);
    if (isNew ? Boolean(current) : current?.generation !== follow.generation)
      return;

    const seen = new Set(current?.seen);
    if (!isNew && !this.preferences.autoDownload) return;
    let newEpisodes = episodes.filter(({ Id }) => !seen.has(Id));
    if (this.preferences.ahead) {
      const watched = new Set(
        episodes.filter((e) => e.UserData?.Played).map((e) => e.Id),
      );
      const pending = this.store
        .list(scope)
        .filter(
          (e) =>
            belongsToSeries(e, follow) &&
            !e.completed &&
            !watched.has(e.itemId),
        );
      const known = new Set(pending.map((e) => e.itemId));
      newEpisodes = newEpisodes
        .filter((e) => !watched.has(e.Id) && !known.has(e.Id))
        .sort(
          (a, b) =>
            (a.ParentIndexNumber ?? 0) - (b.ParentIndexNumber ?? 0) ||
            (a.IndexNumber ?? 0) - (b.IndexNumber ?? 0),
        )
        .slice(0, Math.max(0, this.preferences.ahead - pending.length));
    }
    if (!isNew && !newEpisodes.length) return;
    const entries = this.queueEntries(scope, newEpisodes);
    for (const { Id } of newEpisodes) seen.add(Id);
    const next = { ...follow, seen: [...seen] };
    this.store.writeMany(scope, entries, {
      key: "series-follows:" + scope,
      value: isNew
        ? [...follows, next]
        : follows.map((entry) => (entry.id === follow.id ? next : entry)),
    });
    this.emit();
    this.pump();
  }

  async followSeries(id, enabled) {
    if (this.deletingAll) throw new Error("Downloads are being removed.");
    if (this.handoverPending) throw new Error("Account handover is pending.");
    if (
      typeof id !== "string" ||
      !id ||
      id.length > 200 ||
      typeof enabled !== "boolean"
    )
      throw new Error("Invalid series.");
    if (enabled && !this.authenticated) await this.probe();
    const scope = this.profile?.scope;
    if (this.stopped || this.handoverPending || !scope)
      throw new Error("Sign in to manage series downloads.");
    if (this.accountTransfer.stagedScope(scope))
      throw new Error("Downloads are staged for an account transfer.");

    const follows = this.seriesFollows(scope);
    if (!enabled) {
      this.store.set(
        "series-follows:" + scope,
        follows.filter((entry) => entry.id !== id),
      );
      this.emit();
      return;
    }

    if (!this.authenticated || this.offline)
      throw new Error("Connect and sign in to start a download.");
    if (follows.some((entry) => entry.id === id)) return;

    const signal = AbortSignal.any([
      this.seriesController.signal,
      AbortSignal.timeout(120_000),
    ]);
    const item = await this.json(
      "/api/catalog/items/" + encodeURIComponent(id),
      signal,
    );
    if (item.id !== id || item.type !== "series" || !item.libraryId)
      throw new Error("This title is not a series.");
    const follow = {
      id,
      title: text(item.metadata?.title ?? item.name) || "Untitled",
      libraryId: item.libraryId,
      generation: randomUUID(),
    };
    const episodes = await this.seriesEpisodes(follow, signal);
    this.saveSeriesEpisodes(scope, follow, episodes, true, signal);
  }

  async refreshSeries() {
    if (
      !this.preferences.autoDownload ||
      this.refreshingSeries ||
      this.stopped ||
      this.handoverPending ||
      this.offline ||
      !this.authenticated ||
      !this.profile ||
      this.nextSeriesCheck > Date.now()
    )
      return;
    const scope = this.profile.scope;
    if (this.accountTransfer.stagedScope(scope)) return;
    const follows = this.seriesFollows(scope);
    if (!follows.length) return;

    this.nextSeriesCheck = Date.now() + seriesCheckInterval;
    this.refreshingSeries = true;
    const signal = this.seriesController.signal;
    try {
      for (const follow of follows) {
        if (signal.aborted) break;
        try {
          const episodes = await this.seriesEpisodes(follow, signal);
          this.saveSeriesEpisodes(scope, follow, episodes, false, signal);
        } catch {
          // Retry on the next check without losing the series or queueing partial results.
        }
      }
    } finally {
      this.refreshingSeries = false;
    }
  }

  async removeAll(accountId) {
    const scope = this.profile?.scope;
    if (!scope || this.profile.accountId !== accountId || this.handoverPending ||
        this.moving || this.deletingAll || this.accountTransfer.stagedScope(scope))
      throw new Error("Downloads are unavailable for removal.");
    this.deletingAll = true;
    this.stopLocalStreams();
    try {
      for (const entry of this.store.list(scope)) {
        if (this.profile?.scope !== scope || this.handoverPending)
          throw new Error("The active account changed.");
        await this.action(entry.id, "remove");
      }
      if (this.profile?.scope !== scope || this.handoverPending)
        throw new Error("The active account changed.");
      this.store.set("series-follows:" + scope, []);
    } finally {
      this.deletingAll = false;
      this.emit();
      this.pump();
    }
  }

  async action(id, action) {
    if (this.handoverPending) throw new Error("Account handover is pending.");
    if (this.moving && action === "remove") throw Error("Moving downloads");
    const scope = this.profile?.scope;
    if (this.accountTransfer.stagedScope(scope))
      throw new Error("Downloads are staged for an account transfer.");
    const entry = scope && this.store.find(scope, id);
    if (!entry) return;
    if (action === "pause" && active.includes(entry.status)) {
      this.store.write(scope, { ...entry, status: "paused" });
      const job = [this.running, this.preparing].find((job) => job?.id === id);
      job?.controller.abort();
    } else if (
      action === "retry" &&
      ["paused", "failed"].includes(entry.status)
    ) {
      this.store.write(scope, {
        ...entry,
        status: "queued",
        error: null,
        assetId: entry.status === "paused" ? entry.assetId : null,
        preparationStage: null,
        selectionId: entry.status === "paused" ? entry.selectionId : null,
        attempts: 0,
        retry: entry.status === "failed",
      });
    } else if (action === "remove") {
      const follows = entry.type === "Episode" ? this.seriesFollows(scope) : [];
      let setting;
      if (follows.some((follow) => belongsToSeries(entry, follow))) {
        const remaining = this.store
          .list(scope)
          .filter((item) => item.id !== id);
        const value = follows.filter(
          (follow) =>
            !belongsToSeries(entry, follow) ||
            remaining.some((item) => belongsToSeries(item, follow)),
        );
        if (value.length !== follows.length)
          setting = { key: "series-follows:" + scope, value };
      }
      this.store.delete(scope, id, setting);
      const job = [this.running, this.preparing].find((job) => job?.id === id);
      // Repairs use the same folder as the saved media. Cancel and drain the
      // list refresh before removing it, including any in-flight image writes.
      const lists = entry.status === "saved" ? this.listRequest : null;
      lists?.controller.abort();
      job?.controller.abort();
      await Promise.all([job?.promise, lists?.done]);
      await rm(this.store.folder(id, entry.root), {
        recursive: true,
        force: true,
      });
      if (!this.offline && entry.selectionId) {
        void this.fetch(
          "/api/offline/selections/" + encodeURIComponent(entry.selectionId),
          {
            method: "DELETE",
            signal: AbortSignal.timeout(5000),
          },
        )
          .then((response) => response.body?.cancel())
          .catch(() => {});
      }
    }
    this.emit();
    this.pump();
  }

  updateQuality(quality) {
    if (this.handoverPending) throw new Error("Account handover is pending.");
    if (!qualities.includes(quality)) return;
    this.quality = quality;
    this.store.set("quality", quality);
    this.emit();
  }

  async setOffline(enabled) {
    if (enabled !== true) return this.probe(this.offline);
    if (this.handoverPending) throw new Error("Account handover is pending.");
    if (!this.profile || this.offline) return;
    this.offline = true;
    this.authenticationPending = undefined;
    this.authenticated = false;
    this.connected = false;
    this.serverAvailable = false;
    this.reconnectIssue = null;
    this.store.set(this.modeKey, true);
    this.onOffline();
    const lists = this.listRequest;
    this.stopActive();
    await lists?.done;
    this.emit();
  }

  invalidateReconnect() {
    this.clearProfile(false);
    this.offline = false;
    this.store.set(this.modeKey, false);
  }

  clearProfile(abortProbe = true, persist = true) {
    this.stopActive(abortProbe);
    this.stopLocalStreams();
    this.profile = null;
    this.authenticationPending = undefined;
    this.authenticated = false;
    if (persist) {
      try {
        this.store.set(this.profileKey, null);
      } catch (error) {
        // Lock this process immediately. A separate cleanup marker preserves
        // the lock across restart when the profile write alone has failed.
        this.cleanupRequired = true;
        this.handoverPending = true;
        try { this.store.set(this.cleanupKey, true); } catch { /* Storage may be entirely unavailable. */ }
        this.inventoryUnavailable(error, { preserve: false });
        throw error;
      }
    }
  }

  expireAuthentication(accountId) {
    if (!this.authenticationPending || this.profile?.accountId !== accountId)
      return;
    // Renderer refresh failure requires sign-in. Only a fresh server identity
    // probe can confirm revocation of the scoped offline authorization.
    void this.probe();
  }

  prepareLogout() {
    if (this.store.get(this.signInJournalKey, null) || this.store.get(this.signInAcknowledgementKey, null))
      throw new Error("Account handover must be recovered before logout.");
    this.handoverPending = true;
    try {
      // Commit before ending the active scope: a rejected explicit handover
      // leaves the existing account and local playback available.
      this.store.transaction(() => {
        this.store.set(this.profileKey, null);
        this.store.set(this.cleanupKey, true);
      });
    } catch (error) {
      this.handoverPending = this.cleanupRequired === true;
      throw error;
    }
    this.handoverController.abort();
    this.clearProfile(true, false);
    this.emit();
  }

  async lock() {
    if (this.lockInFlight) return this.lockInFlight;
    const operation = this.finishLock();
    this.lockInFlight = operation;
    try {
      return await operation;
    } finally {
      if (this.lockInFlight === operation) this.lockInFlight = undefined;
    }
  }

  async finishLock() {
    this.prepareLogout();
    // Until every cookie and persisted mode is cleared, never probe or restore
    // the old account. Periodic probes retry cleanup rather than authenticate.
    this.cleanupRequired = true;
    const all = await this.cookies.get({ url: this.origin + "/" });
    const refresh = await this.cookies.get({
      url: this.origin + "/api/auth/refresh",
    });
    for (const cookie of [...all, ...refresh]) {
      if (
        sessionCookie.test(cookie.name) ||
        refreshCookie.test(cookie.name) ||
        ["userId", "username", "token"].includes(cookie.name)
      ) {
        if (typeof this.cookies.remove !== "function")
          throw new Error("Authentication cookies could not be cleared.");
        await this.cookies.remove(
          this.origin + (cookie.path || "/"),
          cookie.name,
        );
      }
    }
    const remaining = [
      ...await this.cookies.get({ url: this.origin + "/" }),
      ...await this.cookies.get({ url: this.origin + "/api/auth/refresh" }),
    ];
    if (remaining.some(({ name }) => sessionCookie.test(name) || refreshCookie.test(name) || ["userId", "username", "token"].includes(name)))
      throw new Error("Authentication cookies could not be cleared.");
    if (typeof this.cookies.flushStore !== "function")
      throw new Error("Authentication cookie storage cannot be flushed.");
    await this.cookies.flushStore();
    this.offline = false;
    this.store.set(this.modeKey, false);
    this.store.set(this.cleanupKey, false);
    this.cleanupRequired = false;
    this.handoverController = new AbortController();
    this.handoverPending = false;
    this.emit();
  }

  stopActive(abortProbe = true) {
    this.listRequest?.controller.abort();
    if (this.itemStateRefresh) {
      this.itemStateRefresh.abort();
      this.nextItemStateRefresh = 0;
    }
    this.running?.controller.abort();
    this.preparing?.controller.abort();
    if (abortProbe) this.probeController?.abort();
    this.syncController?.abort();
    this.resetSeriesChecks();
  }

  stopLocalStreams() {
    for (const stream of this.localStreams) stream.destroy();
    this.localStreams.clear();
  }

  pump() {
    if (this.moving || this.handoverPending || this.deletingAll) return;
    if (this.stopped || this.offline || !this.authenticated || !this.profile)
      return;

    const scope = this.profile.scope;
    if (this.accountTransfer.stagedScope(scope)) return;
    const entry = this.store
      .list(scope)
      .reverse()
      .find(
        (row) => row.id !== this.running?.id && active.includes(row.status),
      );
    if (!entry || this.preparing) return;

    // Keep one transfer and at most one additional server preparation in progress.
    const prepareOnly = Boolean(this.running);
    if (
      prepareOnly &&
      (!this.running.ready ||
        this.running.scope !== scope ||
        entry.type === "MusicAlbum" ||
        entry.preparationStage === "ready")
    )
      return;

    const slot = prepareOnly ? "preparing" : "running";
    const controller = new AbortController();
    const promise = this.download(
      scope,
      entry,
      controller.signal,
      prepareOnly,
    ).finally(() => {
      this[slot] = null;
      this.emit();
      this.pump();
    });
    this[slot] = { id: entry.id, scope, controller, promise, ready: false };
  }

  async download(scope, entry, signal, prepareOnly = false) {
    const folder = this.store.folder(entry.id, entry.root);
    const write = (values) => {
      signal.throwIfAborted();
      Object.assign(entry, values);
      this.store.write(scope, entry);
      this.emit();
    };
    try {
      write({
        status: "preparing",
        preparationStage: entry.assetId
          ? (entry.preparationStage ?? "server")
          : "request",
        error: null,
        errorCode: null,
      });
      const request = (resource, payload) =>
        this.json(
          resource,
          AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
          payload,
        );
      let asset =
        entry.assetId && !entry.retry
          ? await request(
              "/api/offline/assets/" + encodeURIComponent(entry.assetId),
            ).catch((error) => {
              if (error.status !== 404) throw error;
            })
          : null;
      if (!asset) {
        let selection;
        if (entry.selectionId) {
          selection = await request(
            "/api/offline/selections/" + encodeURIComponent(entry.selectionId),
          ).catch((error) => {
            if (error.status !== 404) throw error;
          });
        }
        if (!selection) {
          selection = await request("/api/offline/selections", {
            itemId: entry.itemId,
          });
          write({ selectionId: selection.id });
        }
        const selectionPath =
          "/api/offline/selections/" + encodeURIComponent(selection.id);
        const selectionDeadline = Date.now() + 10 * 60_000;
        while (
          selection.state === "enumerating" &&
          Date.now() < selectionDeadline
        ) {
          await delay(1200, undefined, { signal });
          selection = await request(selectionPath);
        }
        if (selection.state !== "ready")
          throw new Error("Orchestrator could not prepare this title.");
        if (entry.type === "MusicAlbum") {
          let page = selection;
          while (page) {
            for (const track of page.items ?? []) {
              signal.throwIfAborted();
              if (
                !track?.id ||
                this.store
                  .list(scope)
                  .some((candidate) => candidate.itemId === track.id)
              )
                continue;
              this.store.write(scope, {
                ...entry,
                id: randomUUID(),
                itemId: track.id,
                libraryId: text(track.libraryId) || entry.libraryId,
                originalTitle: text(track.metadata?.originalTitle),
                artist: text(track.metadata?.albumArtist) || entry.artist,
                completed: track.userState?.played === true,
                favorite: track.userState?.favorite === true,
                title:
                  text(track.name) || text(track.metadata?.title) || "Track",
                parentId: entry.itemId,
                parentTitle: entry.title,
                type: "Audio",
                status: "queued",
                index: track.trackNumber ?? null,
                selectionId: null,
                pending: [],
                resumeAt: 0,
                received: 0,
                total: 0,
              });
            }
            page =
              page.nextOffset == null
                ? null
                : await request(selectionPath + "?offset=" + page.nextOffset);
          }
          this.store.delete(scope, entry.id);
          await rm(folder, { recursive: true, force: true });
          return;
        }
        asset = await request("/api/offline/assets", {
          selectionId: selection.id,
          itemId: entry.itemId,
          profile: entry.quality,
          includeAllTracks: entry.type !== "Audio",
          retry: entry.retry === true,
        });
        write({ assetId: asset.id, retry: false });
      }
      const assetPath = "/api/offline/assets/" + encodeURIComponent(asset.id);
      const assetDeadline = Date.now() + 3 * 60 * 60_000;
      while (assetPending.includes(asset.state)) {
        const stage = asset.state === "queued" ? "server-queue" : "server";
        if (entry.preparationStage !== stage)
          write({ preparationStage: stage });
        if (Date.now() >= assetDeadline)
          throw new Error(
            "Server preparation timed out. Try this download again.",
          );
        await delay(1750, undefined, { signal });
        asset = await request(assetPath);
      }
      if (
        asset.state !== "ready" ||
        !Number.isSafeInteger(asset.sizeBytes) ||
        asset.sizeBytes <= 0 ||
        !/^[0-9a-f]{64}$/i.test(asset.sha256) ||
        !asset.contentUrl
      ) {
        throw new Error("Orchestrator could not prepare a playable file.");
      }
      if (entry.preparationStage !== "ready")
        write({ preparationStage: "ready" });
      if (prepareOnly) return;

      this.running.ready = true;
      this.pump();
      if (entry.root && entry.root !== join(this.store.directory, "assets"))
        await stat(entry.root);
      await mkdir(folder, { recursive: true });
      const partial = join(folder, "partial");
      const existing = await stat(partial).catch(() => null);
      const marker = this.store.find(scope, entry.id)?.partialHash;
      let offset =
        marker === asset.sha256 && existing?.size <= asset.sizeBytes
          ? existing.size
          : 0;
      if (!offset) await rm(partial, { force: true });
      this.checkCapacity(
        entry,
        asset.sizeBytes,
        asset.sizeBytes - offset,
        folder,
      );
      const bundle = asset.bundleUrl ? await request(asset.bundleUrl) : {};
      const catalogue = catalogueContext(entry, bundle);
      if (catalogue.libraryId && !catalogue.libraryName) {
        const cached = this.store.get("lists:" + scope, null)?.libraries;
        const names = cached?.some((library) => library.id === catalogue.libraryId)
          ? cached
          : await request("/api/catalog/libraries").then(({ libraries }) => libraries).catch(() => []);
        const library = Array.isArray(names) && names.find((item) => item.id === catalogue.libraryId);
        if (library) catalogue.libraryName = text(library.name);
      }
      // Replacing a partial also replaces its optional bundle files.
      for (const name of [
        "artwork",
        ...Object.keys(entry.files?.images ?? {}),
        ...(entry.files?.subtitles ?? []).map((t) => t.name),
      ]) {
        await rm(join(folder, name), { force: true });
      }
      const files = await this.attachments(
        folder,
        Object.assign(entry, catalogue),
        bundle,
        signal,
        asset.sizeBytes,
        offset,
      );
      write({
        partialHash: asset.sha256,
        status: "downloading",
        preparationStage: null,
        received: offset,
        total: asset.sizeBytes,
        files: { ...files, media: false },
      });
      if (offset < asset.sizeBytes) {
        const timeout = new AbortController();
        const transfer = AbortSignal.any([signal, timeout.signal]);
        const watchdog = setTimeout(
          () => timeout.abort(new Error("Transfer timed out.")),
          45000,
        );
        try {
          const response = await this.fetch(asset.contentUrl, {
            signal: transfer,
            headers: offset
              ? {
                  Range: "bytes=" + offset + "-",
                  "If-Range": '"' + asset.sha256 + '"',
                }
              : {},
          });
          if (
            response.status === 206 &&
            !response.headers
              .get("content-range")
              ?.startsWith("bytes " + offset + "-")
          ) {
            await response.body?.cancel();
            throw new Error("Orchestrator returned the wrong range.");
          }
          if (response.status === 200) offset = 0;
          else if (response.status !== 206)
            throw new Error(
              "Orchestrator returned an unexpected content response.",
            );
          let received = offset;
          let lastUpdate = 0;
          let rateAt = performance.now();
          let rateBytes = received;
          const job = this.running;
          const counter = new Transform({
            transform: (chunk, _encoding, callback) => {
              watchdog.refresh();
              received += chunk.length;
              if (received > asset.sizeBytes) {
                callback(new Error("The download exceeded its expected size."));
                return;
              }
              const now = performance.now();
              if (job && now - rateAt >= 1000) {
                job.bytesPerSecond = Math.round((received - rateBytes) * 1000 / (now - rateAt));
                job.rateAt = now;
                rateAt = now;
                rateBytes = received;
              }
              if (!signal.aborted && now - lastUpdate > 300) {
                lastUpdate = now;
                write({ received });
              }
              callback(null, chunk);
            },
          });
          await pipeline(
            Readable.fromWeb(response.body),
            counter,
            createWriteStream(partial, { flags: offset ? "a" : "w" }),
            { signal: transfer },
          );
        } catch (error) {
          if (timeout.signal.aborted)
            throw new DOMException("Transfer timed out.", "TimeoutError");
          throw error;
        } finally {
          clearTimeout(watchdog);
        }
      }
      const partialStamp = fileStamp(await stat(partial, { bigint: true }));
      const actualHash = await hashMedia(partial, signal);
      const checked = await stat(partial, { bigint: true });
      if (
        Number(checked.size) !== asset.sizeBytes ||
        fileStamp(checked) !== partialStamp ||
        actualHash !== asset.sha256.toLowerCase()
      ) {
        await rm(partial, { force: true });
        throw new Error(
          "The downloaded file failed verification. Retry to download it again.",
        );
      }
      signal.throwIfAborted();
      const target = join(folder, "media");
      await rm(target, { force: true });
      await rename(partial, target);
      const verifiedStamp = fileStamp(await stat(target, { bigint: true }));
      const sourceMime = text(asset.mimeType, 128)
        .split(";")[0]
        .trim()
        .toLowerCase();
      const mime = /^(?:(?:video|audio)\/[a-z0-9.+-]+|application\/ogg)$/.test(
        sourceMime,
      )
        ? sourceMime
        : entry.quality === "original"
          ? "application/octet-stream"
          : entry.type === "Audio"
            ? "audio/mp4"
            : "video/mp4";
      write({
        status: "saved",
        attempts: 0,
        received: asset.sizeBytes,
        total: asset.sizeBytes,
        verifiedStamp,
        files,
        duration: asset.durationSeconds || entry.duration || 0,
        mime,
      });
      void this.refreshLists(true);
    } catch (error) {
      if (signal.aborted) return;
      const attempts = entry.attempts ?? 0;
      const transient =
        [408, 429, 500, 502, 503, 504].includes(error.status) ||
        error.name === "TimeoutError" ||
        error.message === "fetch failed" ||
        ["ECONNRESET", "UND_ERR_SOCKET", "ERR_STREAM_PREMATURE_CLOSE"].includes(
          error.cause?.code ?? error.code,
        );
      if (transient && attempts < 3) {
        write({ status: "queued", attempts: attempts + 1 });
        await delay(1000 * 2 ** attempts, undefined, { signal }).catch(
          () => {},
        );
        return;
      }
      const message =
        error instanceof HttpError
          ? error.status === 401
            ? "Sign in to resume this download."
            : "Orchestrator could not prepare this download."
          : error.message;
      write({ status: "failed", error: message });
      if (error.status === 401) {
        this.authenticated = false;
        void this.probe();
      }
    }
  }

  async attachments(folder, entry, bundle, signal, size, offset, artworkOnly = false) {
    const result = artworkOnly
      ? { ...entry.files, images: { ...entry.files?.images } }
      : { media: true, subtitles: [], images: {} };
    entry.attachmentBytes = artworkOnly ? entry.attachmentBytes ?? 0 : 0;
    const save = async (resource, filename, kind) => {
      const requestSignal = AbortSignal.any([
        signal,
        AbortSignal.timeout(12_000),
      ]);
      try {
        const response = await this.fetch(resource, { signal: requestSignal });
        const mime = response.headers.get("content-type")?.split(";")[0] ?? "";
        if (!kind.test(mime)) {
          await response.body.cancel();
          return null;
        }
        const chunks = [];
        let length = 0;
        for await (const chunk of Readable.fromWeb(response.body)) {
          length += chunk.length;
          if (length > 8 * 1024 * 1024) return null;
          chunks.push(chunk);
        }
        this.checkCapacity(
          entry,
          size + entry.attachmentBytes + length,
          size - offset + length,
          folder,
        );
        await writeFile(join(folder, filename), Buffer.concat(chunks), {
          signal: requestSignal,
        });
        entry.attachmentBytes += length;
        return mime;
      } catch (error) {
        if (error instanceof CapacityError || error.code === "ENOSPC")
          throw error;
        return null;
      }
    };
    const image =
      (bundle.artwork ?? []).find(
        (x) => x.itemId === entry.itemId && x.type === "Primary",
      ) ??
      (bundle.artwork ?? []).find(
        (x) => x.itemId === entry.itemId && x.type === "Backdrop",
      );
    if ((!artworkOnly || !result.artwork) && image?.url) {
      result.artwork = await save(
        image.url,
        "artwork",
        /^image\/(jpeg|png|webp|avif)$/,
      );
      result.artworkIsBackdrop = Boolean(result.artwork && image.type === "Backdrop");
    }
    for (const [name, itemId, type] of [
      ["backdrop", entry.itemId, "Backdrop"],
      ["parent-artwork", entry.parentId, "Primary"],
      ["parent-backdrop", entry.parentId, "Backdrop"],
      ["season-artwork", entry.seasonId, "Primary"],
    ]) {
      if (!itemId || result.images[name] || (name === "backdrop" && result.artworkIsBackdrop)) continue;
      const source = (bundle.artwork ?? []).find((item) => item.itemId === itemId && item.type === type);
      if (!source?.url) continue;
      const mime = await save(source.url, name, /^image\/(jpeg|png|webp|avif)$/);
      if (mime) result.images[name] = mime;
    }
    if (artworkOnly) return result;
    for (const [index, track] of (bundle.subtitles ?? [])
      .slice(0, 16)
      .entries()) {
      if (!track.url) continue;
      const name = "sub-" + index + ".vtt";
      if (await save(track.url, name, /^text\/vtt$/)) {
        const language = text(track.language, 36) || "und";
        result.subtitles.push({
          name,
          language,
          label: subtitleLabel(
            text(track.displayTitle) || text(track.title) || text(track.name),
            language,
          ),
        });
      }
    }
    return result;
  }

  // Refresh only titles changed locally. Keep pending local edits visible until
  // the server has acknowledged them, and recheck after each request.
  async refreshItemStates(force = false) {
    const scope = this.profile?.scope;
    if (!scope || this.stopped || this.handoverPending || this.offline || !this.authenticated ||
        this.itemStateRefresh || (!force && Date.now() < this.nextItemStateRefresh)) return;
    const states = this.store.get("item-states:" + scope, {});
    const ids = Object.keys(states).filter((id) => Object.keys(states[id]).length);
    if (!ids.length) return;
    const start = this.itemStateCursor % ids.length;
    const selected = Array.from({ length: Math.min(25, ids.length) }, (_, i) => ids[(start + i) % ids.length]);
    this.itemStateCursor = (start + selected.length) % ids.length;
    this.nextItemStateRefresh = Date.now() + 120000;
    const controller = new AbortController();
    this.itemStateRefresh = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]);
    const valid = () => !signal.aborted && !this.stopped && !this.handoverPending &&
      !this.offline && this.authenticated && this.profile?.scope === scope;
    let index = 0;
    const worker = async () => {
      while (valid() && index < selected.length) {
        const id = selected[index++];
        try {
          const item = await this.json("/api/catalog/items/" + encodeURIComponent(id), signal);
          if (!valid() || item?.id !== id || !item.userState) continue;
          const latest = this.store.get("item-states:" + scope, {});
          const pending = this.store.get("sync:" + scope, { pending: [] }).pending;
          const values = { ...latest[id] };
          let changed = false;
          for (const field of Object.keys(states[id])) {
            if (values[field] !== states[id][field] ||
                pending.some((op) => op.targetId === id && stateField(op.kind) === field) ||
                typeof item.userState[field] !== "boolean" || values[field] === item.userState[field]) continue;
            values[field] = item.userState[field];
            changed = true;
          }
          if (changed) {
            this.store.set("item-states:" + scope, { ...latest, [id]: values });
            this.emit();
          }
        } catch { /* Retain the last locally verified state while unavailable. */ }
      }
    };
    try {
      await Promise.all(Array.from({ length: 4 }, worker));
    } finally {
      if (this.itemStateRefresh === controller) this.itemStateRefresh = null;
    }
  }

  setItemState(itemId, patch) {
    const scope = this.profile?.scope;
    if (this.stopped || this.handoverPending || this.deletingAll || this.moving || !this.offline || !scope ||
        this.accountTransfer.stagedScope(scope))
      throw new Error("Offline account changes are unavailable.");
    if (typeof itemId !== "string" || !itemId || itemId.length > 200 ||
        !patch || typeof patch !== "object" || Array.isArray(patch))
      throw new Error("Invalid account change.");
    const fields = Object.keys(patch);
    if (!fields.length || fields.some((field) =>
      !["played", "favorite", "following"].includes(field) || typeof patch[field] !== "boolean"))
      throw new Error("Invalid account change.");
    const entries = this.store.list(scope).filter((entry) => entry.status === "saved");
    const direct = entries.find((entry) => entry.itemId === itemId);
    const series = entries.some((entry) => entry.type === "Episode" && entry.parentId === itemId);
    if ((!direct && !series) || (fields.includes("played") && !direct) ||
        (fields.includes("following") && !series && direct?.type !== "Movie"))
      throw new Error("This title cannot be changed offline.");

    const key = "sync:" + scope;
    const sync = this.store.get(key, null) ?? {
      deviceId: this.store.installationDeviceId(this.upstream.href), sequence: 0, pending: [],
    };
    const states = this.store.get("item-states:" + scope, {});
    const previous = Object.hasOwn(states, itemId) ? states[itemId] : {};
    const revisions = this.store.get("item-state-revisions:" + scope, {});
    const epochs = this.store.get("epochs:" + scope, { historyEpoch: 0, privacyEpoch: 0 });
    for (const field of fields) {
      queueDraft(sync.pending, {
        targetId: itemId, kind: stateKind(field, patch[field]),
        activityMs: Math.max(0, Date.now() + (this.clockOffset ?? 0)),
        clockTrusted: this.clockOffset != null,
        baseRevision: revisions[itemId]?.[field] ?? 0, ...epochs, payload: {},
      });
    }
    this.store.transaction(() => {
      this.store.set(key, sync);
      this.store.set("item-states:" + scope, { ...states, [itemId]: { ...previous, ...patch } });
    });
    this.emit();
  }

  checkpoint(id, position, duration, complete) {
    if (this.handoverPending) throw new Error("Account handover is pending.");
    const scope = this.profile?.scope;
    if (this.accountTransfer.stagedScope(scope)) return;
    const entry = scope && this.store.find(scope, id);
    if (
      entry?.status !== "saved" ||
      !Number.isFinite(position) ||
      !Number.isFinite(duration) ||
      duration <= 0 ||
      position < 0
    )
      return;
    if (entry.type === "Audio") {
      this.store.write(scope, {
        ...entry,
        resumeAt: complete ? 0 : Math.min(position, duration),
      });
      this.emit();
      return;
    }
    const next = {
      ...entry,
      lastPlayedAt: new Date().toISOString(),
      resumeAt: complete ? 0 : Math.min(position, duration),
      completed: complete === true,
    };
    const epochs = this.store.get("epochs:" + scope, {
      historyEpoch: 0,
      privacyEpoch: 0,
    });
    const payload = {
      positionSeconds: Math.min(position, duration),
      durationSeconds: duration,
    };
    const current = this.store.get("sync:" + scope, null) ?? {
      deviceId: this.store.installationDeviceId(this.upstream.href),
      sequence: 0,
      pending: [],
    };
    const draft = {
      targetId: entry.itemId,
      kind: complete ? "complete" : "checkpoint",
      activityMs: Math.max(0, Date.now() + (this.clockOffset ?? 0)),
      clockTrusted: this.clockOffset != null,
      ...epochs,
      payload,
    };
    queueDraft(current.pending, draft);
    this.store.db.exec("BEGIN");
    try {
      this.store.write(scope, next);
      this.store.set("sync:" + scope, current);
      this.store.db.exec("COMMIT");
    } catch (error) {
      this.store.db.exec("ROLLBACK");
      throw error;
    }
    this.emit();
    if (complete && this.preferences.ahead) {
      this.nextSeriesCheck = 0;
      void this.refreshSeries();
    }
    void this.sync();
  }

  async sync() {
    if (
      this.stopped ||
      this.syncController ||
      this.handoverPending ||
      this.offline ||
      !this.authenticated ||
      !this.profile
    )
      return;
    const { scope, serverId } = this.profile;
    if (this.accountTransfer.stagedScope(scope)) return;
    const key = "sync:" + scope;
    const state = this.store.get(key, null) ?? {
      deviceId: this.store.installationDeviceId(this.upstream.href),
      sequence: 0,
      pending: [],
    };
    const controller = new AbortController();
    this.syncController = controller;
    try {
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(10_000),
      ]);
      const operations = state.pending.slice(0, 50);
      for (const operation of operations) {
        if (!operation.sequence) {
          operation.sequence = ++state.sequence;
          operation.id = randomUUID();
        }
      }
      this.store.set(key, state);
      const result = await this.json("/api/account/sync", signal, {
        serverInstanceId: serverId,
        deviceId: state.deviceId,
        operations,
      });
      // Never advance epochs or discard queued work on a partial or mismatched
      // response. Assigned operation IDs are retained for idempotent retry.
      const terminal = new Set([
        "applied", "superseded", "duplicate", "privacy_blocked", "rejected",
      ]);
      if (
        !result ||
        !Number.isSafeInteger(result.historyEpoch) ||
        result.historyEpoch < 0 ||
        !Number.isSafeInteger(result.privacyEpoch) ||
        result.privacyEpoch < 0 ||
        !Array.isArray(result.acknowledgements) ||
        result.acknowledgements.length !== operations.length
      ) throw new Error("Invalid account sync response.");
      const expected = new Map(operations.map((operation) => [operation.id, operation]));
      if (
        expected.size !== operations.length ||
        operations.some((operation) =>
          typeof operation.id !== "string" || !operation.id ||
          !Number.isSafeInteger(operation.sequence) || operation.sequence < 1 ||
          typeof operation.targetId !== "string" || !operation.targetId
        ) ||
        new Set(operations.map((operation) => operation.sequence)).size !== operations.length
      ) throw new Error("Invalid account sync batch.");
      const acknowledged = new Set();
      let newestAcknowledgement;
      for (const acknowledgement of result.acknowledgements) {
        const operation = acknowledgement && expected.get(acknowledgement.id);
        if (
          !operation ||
          acknowledged.has(acknowledgement.id) ||
          acknowledgement.sequence !== operation.sequence ||
          acknowledgement.targetId !== operation.targetId ||
          !terminal.has(acknowledgement.outcome)
        ) throw new Error("Invalid account sync acknowledgement.");
        acknowledged.add(acknowledgement.id);
        if (!newestAcknowledgement || acknowledgement.sequence > newestAcknowledgement.sequence)
          newestAcknowledgement = acknowledgement;
      }
      const latest = this.store.get(key, state);
      if (latest.deviceId !== state.deviceId) return;
      latest.pending = latest.pending.filter((x) => !acknowledged.has(x.id));
      const itemStates = this.store.get("item-states:" + scope, {});
      const revisions = this.store.get("item-state-revisions:" + scope, {});
      for (const acknowledgement of [...result.acknowledgements].sort((a, b) => a.sequence - b.sequence)) {
        const operation = expected.get(acknowledgement.id);
        const field = stateField(operation.kind);
        if (field && Object.hasOwn(itemStates, operation.targetId) &&
            Number.isSafeInteger(acknowledgement.revision?.revision) && acknowledgement.revision.revision >= 0) {
          revisions[operation.targetId] = { ...revisions[operation.targetId], [field]: acknowledgement.revision.revision };
        }
        if (!field || !Object.hasOwn(itemStates, operation.targetId) ||
            latest.pending.some((pending) => pending.targetId === operation.targetId && stateField(pending.kind) === field))
          continue;
        const values = { ...itemStates[operation.targetId] };
        if (typeof acknowledgement.state?.[field] === "boolean") values[field] = acknowledgement.state[field];
        else delete values[field];
        itemStates[operation.targetId] = values;
      }
      if (newestAcknowledgement) {
        const { sequence, id, continuityProof } = newestAcknowledgement;
        if (typeof continuityProof === "string" && /^[a-f0-9]{64}$/.test(continuityProof))
          latest.continuity = { sequence, operationId: id, continuityProof };
        else delete latest.continuity;
      }
      this.store.transaction(() => {
        this.store.set("epochs:" + scope, {
          historyEpoch: result.historyEpoch,
          privacyEpoch: result.privacyEpoch,
        });
        this.store.set(key, latest);
        this.store.set("item-states:" + scope, itemStates);
        this.store.set("item-state-revisions:" + scope, revisions);
      });
      if (acknowledged.size && !this.stopped && this.profile?.scope === scope)
        this.emit();
      if (this.desktopSyncContinuity && this.authenticated && this.profile?.scope === scope &&
          !this.handoverPending && !this.offline && latest.pending.length === 0 &&
          latest.continuity?.sequence === latest.sequence &&
          latest.deviceId !== this.store.installationDeviceId(this.upstream.href) &&
          this.boundTransferScope !== scope) {
        signal.throwIfAborted();
        const response = await this.fetch("/api/account/consolidation-device-binding", {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            Origin: this.upstream.origin,
          },
          signal,
          body: JSON.stringify({
            serverInstanceId: serverId,
            syncDeviceId: latest.deviceId,
            ...latest.continuity,
          }),
        });
        const binding = await response.json();
        if (binding?.version === 1 && binding.bound === true &&
            binding.serverInstanceId === serverId && binding.syncDeviceId === latest.deviceId)
          this.boundTransferScope = scope;
      }
    } catch {
      // Preserve assigned operation identities for idempotent retries.
    } finally {
      this.syncController = null;
    }
  }

  async local(request) {
    try {
      const response = await this.localResponse(request);
      if (!response.ok)
        this.diagnostics?.record("local.protocol-failed", {
          status: response.status, scope: this.scopeTrace,
        }, { interval: 1000 });
      return response;
    } catch (error) {
      this.diagnostics?.record("local.filesystem-failed", {
        code: errorCode(error), scope: this.scopeTrace,
      }, { interval: 1000 });
      return new Response(null, { status: 503 });
    }
  }

  async noteMissingPresentation(scope, entry, file, mime) {
    if (entry.status !== "saved" ||
        (file !== "artwork" && !presentationImages.includes(file))) return;
    // An unavailable download folder may be a disconnected drive. Preserve its
    // references until the folder can be verified.
    const folder = this.store.folder(entry.id, entry.root);
    if (!(await stat(folder).catch(() => null))?.isDirectory()) return;
    const current = this.store.find(scope, entry.id);
    if (this.stopped || this.handoverPending || this.profile?.scope !== scope ||
        current?.status !== "saved" || current.root !== entry.root ||
        current.presentationCheckedAt !== entry.presentationCheckedAt ||
        (file === "artwork" ? current.files?.artwork : current.files?.images?.[file]) !== mime) return;
    const files = { ...current.files, images: { ...current.files?.images } };
    forgetPresentationFile(files, file);
    const missing = [...new Set([...(current.presentationMissing ?? []), file])];
    this.store.write(scope, { ...current, files, presentationMissing: missing, presentationRetryAt: 0 });
    this.emit();
    if (this.authenticated && !this.offline && !this.moving) void this.refreshLists(true);
  }

  async localResponse(request) {
    if (this.handoverPending) return new Response(null, { status: 404 });
    const url = new URL(request.url);
    const [id, file, extra] = url.pathname.slice(1).split("/");
    if (
      url.hostname !== "downloads" ||
      extra ||
      !idPattern.test(id) ||
      !["GET", "HEAD"].includes(request.method)
    )
      return new Response(null, { status: 404 });
    const entry = this.store.find(this.profile?.scope ?? "", id);
    const mime =
      file === "media" && entry?.files?.media
        ? entry.mime
        : file === "artwork"
          ? entry?.files?.artwork
          : Object.hasOwn(entry?.files?.images ?? {}, file)
            ? entry.files.images[file]
            : entry?.files?.subtitles.some((track) => track.name === file)
            ? "text/vtt; charset=utf-8"
            : null;
    if (!mime || (file !== "artwork" && entry?.status !== "saved"))
      return new Response(null, { status: 404 });
    const target = join(this.store.folder(id, entry.root), file);
    const scope = this.profile?.scope;
    let data;
    try {
      data = await stat(target, { bigint: true });
    } catch (error) {
      // A busy, unavailable or unreadable filesystem is different from a
      // missing file. Keep the saved inventory and let the stream retry.
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") {
        this.diagnostics?.record("local.filesystem-failed", {
          code: errorCode(error), scope: this.scopeTrace,
        }, { interval: 1000 });
        return new Response(null, { status: 503 });
      }
    }
    const size = data ? Number(data.size) : 0;
    if (
      this.profile?.scope === scope &&
      this.store.find(scope, id)?.root !== entry.root
    )
      return this.localResponse(request);
    if (this.handoverPending || this.profile?.scope !== scope || this.stopped)
      return new Response(null, { status: 404 });
    const isMedia = file === "media";
    let damaged = isMedia && size !== entry.total;
    if (isMedia && data?.isFile() && !damaged && entry.partialHash) {
      const stamp = fileStamp(data);
      if (entry.verifiedStamp !== stamp) {
        const verification = await this.verifySavedMedia(target, stamp, entry.partialHash);
        const current = this.store.find(scope, id);
        // A concurrent move, redownload or profile switch invalidates this result.
        if (
          verification === null ||
          this.stopped ||
          this.handoverPending ||
          this.profile?.scope !== scope ||
          current?.status !== "saved" ||
          current.root !== entry.root ||
          current.partialHash !== entry.partialHash
        )
          return new Response(null, { status: 404 });
        damaged = !verification;
        if (!damaged)
          this.store.write(scope, { ...current, verifiedStamp: stamp });
      }
    }
    if (!data?.isFile() || damaged) {
      if (!data) await this.noteMissingPresentation(scope, entry, file, mime);
      // Offer Retry for a missing or truncated download, but leave a disconnected drive alone.
      if (
        file === "media" &&
        (data ||
          (await stat(entry.root ?? this.store.directory).catch(() => null)))
      ) {
        const current = this.store.find(scope, id);
        if (
          !this.stopped &&
          this.profile?.scope === scope &&
          current?.status === "saved" &&
          current.root === entry.root
        ) {
          this.store.write(scope, {
            ...current,
            status: "failed",
            received: size,
            errorCode: data?.isFile() && size === entry.total ? "integrity" : null,
            error: data?.isFile() && size === entry.total
              ? "The saved file failed verification. Retry to download it again."
              : "The downloaded file is missing or incomplete. Retry to download it again.",
          });
          this.emit();
        }
      }
      return new Response(null, { status: 404 });
    }
    const range = byteRange(request.headers.get("range"), size);
    if (!range)
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": "bytes */" + size },
      });
    const headers = {
      "Content-Type": mime,
      "Accept-Ranges": "bytes",
      "Content-Length": String(range.end - range.start + 1),
      "Access-Control-Allow-Origin": this.origin,
      "Cache-Control": "no-store",
    };
    if (range.status === 206)
      headers["Content-Range"] =
        "bytes " + range.start + "-" + range.end + "/" + size;
    if (request.method === "HEAD")
      return new Response(null, { headers, status: range.status });
    const stream = createReadStream(target, { start: range.start, end: range.end });
    this.localStreams.add(stream);
    stream.once("close", () => this.localStreams.delete(stream));
    stream.on("error", (error) => {
      if (error.name !== "AbortError")
        this.diagnostics?.record("local.filesystem-failed", {
          code: errorCode(error), scope: this.scopeTrace,
        }, { interval: 1000 });
    });
    return new Response(Readable.toWeb(stream), { headers, status: range.status });
  }

  async verifySavedMedia(target, stamp, digest) {
    this.mediaVerifications ??= new Map();
    const key = JSON.stringify([target, stamp, digest]);
    const existing = this.mediaVerifications.get(key);
    if (existing) return existing;
    const verify = (async () => {
      try {
        const actual = await hashMedia(target);
        const after = await stat(target, { bigint: true });
        return fileStamp(after) === stamp ? actual === digest.toLowerCase() : null;
      } catch {
        return null;
      }
    })();
    this.mediaVerifications.set(key, verify);
    try {
      return await verify;
    } finally {
      this.mediaVerifications.delete(key);
    }
  }
}

module.exports = { DesktopDownloads, byteRange };
