const { test } = require("node:test");
const assert = require("node:assert/strict");
const { signInHandover } = require("../src/sign-in-handover.cjs");

function fixture() {
  const order = [];
  let quarantine = false;
  const old = { accountId: "old" };
  const login = { user: { id: "new" } };
  const acknowledgement = {
    upstream: "server",
    accountId: "new",
    serverId: "server-id",
    nonce: "fixture",
  };
  const stage = {
    login,
    async dispose() {
      order.push("dispose");
    },
  };
  const args = {
    store: { get: () => old },
    upstream: "server",
    origin: "origin",
    primary: {},
    openBackup: () => {},
    stageLogin: async () => {
      order.push("stage");
      return stage;
    },
    assertCurrent: () => order.push("check"),
    assertAcknowledgement: (received, expected) => {
      assert.deepEqual(received, expected);
      order.push("ack-check");
    },
    enterQuarantine: () => {
      quarantine = true;
      order.push("quarantine");
    },
    synchronizeProfile: () => order.push("synchronize"),
    leaveQuarantine: () => {
      quarantine = false;
      order.push("release");
    },
    promote: async ({ expectedProfile }) => {
      assert.equal(expectedProfile, old);
      order.push("promote");
      return { acknowledgement };
    },
    recover: async () => order.push("recover"),
    acknowledge: () => order.push("acknowledge"),
    cleanupBackups: async () => order.push("cleanup"),
  };
  return { args, order, login, isQuarantined: () => quarantine };
}

test("keeps requests quarantined until the renderer acknowledges the account", async () => {
  const f = fixture();
  const pending = await signInHandover(f.args);
  assert.equal(pending.login, f.login);
  assert.equal(f.isQuarantined(), true);
  assert.deepEqual(f.order, [
    "stage",
    "check",
    "quarantine",
    "promote",
    "synchronize",
    "dispose",
  ]);
  await pending.acknowledge(pending.acknowledgement);
  assert.deepEqual(f.order, [
    "stage",
    "check",
    "quarantine",
    "promote",
    "synchronize",
    "dispose",
    "ack-check",
    "acknowledge",
    "release",
    "cleanup",
  ]);
  assert.equal(f.isQuarantined(), false);
  await assert.rejects(
    pending.acknowledge(pending.acknowledgement),
    /already acknowledged/,
  );
});

test("wrong account or server acknowledgement keeps the handover quarantined", async () => {
  const f = fixture();
  const pending = await signInHandover(f.args);
  await assert.rejects(
    pending.acknowledge({ ...pending.acknowledgement, accountId: "other" }),
  );
  assert.equal(f.isQuarantined(), true);
  assert.equal(f.order.includes("release"), false);
});

for (const reason of ["invalid credentials", "network error"]) {
  test(`${reason} preserves the current account before quarantine`, async () => {
    const f = fixture();
    f.args.stageLogin = async () => {
      throw Error(reason);
    };
    await assert.rejects(signInHandover(f.args), new RegExp(reason));
    assert.deepEqual(f.order, []);
    assert.equal(f.isQuarantined(), false);
  });
}

test("a promotion failure restores the prior account before releasing requests", async () => {
  const f = fixture();
  f.args.promote = async () => {
    f.order.push("promote");
    throw Error("write failed");
  };
  await assert.rejects(signInHandover(f.args), /write failed/);
  assert.deepEqual(f.order, [
    "stage",
    "check",
    "quarantine",
    "promote",
    "recover",
    "synchronize",
    "release",
    "dispose",
  ]);
});

test("a failed recovery retains quarantine", async () => {
  const f = fixture();
  f.args.promote = async () => {
    throw Error("write failed");
  };
  f.args.recover = async () => {
    f.order.push("recover");
    throw Error("disk unavailable");
  };
  await assert.rejects(signInHandover(f.args), /write failed/);
  assert.equal(f.isQuarantined(), true);
  assert.equal(f.order.includes("release"), false);
});

test("a post-commit synchronization failure retains quarantine without rolling back a committed identity", async () => {
  const f = fixture();
  f.args.synchronizeProfile = () => {
    throw Error("profile unavailable");
  };
  await assert.rejects(signInHandover(f.args), /profile unavailable/);
  assert.equal(f.isQuarantined(), true);
  assert.equal(f.order.includes("recover"), false);
});

test("a changed window or server rejects staged sign-in without touching the active account", async () => {
  const f = fixture();
  f.args.assertCurrent = () => {
    throw Error("window changed");
  };
  await assert.rejects(signInHandover(f.args), /window changed/);
  assert.deepEqual(f.order, ["stage", "dispose"]);
});
