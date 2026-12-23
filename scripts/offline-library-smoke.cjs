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
  const { server } = previewServer({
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
    OriginalTitle: "ラマ",
    UserData: { IsFavorite: true },
  });
  for (let n = 0; n < 100 && d.snapshot().entries[0]?.status !== "saved"; n++)
    await wait(150);
  console.log("saved", d.snapshot().entries[0]?.status);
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
      for (const path of ["/library", "/my-lists", "/search"]) {
        await page
          .locator('a[href="' + path + '"]:visible')
          .first()
          .click();
        await page.waitForURL("**" + path);
        console.log("route", path);
        if (path !== "/search")
          await page.getByText("Caminandes", { exact: true }).first().waitFor();
      }
      await page.locator("main input").fill("ラマ");
      await page.getByText("Llama Drama", { exact: true }).first().click();
      await page.locator('main a[href*="localPlay="]').first().click();
      await page.waitForFunction(() =>
        [...document.querySelectorAll("video")].some(
          (v) => v.currentTime > 0.3,
        ),
      );
      console.log("local video playing");
      await page.evaluate(async () => {
        const api = window.zenstreamDesktop;
        const { entries } = await api.snapshot();
        await api.action(entries[0].id, "remove");
      });
      await page.waitForFunction(
        () =>
          document.querySelector("main") &&
          !document.querySelector("main a[href*='localPlay=']") &&
          !document.querySelector("video"),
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
