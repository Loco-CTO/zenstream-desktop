const { execFileSync } = require("node:child_process");
const { test } = require("node:test");
const { join } = require("node:path");

test("main process entrypoint parses before Electron starts", () => {
  execFileSync(process.execPath, ["--check", join(__dirname, "../src/main.cjs")]);
});
