const assert = require("node:assert/strict");
const test = require("node:test");
const { subtitleLabel } = require("../src/subtitle-language.cjs");

test("code-only subtitles use the online language names", () => {
  for (const [code, label] of [
    ["zh-TW", "Chinese (Taiwan)"],
    ["zh_TW", "Chinese (Taiwan)"],
    ["jpn", "Japanese (日本語)"],
    ["ja", "Japanese (日本語)"],
    ["eng", "English"],
    ["fre", "French (français)"],
  ]) {
    assert.equal(subtitleLabel(undefined, code), label);
    assert.equal(subtitleLabel(code, code), label);
  }
});

test("custom subtitle titles are retained", () => {
  assert.equal(subtitleLabel("Signs", "ja"), "Signs");
  assert.equal(subtitleLabel("English (SDH)", "en"), "English (SDH)");
  assert.equal(subtitleLabel("HI", "en"), "HI");
  assert.equal(subtitleLabel("Subtitle", "ja"), "Japanese (日本語)");
  assert.equal(subtitleLabel("Untranslated", null), "Untranslated");
  assert.equal(subtitleLabel(null, null), "Subtitle");
});
