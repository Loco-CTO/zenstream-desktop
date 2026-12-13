const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { createAppScaling } = require("../src/app-scaling.cjs");

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "zenstream-scale-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "app-scale");
  const contents = new EventEmitter();
  contents.setZoomMode = (mode) => { contents.mode = mode; };
  contents.setZoomFactor = (factor) => { contents.factor = factor; };
  contents.send = (channel, state) => {
    assert.equal(channel, "app-scale:changed");
    contents.lastUpdate = state;
  };
  const scale = createAppScaling(file);
  scale.attach(contents);
  contents.emit("dom-ready");
  return { contents, file, scale };
}

test("Ctrl or Command Plus, Minus and Zero share the Display scale", (t) => {
  const { contents, file, scale } = fixture(t);
  function key(key, code, options = {}) {
    let consumed = false;
    const modifier = process.platform === "darwin" ? { meta: true } : { control: true };
    contents.emit("before-input-event", { preventDefault: () => { consumed = true; } }, {
      type: "keyDown", key, code, ...modifier, ...options,
    });
    return consumed;
  }

  assert.equal(contents.mode, "manual");
  assert.equal(contents.factor, 1);
  assert.equal(key("-", "Minus"), true);
  assert.equal(scale.snapshot().percentage, 90);
  assert.equal(key("+", "Equal", { shift: true }), true);
  assert.equal(contents.factor, 1);
  assert.equal(key("=", "Equal"), true);
  assert.equal(key("+", "NumpadAdd"), true);
  assert.equal(contents.factor, 1.25);
  assert.equal(key("-", "NumpadSubtract"), true);
  assert.equal(contents.lastUpdate.percentage, 110);
  assert.equal(key("0", "Digit0"), true);
  assert.equal(contents.factor, 1);
  assert.equal(key("x", "KeyX"), false);

  scale.set(contents, 125);
  assert.equal(contents.factor, 1.25);
  assert.equal(createAppScaling(file).snapshot().percentage, 125);
  assert.throws(() => scale.set(contents, 123), /Invalid app scale/);
  assert.equal(contents.lastUpdate.percentage, 125);
});
