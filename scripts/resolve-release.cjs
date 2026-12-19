const { execFileSync } = require("node:child_process");
const { appendFileSync } = require("node:fs");
const web = "repos/Loco-CTO/zenstream";
const api = (path) =>
  JSON.parse(
    execFileSync("gh", ["api", path], {
      encoding: "utf8",
      maxBuffer: 16777216,
    }),
  );
const tagPattern = /^v\d+\.\d+\.\d+(-rc\.[1-9]\d*)?$/;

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

if (require.main === module) {
  const {
    GITHUB_EVENT_NAME: event,
    GITHUB_REPOSITORY: repo,
    WEB_TAG,
    WEB_SHA,
    DESKTOP_VERSION,
  } = process.env;
  let builds;
  if (
    ["push", "pull_request"].includes(event) ||
    process.env.VERIFY_ONLY === "true"
  ) {
    let sha = api(web + "/commits/main").sha;
    if (!hasRenderer(sha) && process.env.BOOTSTRAP_WEB_SHA) {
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
module.exports = { select };
