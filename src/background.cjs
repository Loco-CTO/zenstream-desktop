const fs = require("node:fs");
const { join } = require("node:path");

function normalize(data, defaultId = "") {
  const discordId = String(data?.discordId ?? defaultId).trim();
  const valid = /^\d{17,20}$/.test(discordId);
  return {
    background: data?.background === true,
    discord: valid && data?.discord === true,
    discordId: valid ? discordId : "",
  };
}

function createPresence(
  makeClient = (clientId) =>
    new (require("@xhayper/discord-rpc").Client)({ clientId }),
) {
  let client, timer, lastKey, target;
  function close() {
    clearTimeout(timer);
    const previous = client;
    client = undefined;
    if (previous) void previous.destroy().catch(() => {});
  }
  function retry(current) {
    if (current !== client) return;
    close();
    timer = setTimeout(connect, 15000);
    timer.unref();
  }
  function publish(current) {
    if (current !== client || !current.user) return;
    void current.user.setActivity(target.activity).catch(() => retry(current));
  }
  function connect() {
    const current = (client = makeClient(target.id));
    current.on("error", () => retry(current));
    current.on("disconnected", () => retry(current));
    void current
      .login()
      .then(() => publish(current))
      .catch(() => retry(current));
  }
  return (prefs, state) => {
    if (!prefs.discord || !state?.playing) {
      lastKey = undefined;
      close();
      return;
    }
    const audio = state.kind === "audio";
    const title =
      typeof state.title === "string" ? state.title.trim().slice(0, 120) : "";
    const activity = {
      type: audio ? 2 : 3,
      details: title.length >= 2 ? title : audio ? "Music" : "Video",
    };
    const key = JSON.stringify([prefs.discordId, activity]);
    if (lastKey === key) return;
    lastKey = key;
    if (target?.id !== prefs.discordId) close();
    target = { id: prefs.discordId, activity };
    if (client) publish(client);
    else {
      clearTimeout(timer);
      connect();
    }
  };
}

function createBackground({
  app,
  Tray,
  Menu,
  icon,
  getWindow,
  presence = createPresence(),
}) {
  const file = join(app.getPath("userData"), "desktop-settings.json");
  let data,
    tray,
    state,
    count = 0,
    quitting = false;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  let prefs = normalize(data, process.env.ZENSTREAM_DISCORD_CLIENT_ID);
  const ja = app.getLocale().startsWith("ja");
  function show() {
    const win = getWindow();
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
  function refresh() {
    if (!prefs.background || quitting) {
      tray?.destroy();
      tray = undefined;
      return;
    }
    if (!tray) {
      tray = new Tray(icon.resize({ width: 32, height: 32 }));
      tray.on("click", show);
    }
    const status = ja ? "転送中 " + count + " 件" : count + " active downloads";
    tray.setToolTip("ZenStream · " + status);
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: ja ? "ZenStream を開く" : "Open ZenStream", click: show },
        { label: status, enabled: false },
        ...(state?.toggle?.enabled
          ? [
              {
                label: state.toggle.label,
                click: () =>
                  getWindow()?.webContents.send("playback:action", "toggle"),
              },
            ]
          : []),
        { type: "separator" },
        { label: ja ? "終了" : "Quit", click: () => app.quit() },
      ]),
    );
  }
  refresh();
  return {
    show,
    preferences(patch) {
      if (patch) {
        const next = normalize({ ...prefs, ...patch });
        fs.writeFileSync(file + ".tmp", JSON.stringify(next));
        fs.renameSync(file + ".tmp", file);
        prefs = next;
        refresh();
        presence(prefs, state);
      }
      return prefs;
    },
    playback(value) {
      state = value;
      presence(prefs, state);
      refresh();
    },
    transfers(entries) {
      const next = entries.filter((e) =>
        ["queued", "preparing", "downloading"].includes(e.status),
      ).length;
      if (count !== next) {
        count = next;
        refresh();
      }
    },
    onClose(event) {
      if (!tray || quitting) return;
      event.preventDefault();
      getWindow().hide();
    },
    dispose() {
      quitting = true;
      refresh();
      presence(prefs, null);
    },
  };
}
module.exports = { createBackground, createPresence, normalize };
