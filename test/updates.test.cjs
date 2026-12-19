const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { isNewerPatch, watchUpdates } = require('../src/updates.cjs');

test('only newer stable patches in the installed compatibility line qualify', () => {
  assert.ok(isNewerPatch('1.12.9', '1.12.10'));
  for (const v of ['1.12.9','1.12.8','1.13.0','2.12.10','1.12.10-beta','invalid']) {
    assert.equal(isNewerPatch('1.12.9', v), false);
  }
});

test('skip incompatible updates, retry offline checks, and download once for quit', async () => {
  const app = Object.assign(new EventEmitter(), { getVersion: () => '1.12.0' });
  let downloads = 0;
  const versions = ['1.13.0', null, '1.12.2', '1.12.3'];
  const updater = Object.assign(new EventEmitter(), {
    async checkForUpdates() {
      const version = versions.shift();
      return version && { isUpdateAvailable: true, updateInfo: {version} };
    },
    async downloadUpdate() { downloads++; }
  });
  const check = watchUpdates(app, updater);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(updater.autoDownload, false);
  assert.equal(updater.autoInstallOnAppQuit, true);
  await check();
  assert.equal(downloads, 0);
  await Promise.all([check(), check()]);
  await check();
  assert.equal(downloads, 1);
  assert.deepEqual(versions, ['1.12.3']);
  app.emit('will-quit');
});
