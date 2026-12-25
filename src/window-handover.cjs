async function loadForHandover(window, previous, url) {
  const contents = window.webContents;
  const painted = Promise.withResolvers();
  const failed = Promise.withResolvers();
  const ready = () => painted.resolve();
  const unavailable = () =>
    failed.reject(new Error("The ZenStream window could not open. Try again."));
  const cancelled = () =>
    failed.reject(new Error("The setup window was closed."));
  const timeout = setTimeout(
    () =>
      failed.reject(new Error("ZenStream took too long to open. Try again.")),
    30000,
  );
  window.once("ready-to-show", ready);
  window.once("closed", unavailable);
  contents.once("render-process-gone", unavailable);
  previous.once("closed", cancelled);
  try {
    await Promise.race([
      Promise.all([
        window.loadURL(url).catch((error) => {
          throw new Error("Could not load ZenStream. Try connecting again.", {
            cause: error,
          });
        }),
        painted.promise,
      ]),
      failed.promise,
    ]);
  } finally {
    clearTimeout(timeout);
    window.removeListener("ready-to-show", ready);
    window.removeListener("closed", unavailable);
    contents.removeListener("render-process-gone", unavailable);
    previous.removeListener("closed", cancelled);
  }
}

async function showWindow(current, previous, url, stageSelection) {
  if (previous?.isDestroyed()) throw new Error("The setup window was closed.");
  if (previous) await loadForHandover(current, previous, url);
  else await current.loadURL(url);
  const selection = await stageSelection?.();
  let committed = false;
  try {
    if (previous?.isDestroyed())
      throw new Error("The setup window was closed.");
    if (current.isDestroyed() || current.webContents.isCrashed())
      throw new Error("The ZenStream window could not open. Try again.");
    // The prepared rename and the window reveal share one main-process turn.
    selection?.commit();
    committed = true;
    if (previous?.isMaximized()) current.maximize();
    current.show();
    previous?.destroy();
  } finally {
    if (!committed) await selection?.discard().catch(() => {});
  }
}

module.exports = { showWindow };
