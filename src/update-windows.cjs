const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { basename, dirname, join, resolve } = require("node:path");
const { realpath, rm, writeFile } = require("node:fs/promises");
const { createHash } = require("node:crypto");
const { recoveryScript } = require("./update-integrity.cjs");

const exec = promisify(execFile);
const product = "6a5abe27-f987-57b2-955e-e222daa1475a";
const uninstall = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${product}`;
const runKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const recovery = "ZenStreamDesktopUpdateRecovery";
const utilities = join(process.env.SystemRoot || "C:\\Windows", "System32");
const windowsPowerShell = join(utilities, "WindowsPowerShell", "v1.0");

async function reg(...args) {
  const { stdout } = await exec(join(utilities, "reg.exe"), [...args, "/reg:64"], {
    windowsHide: true,
    timeout: 10000,
  });
  return stdout;
}

async function value(key, name) {
  const output = await reg("query", key, "/v", name);
  const match = output.match(new RegExp(`^\\s*${name}\\s+REG_SZ\\s+([^\\r\\n]+)`, "m"));
  if (!match) throw new Error("Unexpected Windows installation metadata.");
  return match[1].trim();
}

async function installedVersion(directory) {
  await validateInstallation(directory);
  return value(uninstall, "DisplayVersion");
}

async function validateInstallation(directory) {
  const registered = await value(`HKCU\\Software\\${product}`, "InstallLocation");
  // The application directory can be absent between the two journaled renames.
  const canonical = async (path) => join(await realpath(dirname(resolve(path))), basename(path)).toLowerCase();
  if ((await canonical(registered)) !== (await canonical(directory))) {
    throw new Error("The Windows registration points to another installation.");
  }
}

async function setVersion(version) {
  if (!/^\d+\.\d+\.\d+(?:-rc\.[1-9]\d*)?$/.test(version)) throw new Error("Invalid registered version.");
  await reg("add", uninstall, "/v", "DisplayVersion", "/t", "REG_SZ", "/d", version, "/f");
}

async function setupRegistrations() {
  const results = await Promise.all(["HKCU", "HKLM"].map(async (scope) => {
    try {
      const directory = await value(`${scope}\\Software\\${product}`, "InstallLocation");
      return { scope, directory };
    } catch (error) {
      if (error.code !== 1) throw error;
      return null;
    }
  }));
  return results.filter(Boolean);
}

function recoveryPath(id) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("Invalid recovery transaction.");
  if (!process.env.APPDATA) throw new Error("The Windows profile is unavailable.");
  // A short, exclusively created name keeps the verified Run command within
  // Windows' 260-character limit. The script contains the full runtime path.
  return join(process.env.APPDATA, `${id.slice(0, 8)}.ps1`);
}

function recoveryCommand(id, hash) {
  if (!/^[a-f0-9]{32}$/.test(id) || !/^[a-f0-9]{64}$/.test(hash)) {
    throw new Error("Invalid recovery verification.");
  }
  const path = `($env:APPDATA+'\\${id.slice(0, 8)}.ps1')`;
  const command = `"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -nop -ep Bypass -c "$env:PSModulePath=$PSHOME+'\\Modules';$p=${path};if((Get-FileHash -Li $p).Hash-eq'${hash}'){&$p}"`;
  if (command.length > 259) throw new Error("The recovery command is too long.");
  return command;
}

async function armRecovery(executable, id, digest) {
  if (!/^[a-f0-9]{32}$/.test(id) || /["'\r\n]/.test(executable)) {
    throw new Error("The update recovery path is invalid.");
  }
  const runtime = dirname(executable);
  const script = recoveryPath(id);
  // Windows PowerShell 5 reads scripts without a BOM using the system code page.
  const contents = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(await recoveryScript(runtime, digest))]);
  const hash = createHash("sha256").update(contents).digest("hex");
  const command = recoveryCommand(id, hash);
  // Windows limits a Run value command line to 260 characters.
  if (command.length > 259) throw new Error("The profile path is too long for Windows update recovery.");
  await writeFile(script, contents, { flag: "wx", mode: 0o600 });
  try {
    await reg("add", runKey, "/v", recovery, "/t", "REG_EXPAND_SZ", "/d", command, "/f");
  } catch (error) {
    await rm(script, { force: true }).catch(() => console.error("Desktop recovery script cleanup failed."));
    throw error;
  }
}

async function disarmRecovery(id) {
  await reg("delete", runKey, "/v", recovery, "/f");
  await rm(recoveryPath(id), { force: true });
}

async function verifyPublisher(reference, other) {
  const script = `
    $ErrorActionPreference = 'Stop'
    $reference = Get-AuthenticodeSignature -LiteralPath $env:ZENSTREAM_REFERENCE_EXE
    $other = Get-AuthenticodeSignature -LiteralPath $env:ZENSTREAM_PAYLOAD_EXE
    if ($reference.Status -ne 'Valid' -or $other.Status -ne 'Valid' -or
        $reference.SignerCertificate.Subject -ne $other.SignerCertificate.Subject) { exit 1 }
  `;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "psmodulepath"));
  await exec(join(windowsPowerShell, "powershell.exe"), [
    "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
  ], {
    env: {
      ...env,
      PSModulePath: join(windowsPowerShell, "Modules"),
      ZENSTREAM_REFERENCE_EXE: reference,
      ZENSTREAM_PAYLOAD_EXE: other,
    },
    windowsHide: true,
    timeout: 45000,
  }).catch(() => {
    throw Object.assign(new Error("Windows publisher verification failed."), { code: "PUBLISHER_INVALID" });
  });
}

function publisherPolicy(signedInstallation, descriptor) {
  if (typeof signedInstallation !== "boolean" || typeof descriptor.publisherRequired !== "boolean" ||
      (signedInstallation && !descriptor.publisherRequired)) {
    throw Object.assign(new Error("The update does not satisfy the installed publisher policy."), {
      code: "PUBLISHER_INVALID",
    });
  }
}

async function stopStartedApplication(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await exec(join(utilities, "taskkill.exe"), ["/pid", String(child.pid), "/t", "/f"], {
    windowsHide: true, timeout: 12000,
  });
}

module.exports = { installedVersion, validateInstallation, setVersion, setupRegistrations, armRecovery, disarmRecovery, recoveryCommand, verifyPublisher, publisherPolicy, stopStartedApplication };
