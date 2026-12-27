const fs = require("node:fs");
const path = require("node:path");
const build = JSON.parse(process.env.ZENSTREAM_BUILD_INFO);

const publisher = process.env.ZENSTREAM_WINDOWS_PUBLISHER?.trim();
const signed = !!publisher;
if (!process.env.ZENSTREAM_WEB_DIR)
  throw new Error("Set ZENSTREAM_WEB_DIR to the built Web checkout");
const web = path.resolve(process.env.ZENSTREAM_WEB_DIR);
const standalone = path.join(web, ".next", "standalone");
for (const asset of [
  ".next/standalone/server.js",
  ".next/static",
  "public/icon.png",
]) {
  fs.accessSync(path.join(web, asset));
}

function bundleUpdateInterface(resources) {
  const target = path.join(resources, "update-ui");
  const staticDirectory = path.join(web, ".next", "static");
  const chunks = path.join(staticDirectory, "chunks");
  fs.mkdirSync(path.join(target, "media"), { recursive: true });
  for (const file of ["index.html", "window.css", "window.js"]) {
    fs.copyFileSync(path.join(__dirname, "src", "update-ui", file), path.join(target, file));
  }
  fs.copyFileSync(path.join(web, "public", "icon.png"), path.join(target, "icon.png"));
  const source = fs.readFileSync(path.join(web, "app", "globals.css"), "utf8");
  const tokens = source.match(/^:root\s*\{[^}]+\}/m)?.[0];
  const fontRules = new Set();
  for (const file of fs.readdirSync(chunks).filter((name) => name.endsWith(".css"))) {
    const css = fs.readFileSync(path.join(chunks, file), "utf8");
    for (const rule of css.matchAll(/@font-face\{font-family:Noto Sans;[^}]+\}/g)) {
      const font = rule[0].match(/\.\.\/media\/([\w.-]+\.woff2)/)?.[1];
      if (!font) continue;
      fs.copyFileSync(path.join(staticDirectory, "media", font), path.join(target, "media", font));
      fontRules.add(rule[0].replace("../media/", "media/"));
    }
  }
  if (!tokens || !fontRules.size) throw new Error("The Web update theme could not be bundled.");
  fs.writeFileSync(path.join(target, "theme.css"), `${tokens}\n${[...fontRules].join("\n")}\n`);
}

// NSIS does not preserve pnpm links. Hoist the actual traced packages and
// reject conflicting versions rather than silently shipping a broken graph.
function bundleWeb({ appOutDir }) {
  const target = path.join(appOutDir, "resources", "web");
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(
    path.join(appOutDir, "resources", "renderer-build.json"),
    JSON.stringify(build, null, 2),
  );
  const modules = path.join(standalone, "node_modules");
  const store = path.join(modules, ".pnpm");
  const copy = (from, to) =>
    fs.cpSync(from, to, {
      recursive: true,
      filter: (file) =>
        file !== store &&
        !path.basename(file).startsWith(".env") &&
        !fs.lstatSync(file).isSymbolicLink(),
    });
  copy(standalone, target);
  if (fs.existsSync(store)) {
    function hoist(folder, scope = "") {
      for (const dir of fs.readdirSync(folder, { withFileTypes: true })) {
        if (!dir.isDirectory()) continue;
        const source = path.join(folder, dir.name);
        if (dir.name.startsWith("@")) {
          hoist(source, dir.name);
          continue;
        }
        const dest = path.join(target, "node_modules", scope, dir.name);
        if (fs.existsSync(dest))
          throw new Error("Duplicate standalone package: " + dest);
        copy(source, dest);
      }
    }
    for (const entry of fs.readdirSync(store)) {
      const folder = path.join(store, entry, "node_modules");
      if (fs.existsSync(folder)) hoist(folder);
    }
  }
  for (const asset of ["public", ".next/static"])
    copy(path.join(web, asset), path.join(target, asset));
  bundleUpdateInterface(path.join(appOutDir, "resources"));
}

module.exports = {
  appId: "space.amai.zenstream.desktop",
  productName: "ZenStream",
  files: ["src/**/*", "package.json", "LICENSE"],
  asarUnpack: ["node_modules/@koromix/koffi-win32-*/**/*.node"],
  afterPack: bundleWeb,
  extraMetadata: {
    version: build.desktopVersion,
    rendererBuild: build,
    signedUpdates: signed && build.channel === "stable",
    signedSetup: signed,
  },
  forceCodeSigning: signed,
  win: {
    target: "nsis",
    icon: path.join(web, "public", "icon.png"),
    ...(signed && { signtoolOptions: { publisherName: [publisher] } }),
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    deleteAppDataOnUninstall: false,
    include: path.join(__dirname, "assets", "setup.nsh"),
    artifactName: "ZenStream-Setup-${version}-${arch}.exe",
  },
  publish: {
    provider: "generic",
    url: "https://github.com/Loco-CTO/zenstream-desktop/releases/latest/download/",
    useMultipleRangeRequest: false,
  },
};
