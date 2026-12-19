const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const {
  createBackground,
  createPresence,
  normalize,
} = require("../src/background.cjs");

test("Discord requires explicit consent, sends only the title and clears on pause", async () => {
  const calls = [];
  const clients = [];
  const presence = createPresence((id) => {
    const client = Object.assign(new EventEmitter(), {
      login: async () => {},
      destroy: async () => calls.push("destroy"),
      user: { setActivity: async (v) => calls.push(v) },
    });
    clients.push(client);
    return client;
  });
  const playing = {
    kind: "audio",
    playing: true,
    title: "Track",
    url: "private",
  };
  presence(normalize({ discord: true }), playing);
  assert.equal(clients.length, 0);
  const prefs = normalize({ discord: true, discordId: "123456789012345678" });
  presence(prefs, playing);
  await new Promise((resolve) => setImmediate(resolve));
  presence(prefs, playing);
  presence(prefs, { ...playing, kind: "video", title: "Episode" });
  presence(prefs, { ...playing, playing: false });
  assert.deepEqual(calls, [
    { type: 2, details: "Track" },
    { type: 3, details: "Episode" },
    "destroy",
  ]);
  clients[0].emit("disconnected");
  presence(prefs, playing);
  presence({ ...prefs, discord: false }, playing);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 4);
});

test("close to tray is opt-in, persisted and bypassed on explicit quit", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zen-tray-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let tray,
    hidden = false,
    quitting = false;
  const win = {
    hide() {
      hidden = true;
    },
    show() {
      hidden = false;
    },
    focus() {},
    isDestroyed: () => false,
    isMinimized: () => false,
  };
  const options = {
    app: {
      getPath: () => dir,
      getLocale: () => "en",
      quit() {
        quitting = true;
      },
    },
    getWindow: () => win,
    Tray: class extends EventEmitter {
      constructor() {
        super();
        tray = this;
      }
      setToolTip(text) {
        this.text = text;
      }
      setContextMenu(menu) {
        this.menu = menu;
      }
      destroy() {
        tray = null;
      }
    },
    Menu: { buildFromTemplate: (items) => items },
    icon: { resize() {} },
    presence() {},
  };
  const first = createBackground(options);
  const close = {
    preventDefault() {
      hidden = true;
    },
  };
  first.onClose(close);
  assert.equal(hidden, false);
  first.preferences({ background: true });
  first.dispose();
  const service = createBackground(options);
  service.transfers([{ status: "queued" }, { status: "saved" }]);
  assert.match(tray.text, /1 active/);
  service.onClose(close);
  assert.equal(hidden, true);
  tray.emit("click");
  assert.equal(hidden, false);
  tray.menu.at(-1).click();
  assert.equal(quitting, true);
  service.dispose();
  service.onClose(close);
  assert.equal(hidden, false);
  assert.equal(tray, null);
});
