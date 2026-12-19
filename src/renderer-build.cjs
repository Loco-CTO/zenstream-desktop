function selectBuild({
  webSha,
  expected,
  webVersion,
  desktopSha,
  desktopVersion,
}) {
  const version = /^\d+\.\d+\.\d+(?:-rc\.[1-9]\d*)?$/;
  if (!/^[a-f0-9]{40}$/.test(webSha) || expected !== webSha)
    throw Error(
      "Web checkout differs from the requested revision. Update the checkout or pin ZENSTREAM_WEB_SHA.",
    );
  if (
    ![webVersion, desktopVersion].every((v) => version.test(v)) ||
    webVersion.split(".").slice(0, 2).join(".") !==
      desktopVersion.split(".").slice(0, 2).join(".") ||
    webVersion.includes("-") !== desktopVersion.includes("-")
  )
    throw Error("Use matching Web and Desktop release lines and channels.");
  return {
    webSha,
    webVersion,
    desktopSha,
    desktopVersion,
    channel: webVersion.includes("-") ? "preview" : "stable",
  };
}
module.exports = { selectBuild };
