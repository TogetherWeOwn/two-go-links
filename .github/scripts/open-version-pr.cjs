// Opens the pull request that records a released version on main. Each run starts from what the
// remote holds, so running it again after a failure at any step finishes the job.
const { execFileSync } = require("node:child_process");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { resolveStableMetadata } = require("./resolve-release.cjs");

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
  const match = /^(\d+\.\d+\.\d+)(?:[.-]([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(version);
  if (!match) throw new Error(`Invalid release version: ${version}`);
  return { core: match[1].split(".").map(BigInt), pre: match[2]?.split(".") };
}

function compare(left, right) {
  for (const [i, value] of left.core.entries()) {
    if (value !== right.core[i]) return value > right.core[i] ? 1 : -1;
  }
  // For equal cores a final release follows all its prereleases.
  if (!left.pre || !right.pre) return Number(!left.pre) - Number(!right.pre);
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
    const a = left.pre[i];
    const b = right.pre[i];
    if (a === b) continue;
    const numericA = /^\d+$/.test(a);
    const numericB = /^\d+$/.test(b);
    if (numericA !== numericB) return numericA ? -1 : 1;
    if (!numericA) return a > b ? 1 : -1;
    if (BigInt(a) !== BigInt(b)) return BigInt(a) > BigInt(b) ? 1 : -1;
  }
  return left.pre.length - right.pre.length;
}

function stillCurrent({ tag, version, target }) {
  git("fetch", "--quiet", "origin", `refs/heads/${BASE}`);
  const recorded = JSON.parse(git("show", "FETCH_HEAD:package.json")).version;
  const rows = run("gh", [
    "api",
    "repos/{owner}/{repo}/releases?per_page=100",
    "--paginate",
    "--jq",
    ".[] | {tag_name,draft,prerelease} | @json",
  ]);
  const published = rows
    .split("\n")
    .filter(Boolean)
    .map((row) => JSON.parse(row))
    .filter((release) => release.draft === false);
  if (!published.some((r) => r.tag_name === tag && r.prerelease === Boolean(target.pre)))
    throw new Error(`No matching published release ${tag}.`);
  const stable = published.filter((r) => r.prerelease === false);
  const newer = published.find(({ tag_name: name, prerelease }) => {
    if (prerelease) {
      // Only a competing candidate for this core can supersede a prerelease.
      if (!target.pre || !/^v\d+\.\d+\.\d+[.-]/.test(name) || /-(nightly|preview)\./.test(name))
        return false;
      const candidate = parts(name.slice(1));
      return (
        candidate.core.every((value, i) => value === target.core[i]) &&
        compare(candidate, target) > 0
      );
    }
    if (!/^v\d+\.\d+\.\d+$/.test(name)) throw new Error(`Unexpected stable tag: ${name}`);
    return compare(parts(name.slice(1)), target) > 0;
  });
  if (newer) {
    console.log(`Skipping ${version}. GitHub already published ${newer.tag_name}.`);
    return false;
  }
  // Before the first stable release, package.json carried an unreleased placeholder (#14).
  const initial = recorded === "0.1.0" && tag === "v0.0.1" && stable.length === 1;
  if (!initial && compare(parts(recorded), target) >= 0) {
    console.log(`Skipping ${version}. ${BASE} already records ${recorded}.`);
    return false;
  }
  return true;
}

async function ensurePullRequest(branch, title, body, retryMs, release) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const args = ["pr", "create", "--base", BASE, "--head", branch];
      const existing = findPullRequest(branch);
      if (existing) return existing;
      if (!stillCurrent(release)) return;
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
  const resolved = resolveStableMetadata([], { version: tag, fromTag: true });
  if (resolved.tag !== tag || resolved.package_version !== version)
    throw new Error("Release tag and version disagree.");
  const release = { tag, version, target: parts(version) };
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
    if (!stillCurrent(release)) return;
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
    if (!stillCurrent(release)) return;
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
  const url = await ensurePullRequest(branch, title, body, retryMs, release);
  if (url) console.log(`Version pull request: ${url}`);
}

if (require.main === module) {
  main(process.env).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
