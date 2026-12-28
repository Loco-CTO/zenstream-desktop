const { spawn } = require("node:child_process");
const { writeFile } = require("node:fs/promises");
const { dirname, join } = require("node:path");

async function extractInstaller(installer) {
  const marker = join(dirname(installer), ".zenstream-update-staging");
  await writeFile(marker, "", { flag: "wx" });
  const child = spawn(installer, ["--zenstream-extract-update"], {
    cwd: dirname(installer), stdio: "ignore", windowsHide: true,
  });
  const timeout = setTimeout(() => child.kill(), 180000);
  try {
    await new Promise((done, fail) => {
      child.once("error", fail);
      child.once("exit", (code) => code === 0 ? done() :
        fail(new Error("Update extraction failed.")));
    });
  } finally {
    clearTimeout(timeout);
  }
  return join(dirname(installer), "app-payload");
}

module.exports = { extractInstaller };
