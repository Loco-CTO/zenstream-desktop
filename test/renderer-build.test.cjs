const test = require("node:test");
const assert = require("node:assert/strict");
const { selectBuild } = require("../src/renderer-build.cjs");
const { select } = require("../scripts/resolve-release.cjs");
const build = {
  webSha: "a".repeat(40),
  expected: "a".repeat(40),
  desktopSha: "b".repeat(40),
  desktopVersion: "1.12.1",
  webVersion: "1.12.0",
};
test("accept same-line host patches and reject stale or incompatible Web", () => {
  assert.equal(selectBuild(build).channel, "stable");
  for (const change of [
    { webSha: "c".repeat(40) },
    { desktopVersion: "1.13.0" },
    { desktopVersion: "1.12.1-rc.1" },
  ])
    assert.throws(() => selectBuild({ ...build, ...change }));
});
test("poll newest published stable and subsequent preview once", () => {
  const stable = {
    tag_name: "v1.12.0",
    prerelease: false,
    published_at: "2026-01-02",
  };
  const preview = {
    tag_name: "v1.13.0-rc.1",
    prerelease: true,
    published_at: "2026-01-03",
  };
  const releases = [
    stable,
    preview,
    { ...preview, draft: true, published_at: "2026-01-04" },
  ];
  assert.deepEqual(
    select(releases, []).map((x) => x.tag),
    [stable.tag_name, preview.tag_name],
  );
  assert.deepEqual(select(releases, [stable, preview]), []);
  assert.equal(
    select(releases, [stable], stable.tag_name, "1.12.1")[0].target,
    "v1.12.1",
  );
  assert.throws(() => select(releases, [], "v9.0.0"));
  assert.throws(() => select(releases, [], preview.tag_name, "1.13.0"));
});
