const WM_WINDOWPOSCHANGED = 0x0047;
const GWL_EXSTYLE = -20;
const WS_EX_TOPMOST = 0x0008;
const GW_HWNDNEXT = 2;
const HWND_TOPMOST = -1n;
const DWMWA_CLOAKED = 14;
const SWP_NOSIZE = 0x0001;
const SWP_NOMOVE = 0x0002;
const SWP_NOACTIVATE = 0x0010;
const SWP_NOOWNERZORDER = 0x0200;

function windowsZOrder(popup) {
  const koffi = require("koffi");
  const user32 = koffi.load("user32.dll");
  const dwmapi = koffi.load("dwmapi.dll");
  const topWindow = user32.func("intptr_t __stdcall GetTopWindow(intptr_t)");
  const nextWindow = user32.func(
    "intptr_t __stdcall GetWindow(intptr_t, uint32_t)",
  );
  const windowStyle = user32.func(
    "int32_t __stdcall GetWindowLongW(intptr_t, int32_t)",
  );
  const isVisible = user32.func("int32_t __stdcall IsWindowVisible(intptr_t)");
  const setPosition = user32.func(
    "int32_t __stdcall SetWindowPos(intptr_t, intptr_t, int32_t, int32_t, int32_t, int32_t, uint32_t)",
  );
  const dwmAttribute = dwmapi.func(
    "int32_t __stdcall DwmGetWindowAttribute(intptr_t, uint32_t, _Out_ uint32_t *, uint32_t)",
  );
  const handle = popup.getNativeWindowHandle();
  const hwnd =
    handle.length === 8
      ? handle.readBigInt64LE()
      : BigInt(handle.readInt32LE());
  const topmost = (window) =>
    Boolean(windowStyle(window, GWL_EXSTYLE) & WS_EX_TOPMOST);
  const uncloaked = (window) => {
    const cloaked = [0];
    return (
      dwmAttribute(window, DWMWA_CLOAKED, cloaked, 4) !== 0 || cloaked[0] === 0
    );
  };
  const isTopmostPeer = (window) =>
    window !== hwnd &&
    topmost(window) &&
    isVisible(window) &&
    uncloaked(window);

  function findInsertAfter() {
    // GetWindow returns real Z order. Keep all visible floating peers in
    // front so that a capture overlay can finish while PiP is already repaired.
    let insertAfter = HWND_TOPMOST;
    let window = BigInt(topWindow(0));
    // Other applications may change this list while it is being read.
    const seen = new Set();
    while (window) {
      if (seen.has(window) || seen.size >= 1024) return null;
      seen.add(window);
      if (isTopmostPeer(window)) insertAfter = window;
      window = BigInt(nextWindow(window, GW_HWNDNEXT));
    }
    return insertAfter;
  }

  function restore() {
    let insertAfter = findInsertAfter();
    // A disappearing overlay can invalidate its HWND between calls.
    if (
      insertAfter !== null &&
      insertAfter !== HWND_TOPMOST &&
      !isTopmostPeer(insertAfter)
    )
      insertAfter = findInsertAfter();
    if (
      insertAfter === null ||
      (insertAfter !== HWND_TOPMOST && !isTopmostPeer(insertAfter))
    )
      return false;
    return Boolean(
      setPosition(
        hwnd,
        insertAfter,
        0,
        0,
        0,
        0,
        SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
      ),
    );
  }

  return { topmost: () => topmost(hwnd), restore };
}

function keepWindowsPictureInPictureTopmost(
  popup,
  report,
  createZOrder = windowsZOrder,
) {
  let native;
  try {
    native = createZOrder(popup);
    report("pip.topmost-opened", {
      electronTopmost: popup.isAlwaysOnTop(),
      nativeTopmost: native.topmost(),
    });
  } catch {
    report("pip.topmost-unavailable");
    return;
  }

  let pending;
  let recovering = false;
  const verify = () => {
    pending = undefined;
    if (popup.isDestroyed() || !popup.isVisible() || popup.isMinimized())
      return;

    const electronTopmost = popup.isAlwaysOnTop();
    let nativeTopmost;
    try {
      nativeTopmost = native.topmost();
      if (nativeTopmost) {
        if (!electronTopmost)
          report("pip.topmost-mismatch", { electronTopmost, nativeTopmost });
        return;
      }
      recovering = true;
      const changed = native.restore();
      const nativeTopmostAfter = native.topmost();
      const restored = changed && nativeTopmostAfter;
      report(restored ? "pip.topmost-restored" : "pip.topmost-failed", {
        electronTopmost,
        nativeTopmost,
        nativeTopmostAfter,
      });
    } catch {
      report("pip.topmost-failed", { electronTopmost, nativeTopmost });
    } finally {
      recovering = false;
    }
  };
  const schedule = () => {
    if (!pending && !recovering) pending = setImmediate(verify);
  };

  popup.hookWindowMessage(WM_WINDOWPOSCHANGED, schedule);
  popup.on("show", schedule);
  popup.on("restore", schedule);
  popup.once("closed", () => {
    clearImmediate(pending);
    // Electron releases the HWND message hook when the window is destroyed.
    popup.removeListener("show", schedule);
    popup.removeListener("restore", schedule);
    report("pip.topmost-closed");
  });
  schedule();
}

module.exports = { keepWindowsPictureInPictureTopmost };
