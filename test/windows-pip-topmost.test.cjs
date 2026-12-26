const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { setImmediate: settle } = require("node:timers/promises");
const { test } = require("node:test");
const {
  keepWindowsPictureInPictureTopmost,
} = require("../src/windows-pip-topmost.cjs");

function setup() {
  const events = [];
  const state = {
    native: true,
    electron: true,
    visible: true,
    minimized: false,
  };
  let windowPositionChanged;
  const window = Object.assign(new EventEmitter(), {
    isAlwaysOnTop: () => state.electron,
    isVisible: () => state.visible,
    isMinimized: () => state.minimized,
    isDestroyed: () => false,
    hookWindowMessage: (message, callback) => {
      assert.equal(message, 0x0047);
      windowPositionChanged = callback;
    },
  });
  let restores = 0;
  keepWindowsPictureInPictureTopmost(
    window,
    (...event) => events.push(event),
    () => ({
      topmost: () => state.native,
      restore: () => {
        restores++;
        windowPositionChanged();
        state.native = true;
        return true;
      },
    }),
  );
  return {
    window,
    state,
    events,
    rearranged: windowPositionChanged,
    restores: () => restores,
  };
}

test("coalesces own window events and trusts the native flag when Electron differs", async () => {
  const { state, events, rearranged, restores } = setup();
  await settle();
  state.native = false;
  rearranged();
  rearranged();
  await settle();
  await settle();
  assert.equal(restores(), 1);
  assert.deepEqual(events.filter(([event]) => event !== "pip.topmost-opened"), [
    [
      "pip.topmost-restored",
      {
        electronTopmost: true,
        nativeTopmost: false,
        nativeTopmostAfter: true,
      },
    ],
  ]);
});

test("keeps a minimized PiP hidden and checks it on restore", async () => {
  const { window, state, rearranged, restores } = setup();
  await settle();
  state.minimized = true;
  state.native = false;
  rearranged();
  await settle();
  assert.equal(restores(), 0);
  state.minimized = false;
  window.emit("restore");
  await settle();
  assert.equal(restores(), 1);
});

test("cancels pending work and removes listeners when the PiP closes", async () => {
  const { window, state, rearranged, restores } = setup();
  state.native = false;
  rearranged();
  window.emit("closed");
  await settle();
  assert.equal(restores(), 0);
  assert.equal(window.listenerCount("show"), 0);
  assert.equal(window.listenerCount("restore"), 0);
});
