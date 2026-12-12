const { nativeImage } = require("electron");
const { join } = require("node:path");

const actions = ["previous", "toggle", "next"];

function createTaskbarPlayback(window) {
  const icons = Object.fromEntries(
    ["previous", "play", "pause", "next"].map((name) => [
      name,
      nativeImage.createFromPath(join(__dirname, "taskbar", name + ".png")),
    ]),
  );
  let state = null;
  let applied = "null";

  function refresh() {
    const key = JSON.stringify(state);
    if ((!window.isVisible() && !window.isMinimized()) || key === applied)
      return;
    const toggleIcon = state?.playing ? icons.pause : icons.play;
    const buttons = state
      ? actions.map((action) => ({
          icon: action === "toggle" ? toggleIcon : icons[action],
          tooltip: state[action].label,
          flags: state[action].enabled ? [] : ["disabled"],
          click: () => {
            if (state?.[action].enabled && !window.webContents.isDestroyed()) {
              window.webContents.send("playback:action", action);
            }
          },
        }))
      : [];
    if (window.setThumbarButtons(buttons)) applied = key;
  }

  function update(next) {
    state =
      next && typeof next === "object"
        ? {
            playing: next.playing === true,
            ...Object.fromEntries(
              actions.map((action) => {
                const button = next[action];
                return [
                  action,
                  {
                    enabled: button?.enabled === true,
                    label:
                      typeof button?.label === "string"
                        ? button.label.slice(0, 80)
                        : "",
                  },
                ];
              }),
            ),
          }
        : null;
    refresh();
  }

  window.on("show", refresh);
  window.on("hide", () => {
    applied = "null";
  });
  window.webContents.on(
    "did-start-navigation",
    ({ isMainFrame, isSameDocument }) => {
      if (isMainFrame && !isSameDocument) update(null);
    },
  );
  window.webContents.on("render-process-gone", () => update(null));
  return update;
}

module.exports = { createTaskbarPlayback };
