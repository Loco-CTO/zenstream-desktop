const { renameSync } = require("node:fs");
const { readFile, rename, rm, writeFile } = require("node:fs/promises");
const { serverUrl } = require("./gateway.cjs");

function profile(address, name) {
  const url = serverUrl(address);
  return {
    address: url.href,
    name: (typeof name === "string" && name.trim().slice(0, 80)) || url.host,
  };
}

// The active address is first. Read the original single-address file in place
// so upgrading retains the same partition and offline catalog.
async function serverProfiles(file, upstream) {
  let entries;
  try {
    const raw = (await readFile(file, "utf8")).trim();
    entries = raw.startsWith("[")
      ? JSON.parse(raw).map(({ address, name }) => profile(address, name))
      : [profile(raw)];
  } catch (error) {
    if (
      error.code !== "ENOENT" &&
      !(error instanceof SyntaxError) &&
      error.code !== "ERR_INVALID_URL"
    )
      throw error;
    entries = [];
  }
  if (upstream && !entries.some((entry) => entry.address === upstream.href))
    entries.unshift(profile(upstream.href));
  return entries;
}

async function readServerAddress(file) {
  const [active] = await serverProfiles(file);
  return active ? serverUrl(active.address) : null;
}

async function writePendingProfiles(file, entries) {
  const pending = file + ".pending";
  await writeFile(pending, JSON.stringify(entries), { mode: 0o600 });
  return pending;
}

async function writeProfiles(file, entries) {
  await rename(await writePendingProfiles(file, entries), file);
}

async function profilesWithSelection(file, address, name, upstream) {
  const entries = await serverProfiles(file, upstream);
  const existing = entries.find((entry) => entry.address === address.href);
  return [
    profile(address.href, name ?? existing?.name),
    ...entries.filter((entry) => entry.address !== address.href),
  ];
}

async function saveServerAddress(file, address, name, upstream) {
  await writeProfiles(file, await profilesWithSelection(file, address, name, upstream));
}

async function stageServerAddress(file, address, name, upstream) {
  const entries = await profilesWithSelection(file, address, name, upstream);
  const pending = await writePendingProfiles(file, entries);
  return {
    commit: () => renameSync(pending, file),
    discard: () => rm(pending, { force: true }),
  };
}

// Removing a shortcut deliberately leaves the account session and media intact.
async function forgetServer(file, value, upstream) {
  if (!upstream || upstream.href === value)
    throw new Error("Switch to another server first.");
  const entries = await serverProfiles(file, upstream);
  await writeProfiles(
    file,
    entries.filter((entry) => entry.address !== value),
  );
}

async function resolveServerAddress(file, value) {
  // Previously validated profiles can open downloaded media without a network.
  const entries = await serverProfiles(file);
  if (entries.some((entry) => entry.address === value)) return serverUrl(value);
  return checkServerAddress(value);
}

async function checkServerAddress(value) {
  if (typeof value !== "string" || !value.trim())
    throw new Error("Enter your server address.");
  let address;
  try {
    if (value.length > 2048 || !/^https?:\/\//i.test(value.trim()))
      throw new Error();
    address = serverUrl(value.trim());
  } catch {
    throw new Error("Enter a full address starting with http:// or https://.");
  }

  const config = new URL(address.href);
  config.pathname = config.pathname.replace(/\/+$/, "") + "/api/config";
  let response;
  try {
    response = await fetch(config, {
      signal: AbortSignal.timeout(6000),
      redirect: "manual",
      headers: { Accept: "application/json" },
    });
  } catch (error) {
    if (/CERT|SSL/.test(error.cause?.code ?? "")) {
      throw new Error("The server’s HTTPS certificate could not be verified.");
    }
    throw new Error(
      "Couldn’t reach the server. Check the address and try again.",
    );
  }
  if (
    !response.ok ||
    !response.headers.get("content-type")?.includes("application/json")
  ) {
    await response.body?.cancel();
    throw new Error(
      "This address didn’t return ZenStream server information. Check that it points to Orchestrator.",
    );
  }
  let data;
  try {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let document = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        document += decoder.decode(value, { stream: true });
        if (document.length > 65_536) throw new Error("Response too large");
      }
      data = JSON.parse(document + decoder.decode());
    } finally {
      await reader.cancel().catch(() => {});
    }
  } catch {
    throw new Error(
      "Couldn’t read the server information. Check the address and try again.",
    );
  }
  if (data?.apiVersion !== 2 || data.catalog !== true) {
    throw new Error(
      "This server doesn’t have the ZenStream catalog API that Desktop needs.",
    );
  }
  return address;
}

module.exports = {
  checkServerAddress,
  readServerAddress,
  saveServerAddress,
  stageServerAddress,
  serverProfiles,
  resolveServerAddress,
  forgetServer,
};
