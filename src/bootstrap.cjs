const { app } = require("electron");

const worker = process.argv.find((arg) => arg.startsWith("--zenstream-update-worker="));
const setup = process.argv.indexOf("--zenstream-setup-ui");
if (worker) {
  require("./update-worker.cjs").worker(app, worker.split("=")[1]).catch((error) => {
    console.error("Desktop updater could not start.", JSON.stringify(require("./update-errors.cjs").updateFailure("verify-worker", error)));
    app.exit(1);
  });
} else if (setup !== -1) {
  require("./setup-window.cjs").setupWindow(app, process.argv[setup + 1]).catch((error) => {
    console.error("Desktop Setup could not start:", error.message);
    app.exit(2);
  });
} else {
  require("./main.cjs");
}
