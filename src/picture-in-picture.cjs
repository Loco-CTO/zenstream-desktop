const { screen } = require("electron");

const WM_WINDOWPOSCHANGED = 0x0047;

function keepWindowsPictureInPictureTopmost(popup) {
  let restore;

  popup.hookWindowMessage(WM_WINDOWPOSCHANGED, () => {
    if (restore || popup.isAlwaysOnTop() || !popup.isVisible()) return;

    // Windows can clear the topmost flag when a capture overlay closes.
    // Restore it after the native z-order change finishes.
    restore = setImmediate(() => {
      if (!popup.isDestroyed() && popup.isVisible() && !popup.isAlwaysOnTop()) {
        popup.setAlwaysOnTop(true, "floating");
      }
      restore = undefined;
    });
  });

  popup.once("closed", () => clearImmediate(restore));
}

function installPictureInPicture(owner, origin) {
  let floating;
  let dragOrigin;
  const close = () => floating?.close();
  const contents = owner.webContents;

  contents.setWindowOpenHandler(({ url, frameName, disposition, referrer }) => {
    if (
      floating ||
      owner.isFullScreen() ||
      url !== "about:blank" ||
      frameName !== "zenstream-picture-in-picture" ||
      disposition !== "new-window" ||
      !contents.mainFrame.url.startsWith(origin + "/") ||
      // ZenStream omits the referrer in production.
      (referrer.url && !referrer.url.startsWith(origin + "/"))
    ) {
      return { action: "deny" };
    }
    return {
      action: "allow",
      outlivesOpener: false,
      overrideBrowserWindowOptions: {
        frame: false,
        show: false,
        alwaysOnTop: true,
        fullscreenable: false,
        skipTaskbar: true,
        autoHideMenuBar: true,
        backgroundColor: "#101014",
        minWidth: 320,
        minHeight: 180,
        webPreferences: { preload: undefined },
      },
    };
  });

  contents.ipc.on("pip:move", (event, start, x, y) => {
    if (
      !floating ||
      floating.isDestroyed() ||
      event.senderFrame !== contents.mainFrame ||
      !contents.mainFrame.url.startsWith(origin + "/") ||
      !Number.isSafeInteger(x) ||
      !Number.isSafeInteger(y)
    ) {
      return;
    }
    if (start === true) dragOrigin = floating.getPosition();
    if (dragOrigin) {
      floating.setPosition(dragOrigin[0] + x, dragOrigin[1] + y);
    }
  });

  contents.on("did-create-window", (popup) => {
    floating = popup;
    popup.once("closed", () => {
      floating = undefined;
      dragOrigin = undefined;
    });
    popup.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    popup.webContents.on("will-frame-navigate", (event) => event.preventDefault());
    const area = screen.getDisplayMatching(owner.getBounds()).workArea;
    const { width, height } = popup.getBounds();
    popup.setPosition(
      Math.max(area.x, area.x + area.width - width - 20),
      Math.max(area.y, area.y + area.height - height - 20),
    );
    if (process.platform === "linux") popup.show();
    else popup.showInactive();
    popup.setAlwaysOnTop(true, "floating");
    if (process.platform === "win32") keepWindowsPictureInPictureTopmost(popup);
  });

  contents.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) close();
  });
  owner.on("enter-full-screen", close);
  owner.on("enter-html-full-screen", close);
  owner.on("closed", () => floating?.destroy());
  contents.on("render-process-gone", () => floating?.destroy());
}

module.exports = { installPictureInPicture };
