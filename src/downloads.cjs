const { createHash, randomUUID } = require("node:crypto");
const { createReadStream, createWriteStream } = require("node:fs");
const { mkdir, rename, rm, stat, writeFile } = require("node:fs/promises");
const { join } = require("node:path");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { setTimeout: delay } = require("node:timers/promises");
const { DownloadStore } = require("./store.cjs");

const qualities = ["original", "video-720p", "video-1080p"];
const seriesCheckInterval = 5 * 60 * 1000;
const active = ["queued", "preparing", "downloading"];
const assetPending = ["queued", "preparing", "running"];
const idPattern = /^[a-f0-9-]{36}$/i;
const sessionCookie =
  /^(?:__Host-zenstream-session|zenstream-session(?:-[a-z0-9-]+)?)$/i;

class HttpError extends Error {
  constructor(status) {
    super("Orchestrator returned " + status);
    this.status = status;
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
    title: text(item.Name) || "Untitled",
    type: item.Type,
    parentId: text(item.Type === "Episode" ? item.SeriesId : item.AlbumId),
    parentTitle: text(item.Type === "Episode" ? item.SeriesName : item.Album),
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

class DesktopDownloads {
  constructor({
    upstream,
    origin,
    cookies,
    directory,
    store,
    changed,
    onOffline = () => {},
  }) {
    this.upstream = upstream;
    this.origin = origin;
    this.cookies = cookies;
    this.store = store ?? new DownloadStore(directory);
    this.changed = changed;
    this.onOffline = onOffline;
    this.profileKey = "profile:" + upstream.href;
    this.profile = this.store.get(this.profileKey, null);
    if (this.profile) this.pruneEmptySeriesFollows(this.profile.scope);
    this.modeKey = "offline:" + upstream.href;
    this.offline = Boolean(this.profile) && this.store.get(this.modeKey, false);
    this.quality = this.store.get("quality", "original");
    this.connected = false;
    this.authenticated = false;
    this.seriesController = new AbortController();
    this.nextSeriesCheck = 0;
  }

  snapshot() {
    return {
      profile: this.profile?.username ?? null,
      offline: this.offline,
      connected: this.connected,
      authenticated: this.authenticated,
      quality: this.quality,
      followedSeries: this.profile
        ? this.seriesFollows(this.profile.scope).map(({ id, title }) => ({
            id,
            title,
          }))
        : [],
      entries: this.store
        .list(this.profile?.scope)
        .map(({ files, assetId, selectionId, ...entry }) => ({
          ...entry,
          url: files?.media ? mediaUrl(entry.id, "media") : null,
          artwork: files?.artwork ? mediaUrl(entry.id, "artwork") : null,
          subtitles: (files?.media ? (files.subtitles ?? []) : []).map(
            ({ name, ...track }) => ({
              ...track,
              url: mediaUrl(entry.id, name),
            }),
          ),
        })),
    };
  }

  emit() {
    this.changed(this.snapshot());
  }

  start() {
    this.timer = setInterval(() => {
      void this.probe();
    }, 8000);
    this.pump();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.stopActive();
  }

  async fetch(resource, options = {}) {
    if (this.offline) throw new Error("ZenStream is offline.");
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
    const headers = new Headers(options.headers);
    headers.set(
      "Cookie",
      values
        .filter(({ name }) => sessionCookie.test(name))
        .map(({ name, value }) => name + "=" + value)
        .join("; "),
    );
    const response = await fetch(url, {
      ...options,
      headers,
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new HttpError(response.status);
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

  async probe() {
    if (this.stopped || this.offline || this.probeController) return;
    const controller = new AbortController();
    this.probeController = controller;
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(3500),
    ]);
    try {
      const { user } = await this.json("/api/auth/me", signal);
      const reconnecting = !this.connected || !this.authenticated;
      this.connected = true;
      if (!user?.id) {
        this.authenticated = false;
        this.resetSeriesChecks();
        return;
      }
      const info = await this.json("/api/offline/capabilities", signal);
      if (!info.enabled || !info.serverInstanceId) {
        this.authenticated = false;
        this.resetSeriesChecks();
        return;
      }
      const scope = JSON.stringify([info.serverInstanceId, user.id]);
      if (this.profile?.scope !== scope) {
        this.running?.controller.abort();
        this.preparing?.controller.abort();
        this.resetSeriesChecks();
        this.pruneEmptySeriesFollows(scope);
      } else if (reconnecting) {
        this.nextSeriesCheck = 0;
      }
      this.profile = {
        scope,
        username: user.username || "ZenStream",
        serverId: info.serverInstanceId,
      };
      this.supported = info.profiles ?? [];
      this.clockOffset = Number.isFinite(Date.parse(info.serverTime))
        ? Date.parse(info.serverTime) - Date.now()
        : null;
      this.authenticated = true;
      this.store.set(this.profileKey, this.profile);
      void this.sync();
      void this.refreshSeries();
    } catch (error) {
      if (controller.signal.aborted) return;
      this.connected = error instanceof HttpError;
      this.authenticated = false;
      this.resetSeriesChecks();
    } finally {
      this.probeController = null;
      this.emit();
      this.pump();
    }
  }

  async enqueue(selection) {
    const items = Array.isArray(selection) ? selection : [selection];
    if (!this.authenticated) await this.probe();
    if (this.stopped || !this.profile || !this.authenticated || this.offline)
      throw new Error("Connect and sign in to start a download.");

    const scope = this.profile.scope;
    const entries = this.queueEntries(scope, items);
    if (!entries.length) return;
    this.store.writeMany(scope, entries);
    this.emit();
    this.pump();
  }

  queueEntries(scope, items) {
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
      SeriesId: follow.id,
      SeriesName: follow.title,
      ParentIndexNumber: episode.seasonNumber,
      IndexNumber: episode.episodeNumber,
      Overview: episode.metadata?.overview ?? episode.metadata?.description,
      ProductionYear: Number(episode.metadata?.year) || null,
      UserData: {
        PlaybackPositionTicks:
          Number(episode.userState?.positionSeconds) * 10_000_000,
      },
    }));
  }

  saveSeriesEpisodes(scope, follow, episodes, isNew, signal) {
    signal.throwIfAborted();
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
    const newEpisodes = episodes.filter(({ Id }) => !seen.has(Id));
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
    if (
      typeof id !== "string" ||
      !id ||
      id.length > 200 ||
      typeof enabled !== "boolean"
    )
      throw new Error("Invalid series.");
    if (enabled && !this.authenticated) await this.probe();
    const scope = this.profile?.scope;
    if (this.stopped || !scope)
      throw new Error("Sign in to manage series downloads.");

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
      this.refreshingSeries ||
      this.stopped ||
      this.offline ||
      !this.authenticated ||
      !this.profile ||
      this.nextSeriesCheck > Date.now()
    )
      return;
    const scope = this.profile.scope;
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

  async action(id, action) {
    const scope = this.profile?.scope;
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
      if (job) {
        job.controller.abort();
        await job.promise;
      }
      await rm(this.store.folder(id), { recursive: true, force: true });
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
    if (!qualities.includes(quality)) return;
    this.quality = quality;
    this.store.set("quality", quality);
    this.emit();
  }

  async setOffline(enabled) {
    this.offline = enabled === true;
    this.store.set(this.modeKey, this.offline);
    if (this.offline) {
      this.onOffline();
      this.stopActive();
    }
    this.emit();
    if (!this.offline) await this.probe();
  }

  async lock() {
    this.stopActive();
    this.profile = null;
    this.authenticated = false;
    this.store.set(this.profileKey, null);
    const all = await this.cookies.get({ url: this.origin + "/" });
    const refresh = await this.cookies.get({
      url: this.origin + "/api/auth/refresh",
    });
    for (const cookie of [...all, ...refresh]) {
      if (
        sessionCookie.test(cookie.name) ||
        /^(?:__Host-)?zenstream-refresh(?:-|$)/.test(cookie.name) ||
        ["userId", "username", "token"].includes(cookie.name)
      ) {
        await this.cookies.remove?.(
          this.origin + (cookie.path || "/"),
          cookie.name,
        );
      }
    }
    this.offline = false;
    this.store.set(this.modeKey, false);
    this.emit();
  }

  stopActive() {
    this.running?.controller.abort();
    this.preparing?.controller.abort();
    this.probeController?.abort();
    this.syncController?.abort();
    this.resetSeriesChecks();
  }

  pump() {
    if (this.stopped || this.offline || !this.authenticated || !this.profile)
      return;

    const scope = this.profile.scope;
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
    const folder = this.store.folder(entry.id);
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
      await mkdir(folder, { recursive: true });
      const partial = join(folder, "partial");
      const existing = await stat(partial).catch(() => null);
      const marker = this.store.find(scope, entry.id)?.partialHash;
      let offset =
        marker === asset.sha256 && existing?.size <= asset.sizeBytes
          ? existing.size
          : 0;
      if (!offset) await rm(partial, { force: true });
      const bundle = asset.bundleUrl ? await request(asset.bundleUrl) : {};
      const files = await this.attachments(folder, entry, bundle, signal);
      write({
        partialHash: asset.sha256,
        status: "downloading",
        preparationStage: null,
        received: offset,
        total: asset.sizeBytes,
        files: { ...files, media: false },
      });
      if (offset < asset.sizeBytes) {
        const response = await this.fetch(asset.contentUrl, {
          signal,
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
        const counter = new Transform({
          transform: (chunk, _encoding, callback) => {
            received += chunk.length;
            if (received > asset.sizeBytes) {
              callback(new Error("The download exceeded its expected size."));
              return;
            }
            if (!signal.aborted && Date.now() - lastUpdate > 300) {
              lastUpdate = Date.now();
              write({ received });
            }
            callback(null, chunk);
          },
        });
        await pipeline(
          Readable.fromWeb(response.body),
          counter,
          createWriteStream(partial, { flags: offset ? "a" : "w" }),
          { signal },
        );
      }
      const hash = createHash("sha256");
      for await (const bytes of createReadStream(partial, { signal }))
        hash.update(bytes);
      if (
        (await stat(partial)).size !== asset.sizeBytes ||
        hash.digest("hex") !== asset.sha256.toLowerCase()
      ) {
        await rm(partial, { force: true });
        throw new Error(
          "The downloaded file failed verification. Retry to download it again.",
        );
      }
      signal.throwIfAborted();
      await rm(join(folder, "media"), { force: true });
      await rename(partial, join(folder, "media"));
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
        received: asset.sizeBytes,
        total: asset.sizeBytes,
        files,
        duration: asset.durationSeconds ?? 0,
        mime,
      });
    } catch (error) {
      if (signal.aborted) return;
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

  async attachments(folder, entry, bundle, signal) {
    const result = { media: true, subtitles: [] };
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
        await writeFile(join(folder, filename), Buffer.concat(chunks), {
          signal: requestSignal,
        });
        return mime;
      } catch {
        return null;
      }
    };
    const image =
      (bundle.artwork ?? []).find(
        (x) => x.itemId === entry.itemId && x.type === "Primary",
      ) ??
      (bundle.artwork ?? []).find(
        (x) => x.itemId === entry.parentId && x.type === "Primary",
      ) ??
      (bundle.artwork ?? []).find(
        (x) => x.itemId === entry.itemId && x.type === "Backdrop",
      );
    if (image?.url)
      result.artwork = await save(
        image.url,
        "artwork",
        /^image\/(jpeg|png|webp|avif)$/,
      );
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
          label: text(track.displayTitle) || language,
        });
      }
    }
    return result;
  }

  checkpoint(id, position, duration, complete) {
    const scope = this.profile?.scope;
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
    const current = this.store.get("sync:" + scope, {
      deviceId: randomUUID(),
      sequence: 0,
      pending: [],
    });
    const draft = {
      targetId: entry.itemId,
      kind: complete ? "complete" : "checkpoint",
      activityMs: Math.max(0, Date.now() + (this.clockOffset ?? 0)),
      clockTrusted: this.clockOffset != null,
      ...epochs,
      payload,
    };
    const pending = current.pending.findIndex(
      (x) => x.targetId === entry.itemId && !x.sequence,
    );
    if (pending >= 0) current.pending[pending] = draft;
    else current.pending.push(draft);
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
    void this.sync();
  }

  async sync() {
    if (
      this.stopped ||
      this.syncController ||
      this.offline ||
      !this.authenticated ||
      !this.profile
    )
      return;
    const { scope, serverId } = this.profile;
    const key = "sync:" + scope;
    const state = this.store.get(key, {
      deviceId: randomUUID(),
      sequence: 0,
      pending: [],
    });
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
      this.store.set("epochs:" + scope, {
        historyEpoch: result.historyEpoch,
        privacyEpoch: result.privacyEpoch,
      });
      const acknowledged = new Set(
        (result.acknowledgements ?? []).map((x) => x.id),
      );
      const latest = this.store.get(key, state);
      latest.pending = latest.pending.filter((x) => !acknowledged.has(x.id));
      this.store.set(key, latest);
    } catch {
      // Preserve assigned operation identities for idempotent retries.
    } finally {
      this.syncController = null;
    }
  }

  async local(request) {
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
          : entry?.files?.subtitles.some((track) => track.name === file)
            ? "text/vtt; charset=utf-8"
            : null;
    if (!mime || (file !== "artwork" && entry?.status !== "saved"))
      return new Response(null, { status: 404 });
    const target = join(this.store.folder(id), file);
    const data = await stat(target).catch(() => null);
    if (!data?.isFile() || (file === "media" && data.size !== entry.total))
      return new Response(null, { status: 404 });
    const range = byteRange(request.headers.get("range"), data.size);
    if (!range)
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": "bytes */" + data.size },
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
        "bytes " + range.start + "-" + range.end + "/" + data.size;
    const stream =
      request.method === "HEAD"
        ? null
        : Readable.toWeb(
            createReadStream(target, { start: range.start, end: range.end }),
          );
    return new Response(stream, { headers, status: range.status });
  }
}

module.exports = { DesktopDownloads, byteRange };
