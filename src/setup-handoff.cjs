// The interactive setup process returns these codes to the NSIS bootstrapper.
// NSIS reads the verified installation scope from the Windows registration.
const setupLaunchCodes = Object.freeze({ HKCU: 10, HKLM: 11 });

function setupExitCode(launch, scope) {
  if (!launch) return 0;
  if (!Object.hasOwn(setupLaunchCodes, scope)) throw new Error("Invalid Setup scope.");
  return setupLaunchCodes[scope];
}

module.exports = { setupExitCode, setupLaunchCodes };
