const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { delimiter, dirname, join } = require("node:path");
const { test } = require("node:test");

const { resolveReleaseMetadata, resolveStableMetadata } = require("./resolve-release.cjs");
const ROOT = join(__dirname, "..", "..");
const SCRIPT = join(__dirname, "open-version-pr.cjs");
const TAG = "v987.6.5";
const VERSION = "987.6.5";
const BRANCH = `release/record-${TAG}`;
// A git hook exports GIT_DIR and friends, which would point these tests at the real checkout.
const CLEAN_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
);
const IDENTITY = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.test",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

// Stands in for GitHub: pull requests live in a JSON file. `failCreates` rejects that many
// creates, and `loseReply` opens the pull request but reports a failure.
const FAKE_GH = `#!${process.execPath}
const fs = require("node:fs");
const [group, command, ...rest] = process.argv.slice(2);
const flag = (name) => rest[rest.indexOf(name) + 1];
const state = JSON.parse(fs.readFileSync(process.env.FAKE_GH_STATE, "utf8"));
const save = () => fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(state));
const fail = (message) => { save(); console.error(message); process.exit(1); };
if (group === "api" && command === "repos/{owner}/{repo}/releases?per_page=100") {
  if (!rest.includes("--paginate")) fail("missing pagination");
  if (state.apiError) fail("HTTP 503");
  if (rest.includes("--slurp")) console.log(JSON.stringify(state.pages));
  else if (flag("--jq") === ".[] | {tag_name,draft,prerelease} | @json") {
    for (const {tag_name, draft, prerelease} of state.pages.flat())
      console.log(JSON.stringify({tag_name, draft, prerelease}));
  } else fail("unexpected release query");
} else if (group !== "pr") fail("unexpected gh " + group);
else if (command === "list") {
  if (state.onList) { state.pages = state.onList; save(); }
  const open = state.prs.filter((pr) => pr.head === flag("--head") && pr.base === flag("--base"));
  console.log(JSON.stringify(open));
} else if (command === "create") {
  if (state.failCreates > 0) {
    state.failCreates -= 1;
    if (state.onFailure) state.pages = state.onFailure;
    fail("HTTP 502");
  }
  const url = "https://github.test/pull/" + (state.prs.length + 1);
  const pr = { url, isCrossRepository: false };
  for (const name of ["head", "base", "title", "body"]) pr[name] = flag("--" + name);
  state.prs.push(pr);
  if (state.loseReply) { state.loseReply = false; fail("connection reset"); }
  save();
  console.log(url);
} else fail("unexpected gh pr " + command);
`;

const stable = (version) => ({ tag_name: `v${version}`, draft: false, prerelease: false });

function setup(t, gh = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), "open-version-pr-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, "work");
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: work,
      encoding: "utf8",
      env: { ...CLEAN_ENV, ...IDENTITY },
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();

  // The fixture is this repository's own version files and version script.
  const patterns = ["*package.json", "*Cargo.toml", "*Cargo.lock", "*set-release-version.cjs"];
  const files = execFileSync("git", ["ls-files", "-z", "--", ...patterns], {
    cwd: ROOT,
    env: CLEAN_ENV,
  });
  for (const file of files.toString().split("\0").filter(Boolean)) {
    fs.mkdirSync(join(work, dirname(file)), { recursive: true });
    fs.copyFileSync(join(ROOT, file), join(work, file));
  }
  execFileSync("git", ["init", "--quiet", "--bare", join(dir, "origin.git")], { env: CLEAN_ENV });
  git("init", "--quiet", "--initial-branch", "main");
  git("remote", "add", "origin", join(dir, "origin.git"));
  git("add", "--all", "--force");
  git("commit", "--quiet", "--message", "base");
  git("push", "--quiet", "origin", "main");

  const statePath = join(dir, "gh.json");
  const state = { prs: [], failCreates: 0, pages: [[stable(VERSION)]], ...gh };
  fs.writeFileSync(statePath, JSON.stringify(state));
  fs.mkdirSync(join(dir, "bin"));
  fs.writeFileSync(join(dir, "bin", "gh"), FAKE_GH, { mode: 0o755 });

  const remote = (branch) => git("ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0];
  const commit = (file, text) => {
    fs.writeFileSync(join(work, file), text);
    git("add", "--force", file);
    git("commit", "--quiet", "--message", `change ${file}`);
  };
  const run = (version = VERSION, tag = `v${version}`) =>
    spawnSync(process.execPath, [SCRIPT], {
      cwd: work,
      encoding: "utf8",
      env: {
        ...CLEAN_ENV,
        // The script must bring its own commit identity, as on a runner.
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}`,
        FAKE_GH_STATE: statePath,
        PR_RETRY_MS: "1",
        RELEASE_TAG: tag,
        RELEASE_VERSION: version,
        GITHUB_SERVER_URL: "https://github.test",
        GITHUB_REPOSITORY: "owner/repo",
        GITHUB_RUN_ID: "42",
      },
    });
  const pulls = () => JSON.parse(fs.readFileSync(statePath, "utf8")).prs;
  const applyVersion = (version = VERSION) =>
    execFileSync(process.execPath, [".github/scripts/set-release-version.cjs", version], {
      cwd: work,
    });
  return { applyVersion, commit, git, pulls, remote, run, work };
}

function assertSucceeded(result) {
  assert.equal(result.status, 0, result.stderr);
}

test("puts the version on its own branch, opens one pull request and leaves main alone", (t) => {
  const repo = setup(t);
  const main = repo.remote("main");
  assertSucceeded(repo.run());

  assert.equal(repo.remote("main"), main);
  const tip = repo.remote(BRANCH);
  assert.equal(repo.git("rev-parse", `${tip}^`), main);
  assert.equal(
    repo.git("log", "-1", "--format=%an|%s", tip),
    `github-actions[bot]|chore(release): prepare ${TAG}`,
  );
  repo.applyVersion();
  assert.equal(
    repo.git("diff", tip),
    "",
    "the branch holds exactly what the version script writes",
  );

  const [pr, ...others] = repo.pulls();
  assert.deepEqual(others, []);
  assert.deepEqual(
    [pr.base, pr.head, pr.title],
    ["main", BRANCH, `chore(release): prepare ${TAG}`],
  );
  assert.match(pr.body, /Approve workflows to run/);
});

test("does nothing when main already records the version", (t) => {
  const repo = setup(t);
  repo.applyVersion();
  repo.git("commit", "--quiet", "--all", "--message", "record");
  repo.git("push", "--quiet", "origin", "main");
  assertSucceeded(repo.run());
  assert.equal(repo.remote(BRANCH), "");
  assert.deepEqual(repo.pulls(), []);
});

test("a second run keeps the branch and pull request, even after main moved", (t) => {
  const repo = setup(t);
  assertSucceeded(repo.run());
  const tip = repo.remote(BRANCH);
  repo.commit("later.txt", "later\n");
  repo.git("push", "--quiet", "origin", "main");
  assertSucceeded(repo.run());
  assert.equal(repo.remote(BRANCH), tip);
  assert.equal(repo.pulls().length, 1);
});

test("keeps a branch that was brought up to date with main", (t) => {
  const repo = setup(t);
  assertSucceeded(repo.run());
  repo.commit("later.txt", "later\n");
  repo.git("push", "--quiet", "origin", "main");
  repo.git("checkout", "--quiet", "--detach", repo.remote(BRANCH));
  repo.git("merge", "--quiet", "--no-edit", "main");
  repo.git("push", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`);
  const tip = repo.remote(BRANCH);
  assertSucceeded(repo.run());
  assert.equal(repo.remote(BRANCH), tip);
  assert.equal(repo.pulls().length, 1);
});

test("retries a failed create", (t) => {
  const repo = setup(t, { failCreates: 2 });
  assertSucceeded(repo.run());
  assert.equal(repo.pulls().length, 1);
});

test("does not open a second pull request when GitHub's reply is lost", (t) => {
  const repo = setup(t, { loseReply: true });
  assertSucceeded(repo.run());
  assert.equal(repo.pulls().length, 1);
});

test("a run that pushed but could not open the pull request fails, and a re-run finishes it", (t) => {
  const repo = setup(t, { failCreates: 3 });
  const failed = repo.run();
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Re-run this job/);
  const tip = repo.remote(BRANCH);
  assert.notEqual(tip, "");
  assert.deepEqual(repo.pulls(), []);

  assertSucceeded(repo.run());
  assert.equal(repo.remote(BRANCH), tip);
  assert.equal(repo.pulls().length, 1);
});

test("refuses a branch that holds anything else and leaves it as it was", (t) => {
  const repo = setup(t);
  assertSucceeded(repo.run());
  repo.git("checkout", "--quiet", "--detach", repo.remote(BRANCH));
  repo.commit("extra.txt", "someone's work\n");
  repo.git("push", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`);
  const tip = repo.remote(BRANCH);
  const result = repo.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /holds changes other than version/);
  assert.equal(repo.remote(BRANCH), tip);
});

test("a fork's pull request from the same branch name does not count", (t) => {
  const fork = { url: "https://github.test/pull/1", isCrossRepository: true };
  const repo = setup(t, { prs: [{ ...fork, head: BRANCH, base: "main" }] });
  assertSucceeded(repo.run());
  assert.equal(repo.pulls().filter((pr) => !pr.isCrossRepository).length, 1);
});

function record(repo, version) {
  repo.applyVersion(version);
  repo.git("commit", "--quiet", "--all", "--message", "record");
  repo.git("push", "--quiet", "origin", "main");
}

const older = stable("0.0.9");
const newer = stable("0.0.10");

test("skips 0.0.9 over released 0.0.10", (t) => {
  const repo = setup(t, { pages: [[older], [newer]] });
  record(repo, "0.0.10");
  assertSucceeded(repo.run("0.0.9"));
  assert.deepEqual(repo.pulls(), []);
  assert.equal(repo.remote("release/record-v0.0.9"), "");
});

test("a stale run skips publication even while main lags", (t) => {
  const repo = setup(t, { pages: [[older], [newer]] });
  assertSucceeded(repo.run("0.0.9"));
  assert.equal(repo.remote("release/record-v0.0.9"), "");
  assert.deepEqual(repo.pulls(), []);
});

test("records 0.0.10 after 0.0.9 despite newer drafts and prereleases", (t) => {
  const draft = { ...stable("0.0.11"), draft: true };
  const preview = { ...stable("1.0.0"), prerelease: true };
  const repo = setup(t, { pages: [[draft, preview, older], [newer]] });
  record(repo, "0.0.9");
  assertSucceeded(repo.run("0.0.10"));
  assert.equal(repo.pulls()[0].head, "release/record-v0.0.10");
});

test("the first stable release replaces the 0.1.0 placeholder as in #14", (t) => {
  const repo = setup(t, { pages: [[stable("0.0.1")]] });
  record(repo, "0.1.0");
  assertSucceeded(repo.run("0.0.1"));
  assert.equal(repo.pulls()[0].head, "release/record-v0.0.1");
});

test("a newer release during PR lookup prevents publication and a stale rerun", (t) => {
  const repo = setup(t, { pages: [[older]], onList: [[newer, older]] });
  assertSucceeded(repo.run("0.0.9"));
  const tip = repo.remote("release/record-v0.0.9");
  assert.notEqual(tip, "");
  assertSucceeded(repo.run("0.0.9"));
  assert.equal(repo.remote("release/record-v0.0.9"), tip);
  assert.deepEqual(repo.pulls(), []);
});

test("a newer release after a failed create stops the retry", (t) => {
  const repo = setup(t, { pages: [[older]], failCreates: 1, onFailure: [[older], [newer]] });
  assertSucceeded(repo.run("0.0.9"));
  assert.deepEqual(repo.pulls(), []);
});

test("missing release evidence fails before pushing", (t) => {
  for (const gh of [{ apiError: true }, { pages: [[]] }]) {
    const repo = setup(t, gh);
    assert.equal(repo.run().status, 1);
    assert.equal(repo.remote(BRANCH), "");
    assert.deepEqual(repo.pulls(), []);
  }
});

test("a lagging release listing cannot roll back main", (t) => {
  const repo = setup(t, { pages: [[older]] });
  record(repo, "0.0.10");
  assertSucceeded(repo.run("0.0.9"));
  assert.equal(repo.remote("release/record-v0.0.9"), "");
  assert.deepEqual(repo.pulls(), []);
});

const rc = (version) => ({ ...stable(version), prerelease: true });

for (const [input, expected, previous] of [
  ["2027.0105.0", "2027.105.0", "2027.99.0"],
  ["0.0.10-rc.1", "0.0.10-rc.1", "0.0.9"],
  ["0.0.10-rc.10", "0.0.10-rc.10", "0.0.10-rc.9"],
  ["0.0.10", "0.0.10", "0.0.10-rc.1"],
]) {
  test(`finalizes ${input} after ${previous} using the resolver outputs`, (t) => {
    const release = resolveStableMetadata([], { version: input });
    const target = release.is_prerelease === "true" ? rc(input) : stable(input);
    const repo = setup(t, { pages: [[target]] });
    record(repo, previous);
    assertSucceeded(repo.run(release.package_version, release.tag));
    const [pr] = repo.pulls();
    assert.equal(pr.head, `release/record-v${input}`);
    assert.ok(pr.body.includes(`/releases/tag/v${input})`));
    const tip = repo.remote(pr.head);
    assert.equal(JSON.parse(repo.git("show", `${tip}:package.json`)).version, expected);
  });
}

test("skips stale normalized tags and prereleases before pushing", (t) => {
  for (const [input, later] of [
    ["2027.0105.0", stable("2027.106.0")],
    ["0.0.10-rc.1", newer],
    ["0.0.10-rc.2", rc("0.0.10-rc.10")],
  ]) {
    const release = resolveStableMetadata([], { version: input });
    const target = release.is_prerelease === "true" ? rc(input) : stable(input);
    const repo = setup(t, { pages: [[target], [later]] });
    assertSucceeded(repo.run(release.package_version, release.tag));
    assert.equal(repo.remote(`release/record-${release.tag}`), "");
    assert.deepEqual(repo.pulls(), []);
  }
});

test("rejects malformed or mismatched release evidence", (t) => {
  for (const tag of ["v0.0.10", "vbad", "v0.0.9/extra"]) {
    const repo = setup(t, { pages: [[older, { ...older, tag_name: tag }]] });
    assert.equal(repo.run("0.0.9", tag).status, 1);
    assert.deepEqual(repo.pulls(), []);
  }
});

test("long nightly notes cannot hide a later page during a retry", (t) => {
  const notes = Array.from({ length: 95 }, (_, i) => ({
    ...rc(`0.0.11-nightly.20270101.${i}`),
    body: "x".repeat(12000),
  }));
  const first = [older, ...notes];
  const repo = setup(t, { pages: [first], failCreates: 1, onFailure: [first, [newer]] });
  assertSucceeded(repo.run("0.0.9"));
  assert.notEqual(repo.remote("release/record-v0.0.9"), "");
  assert.deepEqual(repo.pulls(), []);
});

test("main at stable or later candidate blocks a prerelease even if the listing lags", (t) => {
  for (const recorded of ["0.0.10", "0.0.10-rc.11"]) {
    const repo = setup(t, { pages: [[rc("0.0.10-rc.2")]] });
    record(repo, recorded);
    assertSucceeded(repo.run("0.0.10-rc.2"));
    assert.equal(repo.remote("release/record-v0.0.10-rc.2"), "");
    assert.deepEqual(repo.pulls(), []);
  }
});

test("normalized package spelling cannot substitute for the original published tag", (t) => {
  const repo = setup(t, { pages: [[stable("2027.105.0")]] });
  assert.equal(repo.run("2027.105.0", "v2027.0105.0").status, 1);
  assert.equal(repo.remote("release/record-v2027.0105.0"), "");
});

for (const label of ["rc-preview", "rc-nightly", "preview", "nightly"]) {
  test(`a published ${label}.2 supersedes the manual ${label}.1 candidate`, (t) => {
    const input = `0.0.10-${label}.1`;
    const release = resolveStableMetadata([], { version: input });
    const repo = setup(t, { pages: [[rc(input)], [rc(`0.0.10-${label}.2`)]] });
    record(repo, "0.0.9");
    assertSucceeded(repo.run(release.package_version, release.tag));
    assert.deepEqual(repo.pulls(), []);
    assert.equal(repo.remote(`release/record-${release.tag}`), "");
  });
}

test("a later patch candidate stops a failed create retry and a stale rerun", (t) => {
  const input = "0.0.10-rc.1";
  const release = resolveStableMetadata([], { version: input });
  const first = [rc(input)];
  const repo = setup(t, {
    pages: [first],
    failCreates: 1,
    onFailure: [first, [rc("0.0.11-rc.1")]],
  });
  record(repo, "0.0.9");
  assertSucceeded(repo.run(release.package_version, release.tag));
  const branch = `release/record-${release.tag}`;
  const tip = repo.remote(branch);
  assert.notEqual(tip, "");
  assert.deepEqual(repo.pulls(), []);
  assertSucceeded(repo.run(release.package_version, release.tag));
  assert.equal(repo.remote(branch), tip);
  assert.deepEqual(repo.pulls(), []);
});

test("an older candidate and generated builds leave the next patch candidate eligible", (t) => {
  const builds = ["nightly", "preview"].map((channel) => {
    const build = resolveReleaseMetadata({
      baseVersion: "0.0.12",
      channel,
      date: "20270105",
      runNumber: 7,
      sha: "123456789abc",
    });
    return rc(build.version);
  });
  const input = "0.0.11-rc.1";
  const repo = setup(t, { pages: [[rc(input)], [rc("0.0.10-rc.9"), ...builds]] });
  assertSucceeded(repo.run(input));
  assert.equal(repo.pulls()[0].head, `release/record-v${input}`);
});
