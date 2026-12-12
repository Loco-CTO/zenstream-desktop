const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const { installPictureInPicture } = require("../src/picture-in-picture.cjs");

const origin = "http://127.0.0.1:8080";
const request = {
  url: "about:blank",
  frameName: "zenstream-picture-in-picture",
  disposition: "new-window",
  referrer: { url: "" },
};

function windowOpenHandler(ownerUrl, fullscreen = false) {
  const owner = new EventEmitter();
  const contents = new EventEmitter();
  owner.webContents = contents;
  contents.ipc = new EventEmitter();
  owner.isFullScreen = () => fullscreen;
  contents.mainFrame = { url: ownerUrl };
  let handle;
  contents.setWindowOpenHandler = (handler) => {
    handle = handler;
  };
  installPictureInPicture(owner, origin);
  return handle;
}

test("opens PiP from the app when its referrer policy strips the referrer", () => {
  const handle = windowOpenHandler(origin + "/play/episode");
  const result = handle(request);
  assert.equal(result.action, "allow");
  assert.equal(result.overrideBrowserWindowOptions.frame, false);
  assert.equal(result.outlivesOpener, false);
});

test("denies other popups and PiP from outside the app window", () => {
  const handle = windowOpenHandler(origin + "/play/episode");
  assert.equal(handle({ ...request, frameName: "other" }).action, "deny");
  assert.equal(handle({ ...request, url: origin + "/" }).action, "deny");
  assert.equal(
    handle({ ...request, referrer: { url: "https://example.test/" } }).action,
    "deny",
  );
  assert.equal(
    windowOpenHandler("https://example.test/")(request).action,
    "deny",
  );
  assert.equal(windowOpenHandler(origin + "/", true)(request).action, "deny");
});
