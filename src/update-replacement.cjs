const { randomUUID } = require("node:crypto");
const { open, lstat, readFile, realpath, rename, unlink } = require("node:fs/promises");
const { basename, dirname, isAbsolute, join, relative, sep } = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");

// Windows may briefly retain executable handles after Desktop exits.
async function renameDirectory(from, to, { move = rename, delay = wait, retry = process.platform === "win32" } = {}) {
  for (let attempt = 0; ; attempt++) {
    try { return await move(from, to); }
    catch (error) {
      if (!retry || attempt >= 39 || !["EACCES", "EPERM", "EBUSY"].includes(error.code)) throw error;
      await delay(250);
    }
  }
}

function inside(parent, child) {
  const part = relative(parent, child);
  return part === "" || (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`));
}

function missing(error) {
  if (error?.code === "ENOENT") return null;
  throw error;
}

async function directory(path) {
  const metadata = await lstat(path).catch(missing);
  if (metadata && (!metadata.isDirectory() || metadata.isSymbolicLink())) {
    throw new Error("The application path must be an ordinary directory.");
  }
  return Boolean(metadata);
}

async function writeRecord(path, value) {
  const pending = `${path}.${randomUUID()}.pending`;
  const file = await open(pending, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(value));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(pending, path);
  } finally {
    await unlink(pending).catch(missing);
  }
}

// All renames stay on the installation volume. The previous tree is retained
// until the caller has checked the new application and committed its Windows registration.
async function replacement({ installation, transaction, id, protectedPaths, onStep = () => {} }) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("Invalid update transaction ID.");
  const parent = await realpath(dirname(installation));
  const installed = join(parent, basename(installation));
  const record = join(await realpath(transaction), "replacement.json");
  const prefix = join(parent, `${basename(installed)}.update-${id}`);
  const candidate = `${prefix}.candidate`;
  const backup = `${prefix}.previous`;
  const rejected = `${prefix}.rejected`;
  for (const path of [dirname(record), ...protectedPaths]) {
    // Resolve existing aliases and junctions. Missing paths must be validated by
    // the caller before being admitted as protected storage.
    if (inside(installed, await realpath(path))) {
      throw new Error("ZenStream data is stored within the installed application.");
    }
  }

  const read = async () => {
    const bytes = await readFile(record, "utf8").catch(missing);
    if (!bytes) return null;
    const saved = JSON.parse(bytes);
    if (saved.id !== id || saved.installed !== installed ||
        !["replacing", "verifying", "restoring", "restored", "verified"].includes(saved.phase)) {
      throw new Error("The update replacement journal is invalid.");
    }
    return saved.phase;
  };
  const save = (phase) => writeRecord(record, { id, installed, phase });

  async function replace() {
    if ((await read()) || !(await directory(installed)) ||
        !(await directory(candidate)) || (await directory(backup)) ||
        (await directory(rejected))) {
      throw new Error("The update directories are no longer ready for replacement.");
    }
    onStep("write-replacement-journal");
    await save("replacing");
    onStep("move-previous");
    await renameDirectory(installed, backup);
    onStep("move-candidate");
    await renameDirectory(candidate, installed);
    onStep("write-replacement-journal");
    await save("verifying");
  }

  async function restore() {
    const phase = await read();
    if (!phase || phase === "restored" || phase === "verified") return false;
    await save("restoring");
    if (await directory(backup)) {
      if (await directory(installed)) {
        if (await directory(rejected)) throw new Error("The recovery destination already exists.");
        await renameDirectory(installed, rejected);
      }
      await renameDirectory(backup, installed);
    }
    if (!(await directory(installed))) throw new Error("The previous application is unavailable.");
    await save("restored");
    return true;
  }

  async function confirm() {
    if ((await read()) !== "verifying" || !(await directory(installed)) ||
        !(await directory(backup))) {
      throw new Error("There is no installed update awaiting verification.");
    }
    await save("verified");
  }

  return { candidate, backup, phase: read, replace, restore, confirm };
}

module.exports = { replacement, writeRecord, renameDirectory };
