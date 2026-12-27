const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { join } = require("node:path");
const { realpath } = require("node:fs/promises");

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
  const registered = await value(`HKCU\\Software\\${product}`, "InstallLocation");
  if ((await realpath(registered)).toLowerCase() !== (await realpath(directory)).toLowerCase()) {
    throw new Error("The Windows registration points to another installation.");
  }
  return value(uninstall, "DisplayVersion");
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

async function armRecovery(executable, id) {
  if (/["\r\n]/.test(executable)) {
    throw new Error("The update recovery path is invalid.");
  }
  const command = `"${executable}" --zenstream-update-worker=${id}`;
  // Windows limits a Run value command line to 260 characters.
  if (command.length > 259) throw new Error("The profile path is too long for Windows update recovery.");
  await reg("add", runKey, "/v", recovery, "/t", "REG_SZ", "/d", command, "/f");
}

async function disarmRecovery() {
  await reg("delete", runKey, "/v", recovery, "/f");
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
  });
}

async function stopStartedApplication(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await exec(join(utilities, "taskkill.exe"), ["/pid", String(child.pid), "/t", "/f"], {
    windowsHide: true, timeout: 12000,
  });
}

module.exports = { installedVersion, setVersion, setupRegistrations, armRecovery, disarmRecovery, verifyPublisher, stopStartedApplication };
