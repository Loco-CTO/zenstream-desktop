const { createHash, randomUUID } = require("node:crypto");
const { createServer } = require("node:http");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { byteRange } = require("../src/downloads.cjs");

function previewServer({
  video,
  artwork,
  audio,
  duration = 90,
  slow = false,
  assetState = () => "ready",
  originalMime = "video/mp4",
  holdTransfer,
  includeBundleContext = false,
  imageStatus = () => 200,
  subtitleMetadata = [{ displayTitle: "English", language: "en" }],
}) {
  const serverId = "desktop-preview";
  const user = { id: "preview-user", username: "Preview" };
  const library = { id: "preview-library", name: "Open films", type: "tv" };
  const selections = new Map();
  const assets = new Map();
  const assetRequests = [];
  const transfers = [];
  const sync = [];
  const catalogRequests = [];
  const imageRequests = [];
  const vtt =
    "WEBVTT\n\n00:00:00.000 --> 00:00:30.000\nCaminandes · Llama Drama\n";
  const item = (id, name, type, extra = {}) => ({
    id,
    name,
    type,
    libraryId: library.id,
    durationSeconds: duration,
    metadata: {
      title: name,
      year: 2013,
      genres: ["Animation", "Comedy"],
      overview:
        "A stubborn llama tries to cross a road in the Patagonian steppe.",
      images: {
        Primary: { url: "/api/catalog/items/" + id + "/images/Primary" },
        Backdrop: { url: "/api/catalog/items/" + id + "/images/Backdrop" },
      },
    },
    ...extra,
  });
  const episode = item("llama-drama", "Llama Drama", "episode", {
    seriesId: "caminandes",
    seriesName: "Caminandes",
    seasonId: "caminandes-season",
    parentId: "caminandes-season",
    seasonNumber: 1,
    episodeNumber: 1,
  });
  const series = item("caminandes", "Caminandes", "series");
  const season = item("caminandes-season", "Season 1", "season", {
    seriesId: series.id,
    seasonNumber: 1,
  });
  const film = item("caminandes-short", "Caminandes: Llama Drama", "movie");
  const album = item(
    "caminandes-album",
    "Caminandes soundtrack selections",
    "release",
  );
  const track = item(
    "caminandes-music",
    "Llama Drama · Music and sound",
    "track",
    { albumId: album.id, parentId: album.id, trackNumber: 1 },
  );
  track.metadata.album = album.name;
  track.metadata.albumId = album.id;
  const secondEpisode = item("llama-second", "Return", "episode", {
    seriesId: series.id, seriesName: series.name, parentId: "season-two",
    seasonId: "season-two", seasonNumber: 2, episodeNumber: 1,
  });
  const catalog = [episode, series, season, film, album, track, secondEpisode];

  function json(response, body, status = 200, headers = {}) {
    response.writeHead(status, {
      "Content-Type": "application/json",
      ...headers,
    });
    response.end(JSON.stringify(body));
  }
  async function read(request) {
    const chunks = [];
    for await (const buffer of request) chunks.push(buffer);
    return JSON.parse(Buffer.concat(chunks).toString() || "{}");
  }
  function assetResponse(record) {
    const state = assetState(record.itemId);
    return state === "ready" ? record : { id: record.id, state };
  }
  async function sendMedia(request, response, bytes, mime, itemId) {
    const range = byteRange(request.headers.range ?? null, bytes.length);
    if (!range) {
      response.writeHead(416, { "Content-Range": "bytes */" + bytes.length });
      response.end();
      return;
    }
    const { start, end, status } = range;
    transfers.push({ start, end });
    const headers = {
      "Content-Type": mime,
      "Content-Length": end + 1 - start,
      "Accept-Ranges": "bytes",
    };
    if (status === 206)
      headers["Content-Range"] =
        "bytes " + start + "-" + end + "/" + bytes.length;
    response.writeHead(status, headers);
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    for (
      let index = start;
      index <= end && !response.destroyed;
      index += 48 * 1024
    ) {
      response.write(
        bytes.subarray(index, Math.min(end + 1, index + 48 * 1024)),
      );
      if (index === start && holdTransfer) await holdTransfer(itemId);
      if (slow) await delay(160);
    }
    response.end();
  }

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      const path = url.pathname;
      if (path === "/api/config") {
        json(response, {
          apiVersion: 2,
          catalog: true,
          playback: true,
          version: "1.12.0",
        });
        return;
      }
      if (path === "/api/auth/browser-login") {
        await read(request);
        json(response, { user }, 200, {
          "Set-Cookie":
            "zenstream-session=preview-only; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400",
        });
        return;
      }
      if (!request.headers.cookie?.includes("zenstream-session=preview-only")) {
        json(response, { detail: "Sign in" }, 401);
        return;
      }
      if (path === "/api/auth/bootstrap" || path === "/api/auth/me") {
        json(response, { user, artworkTicket: "preview" });
        return;
      }
      if (path === "/api/auth/logout") {
        json(response, {}, 200, {
          "Set-Cookie": "zenstream-session=; Path=/; Max-Age=0",
        });
        return;
      }
      if (path.endsWith("-ticket")) {
        json(response, { ticket: "preview" });
        return;
      }
      if (path === "/api/offline/capabilities") {
        json(response, {
          enabled: true,
          serverInstanceId: serverId,
          profiles: ["original", "video-720p", "video-1080p", "audio-256k"],
        });
        return;
      }
      if (path === "/api/account/sync") {
        const body = await read(request);
        sync.push(...body.operations);
        json(response, {
          historyEpoch: 0,
          privacyEpoch: 0,
          acknowledgements: body.operations.map(({ id, sequence, targetId }) => ({
            id, sequence, targetId, outcome: "applied",
          })),
        });
        return;
      }
      if (path === "/api/offline/selections" && request.method === "POST") {
        const body = await read(request);
        const selected = catalog.find((x) => x.id === body.itemId);
        if (!selected) {
          json(response, {}, 404);
          return;
        }
        const value = {
          id: randomUUID(),
          state: "ready",
          items: selected.id === album.id ? [track] : [selected],
        };
        selections.set(value.id, value);
        json(response, value);
        return;
      }
      if (path.startsWith("/api/offline/selections/")) {
        const id = path.split("/").at(-1);
        if (request.method === "DELETE") selections.delete(id);
        json(
          response,
          selections.get(id) ?? {},
          selections.has(id) || request.method === "DELETE" ? 200 : 404,
        );
        return;
      }
      if (path === "/api/offline/assets" && request.method === "POST") {
        const body = await read(request);
        if (!selections.has(body.selectionId)) {
          json(response, {}, 404);
          return;
        }
        const id = randomUUID();
        const isAudio = body.itemId === track.id;
        const bytes = isAudio ? (audio ?? video) : video;
        const mime = isAudio
          ? body.profile === "original"
            ? "audio/flac"
            : "audio/mp4"
          : body.profile === "original"
            ? originalMime
            : "video/mp4";
        const record = {
          id,
          itemId: body.itemId,
          state: "ready",
          sizeBytes: bytes.length,
          mimeType: mime,
          durationSeconds: duration,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          contentUrl: "/api/offline/assets/" + id + "/content",
          bundleUrl: "/api/offline/assets/" + id + "/bundle",
        };
        assets.set(id, { record, bytes, mime });
        assetRequests.push(body.itemId);
        json(response, assetResponse(record));
        return;
      }
      const access = /^\/api\/offline\/assets\/([^/]+)(?:\/(.*))?$/.exec(path);
      if (access) {
        const asset = assets.get(access[1]);
        if (!asset) {
          json(response, {}, 404);
          return;
        }
        if (access[2] === "content") {
          await sendMedia(
            request,
            response,
            asset.bytes,
            asset.mime,
            asset.record.itemId,
          );
          return;
        }
        if (access[2] === "bundle") {
          const title = catalog.find((entry) => entry.id === asset.record.itemId);
          const context = includeBundleContext && title
            ? [title, ...catalog.filter((entry) => [title.seriesId, title.seasonId, title.albumId].includes(entry.id))]
            : [];
          json(response, {
            items: context,
            artwork: [
              {
                itemId: asset.record.itemId,
                type: "Primary",
                url:
                  "/api/catalog/items/" +
                  asset.record.itemId +
                  "/images/Primary",
              },
              ...context.filter((item) => item.id !== asset.record.itemId).flatMap((item) =>
                ["Primary", "Backdrop"].map((type) => ({
                  itemId: item.id,
                  type,
                  url: "/api/catalog/items/" + item.id + "/images/" + type,
                })),
              ),
            ],
            subtitles: subtitleMetadata.map((track) => ({
              ...track,
              url: "/api/offline/assets/" + access[1] + "/captions",
            })),
          });
          return;
        }
        if (access[2] === "captions") {
          response.writeHead(200, { "Content-Type": "text/vtt" });
          response.end(vtt);
          return;
        }
        json(response, assetResponse(asset.record));
        return;
      }
      if (/\/images\/(Primary|Backdrop)$/.test(path)) {
        const parts = path.split("/");
        const id = decodeURIComponent(parts.at(-3));
        const type = parts.at(-1);
        imageRequests.push({ id, type });
        response.writeHead(imageStatus(id, type), { "Content-Type": "image/jpeg" });
        response.end(artwork);
        return;
      }
      const detail = /^\/api\/catalog\/items\/([^/]+)\/detail$/.exec(path);
      if (detail) {
        const record = catalog.find((x) => x.id === detail[1]);
        if (!record) {
          json(response, {}, 404);
          return;
        }
        const section = url.searchParams.get("section");
        json(
          response,
          section === "episodes"
            ? { episodes: [episode], total: 1 }
            : section === "similar"
              ? { similar: [] }
              : section === "credits"
                ? { credits: { cast: [], crew: [] } }
                : {
                    item: record,
                    backgroundItem: record.type === "episode" ? series : record,
                    seasons: [season],
                  },
        );
        return;
      }
      if (/^\/api\/catalog\/items\/[^/]+$/.test(path)) {
        const record = catalog.find((x) => x.id === path.split("/").at(-1));
        catalogRequests.push(path.split("/").at(-1));
        json(response, record ?? {}, record ? 200 : 404);
        return;
      }
      if (path === "/api/catalog/music/albums/" + album.id) {
        json(response, { album, tracks: [track], relatedAlbums: [] });
        return;
      }
      if (path === "/api/catalog/home") {
        json(response, {
          latestItems: [series, film],
          continueWatching: [],
          items: [series, film],
        });
        return;
      }
      if (path === "/api/catalog/libraries" || path === "/api/catalog/views") {
        json(response, { libraries: [library], items: [library] });
        return;
      }
      if (path.startsWith("/api/catalog/libraries/")) {
        json(response, { items: [series, film], total: 2 });
        return;
      }
      if (path === "/api/catalog/search") {
        json(response, { items: [series, film], total: 2 });
        return;
      }
      json(response, {});
    } catch {
      if (!response.headersSent)
        json(response, { detail: "Fixture error" }, 500);
      else response.end();
    }
  });
  return { server, transfers, assetRequests, sync, catalogRequests, imageRequests };
}

if (require.main === module) {
  const folder = process.argv[2];
  const { server } = previewServer({
    video: readFileSync(join(folder, "caminandes.mp4")),
    artwork: readFileSync(join(folder, "caminandes.jpg")),
    audio: readFileSync(join(folder, "caminandes.m4a")),
    slow: true,
  });
  server.listen(
    Number(process.env.ZENSTREAM_PREVIEW_PORT || 37833),
    "127.0.0.1",
    () => {
      console.log(
        "ZenStream demo Orchestrator listening on 127.0.0.1:" +
          server.address().port,
      );
    },
  );
}

module.exports = { previewServer };
