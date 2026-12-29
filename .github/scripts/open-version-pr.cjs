// Opens the pull request that records a released version on main. Each run starts from what the
// remote holds, so running it again after a failure at any step finishes the job.
const { execFileSync } = require("node:child_process");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const BASE = "main";
const PR_ATTEMPTS = 3;
const BOT = {
  name: "github-actions[bot]",
  email: "41898282+github-actions[bot]@users.noreply.github.com",
};

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    ...options,
  }).trim();
}

const git = (...args) => run("git", args);
const treeOf = (commit) => git("rev-parse", `${commit}^{tree}`);

// The tree `commit` has once this repository's version script has run on it.
function versionedTree(commit, version) {
  const dir = mkdtempSync(join(tmpdir(), "release-version-"));
  try {
    git("worktree", "add", "--quiet", "--detach", dir, commit);
    run(process.execPath, [".github/scripts/set-release-version.cjs", version], { cwd: dir });
    git("-C", dir, "add", "--update");
    return git("-C", dir, "write-tree");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    git("worktree", "prune");
  }
}

function holdsOnlyVersion(tip, main, version) {
  let base;
  try {
    base = git("merge-base", main, tip);
  } catch {
    return false; // no shared history
  }
  return versionedTree(base, version) === treeOf(tip);
}

// `--head` also matches a fork's branch of the same name, which is not this pull request.
function findPullRequest(branch) {
  const args = ["pr", "list", "--head", branch, "--base", BASE, "--state", "open"];
  const found = run("gh", [...args, "--limit", "100", "--json", "url,isCrossRepository"]);
  return JSON.parse(found).find((pr) => !pr.isCrossRepository)?.url;
}

function parts(version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Invalid stable version: ${version}`);
  return version.split(".").map(BigInt);
}

function isNewer(version, target) {
  const values = parts(version);
  const index = values.findIndex((value, i) => value !== target[i]);
  return index !== -1 && values[index] > target[index];
}

function stillCurrent(version) {
  const target = parts(version);
  git("fetch", "--quiet", "origin", `refs/heads/${BASE}`);
  const recorded = JSON.parse(git("show", "FETCH_HEAD:package.json")).version;
  const pages = run("gh", [
    "api",
    "repos/{owner}/{repo}/releases?per_page=100",
    "--paginate",
    "--slurp",
  ]);
  const published = JSON.parse(pages)
    .flat()
    .filter((release) => release.draft === false && release.prerelease === false)
    .map((release) => release.tag_name);
  if (!published.includes(`v${version}`))
    throw new Error(`No published stable release v${version}.`);
  const newer = published.find((tag) => {
    if (!tag.startsWith("v")) throw new Error(`Unexpected stable tag: ${tag}`);
    return isNewer(tag.slice(1), target);
  });
  if (newer) {
    console.log(`Skipping ${version}. GitHub already published ${newer}.`);
    return false;
  }
  // Before the first stable release, package.json carried an unreleased placeholder (#14).
  const initial = recorded === "0.1.0" && version === "0.0.1" && published.length === 1;
  if (!initial && (recorded === version || isNewer(recorded, target))) {
    console.log(`Skipping ${version}. ${BASE} already records ${recorded}.`);
    return false;
  }
  return true;
}

async function ensurePullRequest(branch, title, body, retryMs, version) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const args = ["pr", "create", "--base", BASE, "--head", branch];
      const existing = findPullRequest(branch);
      if (existing) return existing;
      if (!stillCurrent(version)) return;
      return run("gh", [...args, "--title", title, "--body", body]);
    } catch (error) {
      if (attempt === PR_ATTEMPTS) {
        throw new Error(`${branch} is pushed but has no pull request. Re-run this job.`, {
          cause: error,
        });
      }
      await new Promise((resolve) => setTimeout(resolve, attempt * retryMs));
    }
  }
}

function pullRequestBody({ tag, version, repositoryUrl, runId }) {
  return `Records \`${version}\` in the version files after the stable release [${tag}](${repositoryUrl}/releases/tag/${tag}).

- CI waits for approval, because a workflow opened this pull request. Someone with write access selects **Approve workflows to run**. The wait expires after 30 days.
- It needs the same review as any other change.
- Close it if \`${BASE}\` already records a later version.

Opened by [this release run](${repositoryUrl}/actions/runs/${runId}).
`;
}

async function main(env) {
  const { RELEASE_TAG: tag, RELEASE_VERSION: version } = env;
  if (!tag || !version) throw new Error("RELEASE_TAG and RELEASE_VERSION are required.");
  if (tag !== `v${version}`) throw new Error("Release tag and version disagree.");
  const branch = `release/record-${tag}`;
  const title = `chore(release): prepare ${tag}`;

  git("fetch", "--quiet", "origin", `+refs/heads/${BASE}:refs/remotes/origin/${BASE}`);
  const base = git("rev-parse", `refs/remotes/origin/${BASE}`);
  const tree = versionedTree(base, version);
  if (tree === treeOf(base)) {
    console.log(`${BASE} already records ${version}.`);
    return;
  }

  const tip = git("ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0];
  if (tip) {
    if (!stillCurrent(version)) return;
    git("fetch", "--quiet", "origin", `refs/heads/${branch}`);
    if (!holdsOnlyVersion(tip, base, version)) {
      throw new Error(
        `${branch} holds changes other than version ${version}. Nothing was pushed. Delete or rename that branch, then re-run this job.`,
      );
    }
    console.log(`Reusing ${branch} at ${tip}.`);
  } else {
    const commit = run("git", ["commit-tree", tree, "-p", base, "-m", title], {
      env: {
        ...env,
        GIT_AUTHOR_NAME: BOT.name,
        GIT_AUTHOR_EMAIL: BOT.email,
        GIT_COMMITTER_NAME: BOT.name,
        GIT_COMMITTER_EMAIL: BOT.email,
      },
    });
    if (!stillCurrent(version)) return;
    // Without force, a branch that appeared since the lookup makes this fail.
    git("push", "--quiet", "origin", `${commit}:refs/heads/${branch}`);
  }

  const body = pullRequestBody({
    tag,
    version,
    repositoryUrl: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}`,
    runId: env.GITHUB_RUN_ID,
  });
  const retryMs = Number(env.PR_RETRY_MS ?? 5_000);
  const url = await ensurePullRequest(branch, title, body, retryMs, version);
  if (url) console.log(`Version pull request: ${url}`);
}

if (require.main === module) {
  main(process.env).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
