const { execFileSync } = require("node:child_process");
const { appendFileSync, readFileSync } = require("node:fs");
const path = require("node:path");
const web = "repos/Loco-CTO/zenstream";
const api = (path) =>
  JSON.parse(
    execFileSync("gh", ["api", path], {
      encoding: "utf8",
      maxBuffer: 16777216,
    }),
  );
const tagPattern = /^v\d+\.\d+\.\d+(-rc\.[1-9]\d*)?$/;
const previewTagPattern = /^v\d+\.\d+\.\d+-rc\.[1-9]\d*$/;
const webImage = "ghcr.io/loco-cto/zenstream";

function inspectImage(reference) {
  return JSON.parse(
    execFileSync(
      "docker",
      [
        "buildx",
        "imagetools",
        "inspect",
        reference,
        "--format",
        "{{json .Manifest}}",
      ],
      { encoding: "utf8" },
    ),
  );
}

function resolveDraft(
  {
    event,
    ref,
    actor,
    triggeringActor,
    owner,
    tag,
    sha,
    digest,
    version,
    verifyOnly,
  },
  { read = api, inspect = inspectImage } = {},
) {
  if (
    event !== "workflow_dispatch" ||
    ref !== "refs/heads/main" ||
    !owner ||
    [actor, triggeringActor].some(
      (account) => account?.toLowerCase() !== owner.toLowerCase(),
    ) ||
    version ||
    verifyOnly
  )
    throw Error(
      "Only the repository owner can stage a signed Preview draft on main",
    );
  if (
    !previewTagPattern.test(tag) ||
    !/^[a-f0-9]{40}$/.test(sha) ||
    !/^sha256:[a-f0-9]{64}$/.test(digest)
  )
    throw Error(
      "Expected a Preview tag, reviewed Web commit, and sealed image digest",
    );

  const refName = `refs/heads/release-candidate/${tag}`;
  const candidate = read(`${web}/git/ref/heads/release-candidate/${tag}`);
  if (
    candidate.ref !== refName ||
    candidate.object?.type !== "commit" ||
    candidate.object.sha !== sha
  )
    throw Error("The reviewed Web candidate ref moved");

  const packageFile = read(`${web}/contents/package.json?ref=${sha}`);
  const webPackage = JSON.parse(
    Buffer.from(packageFile.content, "base64").toString("utf8"),
  );
  if (
    `v${webPackage.version}` !== tag ||
    !read(`${web}/contents/lib?ref=${sha}`).some(
      (file) => file.name === "desktop-downloads.ts",
    )
  )
    throw Error(
      "The selected Web candidate cannot build the requested Desktop Preview",
    );

  for (const imageTag of [tag, `sha-${sha}`]) {
    if (inspect(`${webImage}:${imageTag}`).digest !== digest)
      throw Error("The Web image does not match the reviewed draft seal");
  }
  return { sha, target: tag, tag, preview: true };
}

function select(releases, existing, tag, version) {
  const published = releases
    .filter(
      (r) =>
        !r.draft &&
        tagPattern.test(r.tag_name) &&
        r.prerelease === r.tag_name.includes("-rc."),
    )
    .sort((a, b) => b.published_at.localeCompare(a.published_at));
  const stable = published.find((r) => !r.prerelease);
  const latest = published[0];
  const wanted = tag
    ? [published.find((r) => r.tag_name === tag)]
    : [stable, latest !== stable && latest].filter(Boolean);
  if (tag && !wanted[0]) throw Error("Expected a published Web release");
  return wanted
    .map((r) => {
      const target = version ? "v" + version : r.tag_name;
      if (!tagPattern.test(target) || target.includes("-rc.") !== r.prerelease)
        throw Error("Invalid Desktop version or channel");
      return { tag: r.tag_name, target, preview: r.prerelease };
    })
    .filter((r) => !existing.some((e) => e.tag_name === r.target));
}

function hasRenderer(sha) {
  return api(web + "/contents/lib?ref=" + sha).some(
    (f) => f.name === "desktop-downloads.ts",
  );
}

function verificationWebPin(event) {
  if (event !== "pull_request") return "";
  const file = path.resolve(__dirname, "../deploy/web-revision.txt");
  const sha = readFileSync(file, "utf8").trim();
  if (!/^[a-f0-9]{40}$/.test(sha) || !hasRenderer(sha))
    throw Error("Invalid pinned Web revision for Desktop PR verification");
  return sha;
}

if (require.main === module) {
  const {
    GITHUB_EVENT_NAME: event,
    GITHUB_REPOSITORY: repo,
    WEB_TAG,
    WEB_SHA,
    DESKTOP_VERSION,
    WEB_DRAFT_SHA,
    WEB_DRAFT_DIGEST,
  } = process.env;
  let builds;
  if (WEB_DRAFT_SHA || WEB_DRAFT_DIGEST) {
    const build = resolveDraft({
      event,
      ref: process.env.GITHUB_REF,
      actor: process.env.GITHUB_ACTOR,
      triggeringActor: process.env.GITHUB_TRIGGERING_ACTOR,
      owner: process.env.DESKTOP_REPO_OWNER,
      tag: WEB_TAG,
      sha: WEB_DRAFT_SHA,
      digest: WEB_DRAFT_DIGEST,
      version: DESKTOP_VERSION,
      verifyOnly: process.env.VERIFY_ONLY === "true",
    });
    const existing = api("repos/" + repo + "/releases?per_page=100");
    builds = existing.some((release) => release.tag_name === build.target)
      ? []
      : [build];
  } else if (
    ["push", "pull_request"].includes(event) ||
    process.env.VERIFY_ONLY === "true"
  ) {
    const pinned = verificationWebPin(event);
    let sha = pinned || api(web + "/commits/main").sha;
    if (!pinned && !hasRenderer(sha) && process.env.BOOTSTRAP_WEB_SHA) {
      sha = process.env.BOOTSTRAP_WEB_SHA;
      if (!/^[0-9a-f]{40}$/.test(sha) || !hasRenderer(sha))
        throw Error("Invalid bootstrap Web revision");
      console.log(
        "Web main predates Desktop support. Using verified bootstrap commit",
        sha,
      );
    }
    builds = [
      {
        sha,
        target: "",
        tag: "",
        preview: false,
      },
    ];
  } else {
    const manual = event === "workflow_dispatch";
    const tag = WEB_TAG || (manual && api(web + "/releases/latest").tag_name);
    if (event === "repository_dispatch" && (!tag || !WEB_SHA))
      throw Error("Missing Web revision");
    if (tag && !tagPattern.test(tag)) throw Error("Invalid Web tag");
    const releases = tag
      ? [api(web + "/releases/tags/" + tag)]
      : api(web + "/releases?per_page=100");
    const existing = api("repos/" + repo + "/releases?per_page=100");
    builds = select(releases, existing, tag, DESKTOP_VERSION).flatMap(
      (build) => {
        const sha = api(web + "/commits/" + build.tag).sha;
        if (WEB_SHA && sha !== WEB_SHA) throw Error("Published tag moved");
        if (!hasRenderer(sha)) {
          console.log(
            "Skipping Web release without Desktop support",
            build.tag,
          );
          return [];
        }
        return [{ ...build, sha }];
      },
    );
  }
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    "builds=" + JSON.stringify(builds) + "\n",
  );
}
module.exports = { resolveDraft, select };
