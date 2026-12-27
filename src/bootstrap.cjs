const { app } = require("electron");

const worker = process.argv.find((arg) => arg.startsWith("--zenstream-update-worker="));
if (worker) {
  require("./update-worker.cjs").worker(app, worker.split("=")[1]).catch((error) => {
    console.error("Desktop updater could not start:", error.message);
    app.exit(1);
  });
} else {
  require("./main.cjs");
}
