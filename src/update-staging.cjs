const { cp } = process.versions.electron
  ? require("original-fs").promises
  : require("node:fs/promises");
const { verifyTree } = require("./update-integrity.cjs");

async function stageCandidate({ payload, candidate, digest, alreadyStaged = false }) {
  if (!alreadyStaged) await cp(payload, candidate, { recursive: true, errorOnExist: true, force: false });
  // Complete this full-tree check while Desktop is still available. The installed
  // tree is checked again after the directory exchange and before it is launched.
  await verifyTree(candidate, digest);
}

module.exports = { stageCandidate };
