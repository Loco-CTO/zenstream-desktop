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

async function showWindow(current, previous, url, beforeShow) {
  if (previous?.isDestroyed()) throw new Error("The setup window was closed.");
  if (previous) await loadForHandover(current, previous, url);
  else await current.loadURL(url);
  await beforeShow?.();
  if (previous?.isDestroyed()) throw new Error("The setup window was closed.");
  if (previous?.isMaximized()) current.maximize();
  current.show();
  previous?.destroy();
}

module.exports = { showWindow };
