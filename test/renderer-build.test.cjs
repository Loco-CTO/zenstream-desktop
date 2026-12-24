const test = require("node:test");
const assert = require("node:assert/strict");
const { selectBuild } = require("../src/renderer-build.cjs");
const { resolveDraft, select } = require("../scripts/resolve-release.cjs");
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

test("only the owner can stage the exact reviewed Web Preview candidate", () => {
  const tag = "v1.13.0-rc.2";
  const sha = "c".repeat(40);
  const digest = "sha256:" + "d".repeat(64);
  const request = {
    event: "workflow_dispatch",
    ref: "refs/heads/main",
    owner: "Loco-CTO",
    actor: "loco-cto",
    triggeringActor: "loco-cto",
    tag,
    sha,
    digest,
  };
  const candidate = {
    ref: `refs/heads/release-candidate/${tag}`,
    object: { type: "commit", sha },
  };
  const refs = [];
  const read = (path) => {
    if (path.endsWith("/" + tag)) return candidate;
    if (path.endsWith("package.json?ref=" + sha))
      return {
        content: Buffer.from('{"version":"1.13.0-rc.2"}').toString("base64"),
      };
    if (path.endsWith("lib?ref=" + sha))
      return [{ name: "desktop-downloads.ts" }];
    assert.fail("Unverified source request " + path);
  };
  const inspect = (reference) => {
    refs.push(reference);
    return { digest };
  };
  assert.deepEqual(resolveDraft(request, { read, inspect }), {
    sha,
    target: tag,
    tag,
    preview: true,
  });
  assert.deepEqual(refs, [
    `ghcr.io/loco-cto/zenstream:${tag}`,
    `ghcr.io/loco-cto/zenstream:sha-${sha}`,
  ]);
  for (const change of [
    { ref: "refs/heads/preview" },
    { event: "repository_dispatch" },
    { actor: "other-user" },
    { triggeringActor: "other-user" },
    { version: "1.13.0-rc.3" },
    { verifyOnly: true },
    { tag: "v1.13.0" },
    { digest: undefined },
    { sha: undefined },
  ])
    assert.throws(
      () =>
        resolveDraft(
          { ...request, ...change },
          {
            read() {
              assert.fail("Invalid request touched GitHub");
            },
          },
        ),
      /owner can stage|Expected a Preview tag/,
    );
  assert.throws(
    () => resolveDraft({ ...request, sha: "e".repeat(40) }, { read, inspect }),
    /candidate ref moved/,
  );
  assert.throws(
    () =>
      resolveDraft(request, {
        read,
        inspect: (reference) => ({
          digest: reference.includes(":sha-")
            ? "sha256:" + "f".repeat(64)
            : digest,
        }),
      }),
    /does not match the reviewed draft seal/,
  );
});
