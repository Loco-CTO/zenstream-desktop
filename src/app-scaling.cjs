const { readFileSync, renameSync, writeFileSync } = require("node:fs");

const DEFAULT_SCALE = 100;
const SCALE_OPTIONS = [75, 80, 90, 100, 110, 125, 150, 175, 200];

function scaleShortcut(input) {
  const modifier = process.platform === "darwin" ? input.meta : input.control;
  const otherModifier = process.platform === "darwin" ? input.control : input.meta;
  if (input.type !== "keyDown" || !modifier || otherModifier || input.alt) return;
  if (input.key === "+" || input.key === "=" || input.code === "NumpadAdd")
    return "in";
  if (input.key === "-" || input.code === "NumpadSubtract") return "out";
  if (input.key === "0") return "reset";
}

function createAppScaling(file) {
  let percentage = DEFAULT_SCALE;
  try {
    const saved = Number(readFileSync(file, "utf8"));
    if (SCALE_OPTIONS.includes(saved)) percentage = saved;
  } catch {
    // New profiles start at the standard scale.
  }

  const snapshot = () => ({ percentage, options: SCALE_OPTIONS });
  const set = (contents, next) => {
    if (!SCALE_OPTIONS.includes(next)) throw new Error("Invalid app scale.");
    if (percentage === next) return;
    const pending = file + ".pending";
    writeFileSync(pending, String(next));
    renameSync(pending, file);
    percentage = next;
    contents.setZoomFactor(next / 100);
    contents.send("app-scale:changed", snapshot());
  };

  const attach = (contents) => {
    contents.setZoomMode("manual");
    contents.on("dom-ready", () => contents.setZoomFactor(percentage / 100));
    function adjust(direction) {
      const index = SCALE_OPTIONS.indexOf(percentage) + (direction === "in" ? 1 : -1);
      const next = direction === "reset" ? DEFAULT_SCALE : SCALE_OPTIONS[index];
      if (next === undefined) return;
      try {
        set(contents, next);
      } catch (error) {
        console.warn("Could not save the app scale.", error);
      }
    }
    contents.on("before-input-event", (event, input) => {
      const direction = scaleShortcut(input);
      if (!direction) return;
      event.preventDefault();
      adjust(direction);
    });
    contents.on("zoom-changed", (_event, direction) => adjust(direction));
  };

  return { attach, snapshot, set };
}

module.exports = { createAppScaling };
