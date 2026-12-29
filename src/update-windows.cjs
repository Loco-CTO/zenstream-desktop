const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { basename, dirname, join, resolve } = require("node:path");
const { realpath } = require("node:fs/promises");

const exec = promisify(execFile);
const product = "6a5abe27-f987-57b2-955e-e222daa1475a";
const uninstall = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${product}`;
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

module.exports = { installedVersion, validateInstallation, setVersion, setupRegistrations, verifyPublisher, publisherPolicy, stopStartedApplication };
