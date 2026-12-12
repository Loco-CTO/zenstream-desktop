const { readFile, rename, writeFile } = require("node:fs/promises");
const { serverUrl } = require("./gateway.cjs");

async function readServerAddress(file) {
  try {
    return serverUrl((await readFile(file, "utf8")).trim());
  } catch {
    return null;
  }
}

async function saveServerAddress(file, address) {
  await writeFile(file + ".pending", address.href);
  await rename(file + ".pending", file);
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

module.exports = { checkServerAddress, readServerAddress, saveServerAddress };
