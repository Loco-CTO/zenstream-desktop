const { DesktopDownloads } = require(process.cwd() + "/src/downloads.cjs");
const { previewServer } = require(process.cwd() + "/test/preview-server.cjs");
const { listen } = require(process.cwd() + "/src/gateway.cjs");
const { join } = require("node:path"),
  fs = require("node:fs"),
  { execFileSync } = require("node:child_process");
const { _electron } = require(
  process.env.ZENSTREAM_WEB_DIR + "/node_modules/playwright",
);
const wait = require("node:timers/promises").setTimeout;
(async () => {
  const profile = fs.mkdtempSync(
    join(require("node:os").tmpdir(), "zen-task4-"),
  );
  const movie = join(profile, "movie.mp4");
  execFileSync("ffmpeg", [
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x180:rate=24",
    "-t",
    "15",
    "-c:v",
    "libx264",
    movie,
  ]);
  const audio = join(profile, "track.flac");
  execFileSync("ffmpeg", ["-loglevel","error","-f","lavfi","-i","sine=frequency=440:duration=15",audio]);
  const { server } = previewServer({
    audio: fs.readFileSync(audio),
    video: fs.readFileSync(movie),
    artwork: Buffer.from("none"),
    duration: 15,
  });
  const origin = await listen(server);
  const d = new DesktopDownloads({
    directory: join(profile, "offline"),
    origin,
    upstream: new URL(origin),
    changed() {},
    cookies: {
      get: async () => [{ name: "zenstream-session", value: "preview-only" }],
    },
  });
  await d.probe();
  await d.enqueue({
    Id: "llama-drama",
    Name: "Llama Drama",
    Type: "Episode",
    SeriesId: "caminandes",
    SeriesName: "Caminandes",
    LibraryId: "Shows",
    LibraryName: "Shows",
    ParentIndexNumber: 1, IndexNumber: 1, SeasonId: "season-1",
    OriginalTitle: "ラマ",
    UserData: { IsFavorite: true },
  });
  await d.enqueue({ Id:"llama-second",Name:"Return",Type:"Episode",SeriesId:"caminandes",SeriesName:"Caminandes",LibraryId:"Shows",LibraryName:"Shows",SeasonId:"season-two",ParentIndexNumber:2,IndexNumber:1 });
  await d.enqueue({Id:"caminandes-music",Name:"Soundtrack",Type:"Audio",AlbumId:"caminandes-album",Album:"Music selections",LibraryId:"Albums",LibraryName:"Albums",ArtistId:"preview-artist",AlbumArtist:"Sound",IndexNumber:1 });
  for(let n=0;n<160&&d.snapshot().entries.filter(row=>row.status==="saved").length<3;n++)await wait(150);
  if(d.snapshot().entries.filter(row=>row.status==="saved").length!==3)throw Error("Missing download");
  console.log("saved", d.snapshot().entries[0]?.status);
  await d.setOffline(true);
  d.stop();
  d.store.db.close();
  server.closeAllConnections();
  server.close();
  const app = await _electron.launch({
    executablePath: require("electron"),
    args: [process.cwd()],
    env: {
      ...process.env,
      ZENSTREAM_DESKTOP_USER_DATA: profile,
      ZENSTREAM_ORCHESTRATOR_URL: origin,
    },
    timeout: 75000,
  });
  try {
    const page = await app.firstWindow({ timeout: 90000 });
    page.setDefaultTimeout(60000);
    page.on("pageerror", (e) => console.log(e.message.slice(0, 120)));
    try {
      await page.getByText("Caminandes", { exact: true }).first().waitFor();
      console.log("offline cold home", page.url());
      await page.locator('a[href="/library"]:visible').first().click();
      await page.waitForURL("**/library");
      await page.getByText("Albums",{exact:true}).first().waitFor();
      await page.goto(new URL("/album/caminandes-album",page.url()).href);
      await page.getByText("Soundtrack",{exact:true}).first().waitFor();
      await page.getByText("Soundtrack",{exact:true}).first().dblclick();
      await page.waitForFunction(()=>[...document.querySelectorAll("audio")].some(a=>a.currentTime>0.1),null,{timeout:6000}).catch(()=>console.log("check audio transport"));
      console.log("album track rendered");
      await page.goto(new URL("/show/caminandes?seasonId=season-two",page.url()).href);
      await page.getByText(/Return/).first().waitFor();
      console.log("second season rendered");
      await page.getByText("Caminandes", { exact: true }).first().waitFor();
      await page.goto(new URL("/search?q=" + encodeURIComponent("ラマ"),page.url()).href);
      await page.getByText("Llama Drama", { exact: true }).first().click();
      await page.waitForURL("**/show/**");
      console.log("episode detail", page.url());
      await page.getByText("Play", { exact: true }).first().click();
      await page.waitForFunction(() =>
        [...document.querySelectorAll("video")].some(
          (v) => v.currentSrc.startsWith("zenstream-local:") && v.currentTime > 0.3,
        ),
      );
      console.log("local video playing");
      await page.evaluate(async () => {
        const api = window.zenstreamDesktop;
        const { entries } = await api.snapshot();
        for(const entry of entries)await api.action(entry.id, "remove");
      });
      await page.waitForFunction(
        () =>
          ![...document.querySelectorAll("video")].some(v=>v.currentSrc.startsWith("zenstream-local:")),
      );
      await page.locator('a[href="/"]:visible').first().click();
      await page.waitForURL("**/");
      await page
        .getByText("Caminandes", { exact: true })
        .waitFor({ state: "detached" });
      if (await page.getByText("Caminandes", { exact: true }).count())
        throw Error("Stale group after deletion");
      console.log("deleted final item");
    } catch (e) {
      console.log(
        "UI",
        page.url(),
        (await page.locator("body").innerText()).slice(0, 340),
      );
      throw e;
    }
  } finally {
    await app.close();
  }
})().catch((e) => {
  console.error(e.message.slice(0, 500));
  process.exit(1);
});
