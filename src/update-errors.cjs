const operations = new Set([
  "check", "download", "handoff", "validate-install-location", "verify-manifest",
  "verify-installer", "extract-application", "verify-payload", "verify-worker",
  "stage-application-binaries", "wait-for-desktop-exit", "replace-binaries",
  "verify-candidate", "verify-installed", "write-replacement-journal", "move-previous", "move-candidate",
  "start-replacement", "confirm-registration", "restore",
]);

// Only fixed categories and operating-system codes may leave the updater.
function updateFailure(operation, error) {
  const prior = error?.updateFailure;
  if (prior && operations.has(prior.operation) && ["manual", "space", "permissions", "integrity", "publisher", "network", "extraction", "startup", "registration", "replacement", "unexpected"].includes(prior.reason)) {
    return { operation: prior.operation, reason: prior.reason };
  }
  const op = operations.has(operation) ? operation : "handoff";
  const code = ["ENOSPC", "EACCES", "EPERM", "EBUSY", "ENOENT", "MANUAL_MIGRATION",
    "UPDATE_INTEGRITY", "PUBLISHER_INVALID", "UPDATE_NETWORK"]
    .includes(error?.code) ? error.code : undefined;
  let reason = "unexpected";
  if (code === "MANUAL_MIGRATION") reason = "manual";
  else if (code === "ENOSPC") reason = "space";
  else if (["EACCES", "EPERM", "EBUSY"].includes(code)) reason = "permissions";
  else if (code === "PUBLISHER_INVALID") reason = "publisher";
  else if (code === "UPDATE_INTEGRITY") reason = "integrity";
  else if (code === "UPDATE_NETWORK" || error?.name === "AbortError" || error instanceof TypeError && op === "check") reason = "network";
  else if (op.startsWith("verify-")) reason = "integrity";
  else if (op === "extract-application") reason = "extraction";
  else if (op === "start-replacement") reason = "startup";
  else if (op === "confirm-registration") reason = "registration";
  else if (["replace-binaries", "write-replacement-journal", "move-previous", "move-candidate", "restore"].includes(op)) reason = "replacement";
  return { operation: op, reason, ...(code ? { code } : {}) };
}

module.exports = { updateFailure };
