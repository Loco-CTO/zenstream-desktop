const SIX_HOURS = 6 * 60 * 60 * 1000;

function isNewerPatch(current, candidate) {
  const parse = (v) => /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(v);
  const a = parse(current);
  const b = parse(candidate);
  return !!(a && b && a[1] === b[1] && a[2] === b[2] && Number(b[3]) > Number(a[3]));
}

function watchUpdates(app, updater, { startup = true } = {}) {
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = true;
  updater.allowDowngrade = false;
  updater.allowPrerelease = false;
  let pending = false;
  let downloaded = false;
  const warn = (error) => console.warn('Windows update failed:', error.message);
  updater.on('error', warn);
  async function check() {
    if (pending || downloaded) return;
    pending = true;
    try {
      const result = await updater.checkForUpdates();
      if (result?.isUpdateAvailable && isNewerPatch(app.getVersion(), result.updateInfo.version)) {
        await updater.downloadUpdate();
        downloaded = true;
      }
    } catch (error) {
      warn(error);
    } finally {
      pending = false;
    }
  }
  const timer = setInterval(check, SIX_HOURS);
  timer.unref();
  app.once('will-quit', () => clearInterval(timer));
  if (startup) void check();
  return check;
}

function startUpdates(app, preferences) {
  if (process.platform !== 'win32' || !app.isPackaged || !require('../package.json').signedUpdates) return;
  watchUpdates(app, require('electron-updater').autoUpdater, preferences);
}

module.exports = { startUpdates, isNewerPatch, watchUpdates };
