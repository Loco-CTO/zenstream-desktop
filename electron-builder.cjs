const fs = require("node:fs");
const path = require("node:path");
const { version } = require("./package.json");

const line = version.split(".").slice(0, 2).join(".");
const publisher = process.env.ZENSTREAM_WINDOWS_PUBLISHER?.trim();
const signed = !!publisher;
if (!process.env.ZENSTREAM_WEB_DIR) throw new Error("Set ZENSTREAM_WEB_DIR to the built Web checkout");
const web = path.resolve(process.env.ZENSTREAM_WEB_DIR);
const standalone = path.join(web, ".next", "standalone");
for (const asset of [".next/standalone/server.js", ".next/static", "public/icon.png"]) {
  fs.accessSync(path.join(web, asset));
}

// NSIS does not preserve pnpm links. Hoist the actual traced packages and
// reject conflicting versions rather than silently shipping a broken graph.
function bundleWeb({ appOutDir }) {
  const target = path.join(appOutDir, "resources", "web");
  const modules = path.join(standalone, "node_modules");
  const store = path.join(modules, ".pnpm");
  const copy = (from, to) => fs.cpSync(from, to, {
    recursive: true,
    filter: (file) => file !== store && !path.basename(file).startsWith(".env") &&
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
        if (fs.existsSync(dest)) throw new Error("Duplicate standalone package: " + dest);
        copy(source, dest);
      }
    }
    for (const entry of fs.readdirSync(store)) {
      const folder = path.join(store, entry, "node_modules");
      if (fs.existsSync(folder)) hoist(folder);
    }
  }
  for (const asset of ["public", ".next/static"]) copy(path.join(web, asset), path.join(target, asset));
}

module.exports = {
  appId: "space.amai.zenstream.desktop",
  productName: "ZenStream",
  files: ["src/**/*", "package.json", "LICENSE"],
  afterPack: bundleWeb,
  extraMetadata: { signedUpdates: signed },
  forceCodeSigning: signed,
  win: {
    target: "nsis",
    icon: path.join(web, "public", "icon.png"),
    ...(signed && { publisherName: publisher }),
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    deleteAppDataOnUninstall: false,
    artifactName: "ZenStream-Setup-${version}-${arch}.exe",
  },
  publish: {
    provider: "generic",
    url: "https://github.com/Loco-CTO/zenstream-desktop/releases/download/windows-" + line + "/",
    useMultipleRangeRequest: false,
  },
};
