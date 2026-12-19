// Always compile from the selected Web source before invoking electron-builder.
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { selectBuild } = require("../src/renderer-build.cjs");

const desktop = path.resolve(__dirname, "..");
const web = path.resolve(
  process.env.ZENSTREAM_WEB_DIR || path.join(desktop, "..", "zenstream"),
);
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const sha = (cwd) => git(cwd, "rev-parse", "HEAD");
const run = (cwd, script, args, env) =>
  execFileSync(process.execPath, [script, ...args], {
    cwd,
    stdio: "inherit",
    env,
  });
const expected =
  process.env.ZENSTREAM_WEB_SHA ||
  git(web, "ls-remote", "--exit-code", "origin", "refs/heads/main").split(
    /\s/,
  )[0];
const pkg = require(path.join(web, "package.json"));
const webVersion = process.env.WEB_TAG?.slice(1) || pkg.version;
if (webVersion !== pkg.version && webVersion.split("-")[0] !== pkg.version)
  throw Error("Web tag and source version disagree");
const info = selectBuild({
  webSha: sha(web),
  expected,
  webVersion,
  desktopSha: sha(desktop),
  desktopVersion: process.env.DESKTOP_VERSION || webVersion,
});
if (
  pkg.name !== "zenstream" ||
  !fs.existsSync(path.join(web, "lib/desktop-downloads.ts"))
)
  throw Error("Select a ZenStream Web checkout with Desktop integration.");
for (const dir of [web, desktop]) {
  if (git(dir, "status", "--porcelain", "--untracked-files=normal"))
    throw Error("Package from a clean checkout: " + dir);
}
console.log("Building", info);
const declarations = path.join(web, "next-env.d.ts");
const before = fs.readFileSync(declarations, "utf8");
const buildEnv = { ...process.env };
for (const key of [
  "WIN_CSC_LINK",
  "WIN_CSC_KEY_PASSWORD",
  "CSC_LINK",
  "CSC_KEY_PASSWORD",
])
  delete buildEnv[key];
run(web, "scripts/generate-service-worker.mjs", [], buildEnv);
try {
  run(web, "node_modules/next/dist/bin/next", ["build"], {
    ...buildEnv,
    ZENSTREAM_DESKTOP: "1",
  });
} finally {
  const generated = fs.readFileSync(declarations, "utf8");
  if (
    generated !== before &&
    generated.replaceAll("\r", "") ===
      before.replaceAll("\r", "").replaceAll(".next/dev/types/", ".next/types/")
  )
    fs.writeFileSync(declarations, before);
}
if (git(web, "status", "--porcelain"))
  throw Error("Web source changed during build");
if (sha(web) !== info.webSha || sha(desktop) !== info.desktopSha)
  throw Error("Source revision changed during build.");
run(
  desktop,
  "node_modules/electron-builder/out/cli/cli.js",
  [
    "--config",
    "electron-builder.cjs",
    "--win",
    "--x64",
    "--publish",
    "never",
    ...(process.argv.includes("--dir") ? ["--dir"] : []),
  ],
  {
    ...process.env,
    ZENSTREAM_WEB_DIR: web,
    ZENSTREAM_BUILD_INFO: JSON.stringify(info),
  },
);
