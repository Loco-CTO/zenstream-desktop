const { createHash } = require("node:crypto");
const fs = process.versions.electron ? require("original-fs") : require("node:fs");
const { createReadStream } = fs;
const { copyFile, lstat, mkdir, readdir } = fs.promises;
const { join } = require("node:path");

const runtimeFile = /^(?:[\w-]+\.(?:dll|pak|bin|dat)|vk_swiftshader_icd\.json)$/i;
const digestPattern = /^[a-f0-9]{128}$/;

// Paths and file hashes are included in the digest, so renames, additions,
// omissions and changes all invalidate the signed tree. Never follow links.
async function treeFiles(root, include = () => true) {
  const files = [];
  const seen = new Set();
  async function visit(parts) {
    const location = join(root, ...parts);
    const metadata = await lstat(location);
    if (metadata.isSymbolicLink()) throw new Error("Update links are not supported.");
    if (metadata.isDirectory()) {
      for (const name of await readdir(location)) {
        const next = [...parts, name];
        if (include(next.join("/"))) await visit(next);
      }
    } else if (metadata.isFile() && parts.length) {
      const name = parts.join("/");
      const folded = name.toLowerCase();
      if (seen.has(folded)) throw new Error("Update contains ambiguous paths.");
      seen.add(folded);
      files.push({ name, path: location, size: metadata.size });
    } else {
      throw new Error("Update contains an unsupported file.");
    }
  }
  await visit([]);
  return files;
}

async function treeEntries(files) {
  const sorted = [...files].sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
  const entries = new Array(sorted.length);
  let next = 0;
  let failure;
  async function readFiles() {
    while (!failure) {
      const index = next++;
      if (index >= sorted.length) return;
      const file = sorted[index];
      try {
        const hash = createHash("sha512");
        let size = 0;
        for await (const chunk of createReadStream(file.path)) {
          size += chunk.length;
          hash.update(chunk);
        }
        if (size !== file.size) throw new Error("Update changed while being verified.");
        entries[index] = [file.name, size, hash.digest("hex")];
      } catch (error) { failure = error; }
    }
  }
  // Bound concurrent reads to avoid exhausting Windows handles. Keep entries in
  // path order so parallel I/O does not change the signed digest format.
  await Promise.all(Array.from({ length: Math.min(12, sorted.length) }, readFiles));
  if (failure) throw failure;
  return entries;
}

function entriesDigest(entries) {
  const hash = createHash("sha512");
  for (const entry of entries) hash.update(JSON.stringify(entry) + "\n");
  return hash.digest("hex");
}

async function treeDigest(files) {
  return entriesDigest(await treeEntries(files));
}

async function payloadDigest(root) {
  const files = await treeFiles(root);
  if (!files.length) throw new Error("The update payload is empty.");
  return treeDigest(files);
}

function runtimeInclude(name) {
  const parts = name.split("/");
  if (parts.length === 1) return ["locales", "resources"].includes(name) ||
    runtimeFile.test(name) || name === "ZenStream.exe";
  if (parts[0] === "locales") return true;
  if (parts[0] !== "resources") return false;
  return parts[1] === "update-ui" || (parts.length === 2 && parts[1] === "app.asar");
}

async function runtimeFiles(payload) {
  const files = await treeFiles(payload, runtimeInclude);
  if (!files.some((file) => file.name === "ZenStream.exe") ||
      !files.some((file) => file.name === "resources/app.asar") ||
      !files.some((file) => file.name === "resources/update-ui/index.html")) {
    throw new Error("The update runtime is incomplete.");
  }
  return files.map((file) => ({ ...file, name: file.name === "ZenStream.exe" ? "Updater.exe" : file.name }));
}

async function workerDigest(payload) {
  return treeDigest(await runtimeFiles(payload));
}

async function copyWorker(payload, destination) {
  const files = await runtimeFiles(payload);
  await mkdir(destination);
  const { dirname } = require("node:path");
  for (const file of files) {
    const target = join(destination, ...file.name.split("/"));
    await mkdir(dirname(target), { recursive: true });
    await copyFile(file.path, target);
  }
}

async function verifyTree(root, expected) {
  if (!digestPattern.test(expected ?? "") || await payloadDigest(root) !== expected) {
    throw Object.assign(new Error("Update file integrity verification failed."), { code: "UPDATE_INTEGRITY" });
  }
}

// The Run entry checks the script hash before executing it. The script checks
// every worker file before starting Electron, including its DLLs and app.asar.
async function recoveryScript(root, expected) {
  const entries = await treeEntries(await treeFiles(root));
  if (!digestPattern.test(expected ?? "") || entriesDigest(entries) !== expected) {
    throw new Error("Update worker integrity verification failed.");
  }
  const inventory = Buffer.from(JSON.stringify(entries)).toString("base64");
  const id = require("node:path").basename(require("node:path").dirname(root));
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("Invalid recovery transaction.");
  const escaped = root.replaceAll("'", "''");
  return `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$env:PSModulePath = $PSHOME + '\\Modules'
$root = '${escaped}'
$entries = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${inventory}')) | ConvertFrom-Json
$expected = @{}
foreach ($entry in $entries) { $expected[$entry[0]] = $entry }
$pending = [Collections.Generic.Stack[string]]::new()
$pending.Push('')
$count = 0
while ($pending.Count) {
  $prefix = $pending.Pop()
  $dir = if ($prefix) { Join-Path $root $prefix } else { $root }
  foreach ($item in Get-ChildItem -LiteralPath $dir -Force) {
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Recovery runtime contains a link.' }
    $name = if ($prefix) { $prefix + '/' + $item.Name } else { $item.Name }
    if ($item.PSIsContainer) { $pending.Push($name); continue }
    $entry = $expected[$name]
    if (!$entry -or $item.Length -ne $entry[1] -or (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA512).Hash -ne $entry[2]) { throw 'Recovery runtime verification failed.' }
    $count++
  }
}
if ($count -ne $entries.Count) { throw 'Recovery runtime is incomplete.' }
Start-Process -FilePath (Join-Path $root 'Updater.exe') -WorkingDirectory $root -ArgumentList '--zenstream-update-worker=${id}'
`;
}

module.exports = { payloadDigest, workerDigest, copyWorker, verifyTree, recoveryScript, treeFiles, treeDigest };
