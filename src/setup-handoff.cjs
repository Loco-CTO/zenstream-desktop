const { spawn } = require("node:child_process");
const { dirname } = require("node:path");

async function installWithEngine(engine, scope, directory) {
  await new Promise((done, fail) => {
    // NSIS requires an unquoted /D argument at the end, including when it contains spaces.
    const child = spawn(engine, ["/S", scope === "HKLM" ? "/allusers" : "/currentuser", `/D=${directory}`], {
      cwd: dirname(engine), windowsVerbatimArguments: true, stdio: "ignore", windowsHide: true,
    });
    child.once("error", fail);
    child.once("exit", (code) => code === 0 ? done() : fail(new Error("Windows installation failed.")));
  });
}

// The interactive setup process returns these codes to the NSIS bootstrapper.
// NSIS reads the verified installation scope from the Windows registration.
const setupLaunchCodes = Object.freeze({ HKCU: 10, HKLM: 11 });

function setupExitCode(launch, scope) {
  if (!launch) return 0;
  if (!Object.hasOwn(setupLaunchCodes, scope)) throw new Error("Invalid Setup scope.");
  return setupLaunchCodes[scope];
}

module.exports = { installWithEngine, setupExitCode, setupLaunchCodes };
