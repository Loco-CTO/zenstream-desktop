const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const { showWindow } = require("../src/window-handover.cjs");

function fixture() {
  const events = [];
  const request = Promise.withResolvers();
  let previousClosed = false;
  const previous = Object.assign(new EventEmitter(), {
    isDestroyed: () => previousClosed,
    isMaximized: () => true,
    destroy: () => events.push("destroy previous"),
  });
  previous.on("closed", () => {
    previousClosed = true;
  });
  const current = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    webContents: Object.assign(new EventEmitter(), { isCrashed: () => false }),
    loadURL: () => request.promise,
    maximize: () => events.push("maximize replacement"),
    show: () => events.push("show replacement"),
  });
  return { current, previous, request, events };
}

test("reveals a painted maximized replacement before destroying the selector", async () => {
  const { current, previous, request, events } = fixture();
  const shown = showWindow(current, previous, "http://localhost/", () => ({
    commit: () => events.push("save server"),
  }));
  request.resolve();
  await request.promise;
  assert.deepEqual(events, []);

  current.emit("ready-to-show");
  await shown;
  assert.deepEqual(events, [
    "save server",
    "maximize replacement",
    "show replacement",
    "destroy previous",
  ]);
});

test("discards a pending server selection when the selector closes during the write", async () => {
  const { current, previous, request, events } = fixture();
  const started = Promise.withResolvers();
  const prepared = Promise.withResolvers();
  const shown = showWindow(current, previous, "http://localhost/", () => {
    started.resolve();
    return prepared.promise;
  });
  request.resolve();
  current.emit("ready-to-show");
  await started.promise;
  previous.emit("closed");
  prepared.resolve({
    commit: () => events.push("commit server"),
    discard: async () => events.push("discard server"),
  });
  await assert.rejects(shown, /setup window was closed/);
  assert.deepEqual(events, ["discard server"]);
});

test("keeps the selector when loading or persisting the replacement fails", async () => {
  const failingLoad = fixture();
  const load = showWindow(
    failingLoad.current,
    failingLoad.previous,
    "http://localhost/",
  );
  failingLoad.request.reject(new Error("renderer failed"));
  await assert.rejects(load, /Could not load ZenStream/);
  assert.deepEqual(failingLoad.events, []);

  const failingSave = fixture();
  const save = showWindow(
    failingSave.current,
    failingSave.previous,
    "http://localhost/",
    () => {
      throw new Error("could not save selection");
    },
  );
  failingSave.request.resolve();
  failingSave.current.emit("ready-to-show");
  await assert.rejects(save, /could not save selection/);
  assert.deepEqual(failingSave.events, []);
});

test("rejects the handover when a window closes or the renderer fails before first paint", async () => {
  for (const closedWindow of ["current", "previous", "renderer"]) {
    const { current, previous, request, events } = fixture();
    const shown = showWindow(current, previous, "http://localhost/");
    request.resolve();
    if (closedWindow === "renderer")
      current.webContents.emit("render-process-gone");
    else (closedWindow === "current" ? current : previous).emit("closed");
    await assert.rejects(shown, /could not open|setup window was closed/);
    assert.deepEqual(events, []);
  }
});
