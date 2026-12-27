const { randomUUID } = require("node:crypto");
const { link, mkdir, readFile, rm, writeFile } = require("node:fs/promises");
const { dirname, join } = require("node:path");

const ownershipFile = (profile) => join(profile, "updates", "active");

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; throw error; }
}

async function owner(file) {
  return readFile(file, "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

async function release(file, id) {
  if ((await owner(file)) === id) await rm(file, { force: true });
}

async function reserve(file, id) {
  await mkdir(dirname(file), { recursive: true });
  const incoming = `${file}.${randomUUID()}`;
  await writeFile(incoming, id, { flag: "wx", flush: true });
  try {
    await link(incoming, file);
  } finally {
    await rm(incoming, { force: true });
  }
}

function setupOwner(id) {
  const match = /^setup-([1-9]\d{0,8})$/.exec(id ?? "");
  return match ? Number(match[1]) : null;
}

module.exports = { ownershipFile, owner, reserve, release, setupOwner, alive };
