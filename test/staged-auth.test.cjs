const { test } = require("node:test");
const assert = require("node:assert/strict");
const { stageAuthentication } = require("../src/staged-auth.cjs");

function fixture({ fail, identity = "owner", serverId = "server" } = {}) {
  const primary = { profile: "owner", cookie: "old" };
  const calls = [];
  let clears = 0;
  const session = {
    async fetch(url, options) {
      calls.push({ url, options });
      if (fail === "network") throw new Error("network unavailable");
      if (fail === "unauthorized") return new Response(null, { status: 401 });
      const path = new URL(url).pathname;
      const payload = path.endsWith("browser-login") ? { user: { id: "owner" } }
        : path.endsWith("/me") ? { user: { id: identity } }
        : { enabled: true, serverInstanceId: serverId };
      return Response.json(payload);
    },
    async clearStorageData() { clears++; },
  };
  const run = () => stageAuthentication({
    session, origin: "http://127.0.0.1:7000", windowHeader: "x-window",
    windowKey: "secret", credentials: { username: "owner", password: "password" },
  });
  return { run, primary, calls, clears: () => clears };
}

test("stages and verifies account and server identity without touching the active profile", async () => {
  const f = fixture();
  const staged = await f.run();
  assert.equal(staged.identity.user.id, "owner");
  assert.equal(staged.capabilities.serverInstanceId, "server");
  assert.deepEqual(f.primary, { profile: "owner", cookie: "old" });
  assert.deepEqual(f.calls.map(({ url }) => new URL(url).pathname), [
    "/api/auth/browser-login", "/api/auth/me", "/api/offline/capabilities",
  ]);
  assert.equal(f.calls[0].options.headers["x-zenstream-auth-flow"], "refresh-v1");
  assert.equal(f.calls[0].options.headers["x-window"], "secret");
  await staged.dispose();
  await staged.dispose();
  assert.equal(f.clears(), 1);
});

for (const fail of ["unauthorized", "network"]) {
  test(`failed staged login (${fail}) discards the isolated session`, async () => {
    const f = fixture({ fail });
    await assert.rejects(f.run());
    assert.equal(f.clears(), 1);
    assert.deepEqual(f.primary, { profile: "owner", cookie: "old" });
  });
}

test("rejects an account mismatch and clears staged credentials", async () => {
  const f = fixture({ identity: "other" });
  await assert.rejects(f.run(), /identity did not match/);
  assert.equal(f.calls.length, 2);
  assert.equal(f.clears(), 1);
});

test("rejects incomplete enabled server identity and clears staged credentials", async () => {
  const f = fixture({ serverId: "" });
  await assert.rejects(f.run(), /server identity/);
  assert.equal(f.clears(), 1);
});
