import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const prior = "11111111-1111-1111-1111-111111111111";
const candidate = "22222222-2222-2222-2222-222222222222";
const config = new URL("../wrangler.jsonc", import.meta.url);
const expectedDesired = {
  enabled: true,
  head_sampling_rate: 1,
  redact_query_string: true,
  issues: { enabled: true },
  logs: { enabled: true, head_sampling_rate: 1, invocation_logs: false, persist: true },
  traces: { enabled: true, head_sampling_rate: 1, persist: true },
};
const fiveKeyPrior = {
  enabled: true,
  head_sampling_rate: 1,
  redact_query_string: true,
  logs: { enabled: true, head_sampling_rate: 1, invocation_logs: false, persist: true },
  traces: { enabled: true, head_sampling_rate: 1, persist: true },
};
const { observability: desired } = JSON.parse(await readFile(config, "utf8"));
const enabledPrior = {
  ...desired,
  head_sampling_rate: 0.75,
  logs: { ...desired.logs, head_sampling_rate: 0.5 },
  traces: { ...desired.traces, head_sampling_rate: 0.25, persist: false },
};
const script = fileURLToPath(new URL("../scripts/redirect-release.mjs", import.meta.url));
const stub = fileURLToPath(new URL("./fixtures/redirect-release-fetch.mjs", import.meta.url));

async function release(
  t,
  operation,
  failures = "",
  profile = { enabled: false },
  pinned = candidate,
  options = {},
) {
  const cwd = await mkdtemp(join(tmpdir(), "redirect-release-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  if (options.configObservability === undefined) {
    await copyFile(config, join(cwd, "wrangler.jsonc"));
  } else {
    const parsed = JSON.parse(await readFile(config, "utf8"));
    await writeFile(
      join(cwd, "wrangler.jsonc"),
      JSON.stringify({ ...parsed, observability: options.configObservability }),
    );
  }
  const rollbackFile = join(cwd, "rollback.json");
  if (operation === "rollback") {
    await writeFile(
      rollbackFile,
      JSON.stringify({ version: prior, observability: profile, candidate: pinned }),
    );
  }
  const fixture = (command, argument, currentProfile, expectedVersion) => {
    const result = spawnSync(process.execPath, ["--import", stub, script, command, argument], {
      cwd,
      env: {
        CLOUDFLARE_ACCOUNT_ID: "0".repeat(32),
        CLOUDFLARE_API_TOKEN: "fixture-placeholder",
        EXPECTED_VERSION: expectedVersion,
        FIXTURE_FAILURES: failures,
        FIXTURE_PROFILE: JSON.stringify(currentProfile),
        GITHUB_SHA: "a".repeat(40),
      },
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.ifError(result.error);
    const { stdout, stderr, status } = result;
    return { stdout, stderr, status };
  };
  if (operation === "rollback") {
    return fixture(operation, rollbackFile, options.current ?? desired, candidate);
  }
  const snapshot = fixture("snapshot", "", profile, prior);
  if (operation === "snapshot") return { ...snapshot, cwd };
  assert.equal(snapshot.status, 0, snapshot.stderr);
  assert.deepEqual(JSON.parse(await readFile(rollbackFile, "utf8")), {
    version: prior,
    observability: profile,
  });
  return { ...fixture("promote", candidate, profile, prior), cwd };
}

function assertRecovered({ stdout }) {
  assert.match(stdout, new RegExp(`fixture version POST ${prior}\\nfixture version GET ${prior}`));
  for (const method of ["GET", "HEAD"]) {
    for (const path of ["/join", "/release-check"]) {
      assert.ok(stdout.includes(`fixture smoke ${prior} ${method} ${path}`), stdout);
    }
  }
  assert.match(stdout, /Rollback Worker version restored at 100%/);
  assert.match(stdout, /Rollback redirects verified/);
}

test("failed promotion restores and verifies the prior Worker when the telemetry PATCH fails", async (t) => {
  const result = await release(t, "promote", "settings-patch");
  assert.equal(result.status, 1);
  assert.match(result.stdout, new RegExp(`fixture smoke ${candidate} GET /join`));
  assert.match(result.stderr, /Production deployment failed/);
  assertRecovered(result);
  assert.match(
    result.stderr,
    /Rollback telemetry settings restore failed: Cloudflare PATCH failed \(HTTP 503\)/,
  );
  assert.match(result.stderr, /Rollback incomplete: telemetry settings could not be verified/);
});

test("manual rollback restores redirects when telemetry readback fails", async (t) => {
  const result = await release(t, "rollback", "settings-read");
  assert.equal(result.status, 1);
  const disabled = {
    enabled: false,
    redact_query_string: true,
    issues: { enabled: false },
    logs: { enabled: false, invocation_logs: false },
    traces: { enabled: false },
  };
  assert.ok(
    result.stdout.includes(`fixture settings GET ${JSON.stringify(disabled)}`),
    result.stdout,
  );
  assert.match(result.stderr, /Rollback telemetry settings restore failed/);
  assertRecovered(result);
});

test("a successful manual rollback verifies both settings and redirects", async (t) => {
  const result = await release(t, "rollback", "", enabledPrior);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    result.stdout.includes(`fixture settings GET ${JSON.stringify(enabledPrior)}`),
    result.stdout,
  );
  assert.match(result.stdout, /Rollback telemetry settings restored and verified/);
  assertRecovered(result);
});

test("repeat promotion preserves already-enabled telemetry without a settings write", async (t) => {
  const result = await release(t, "promote", "candidate-healthy", desired);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /fixture settings PATCH/);
  assert.match(
    result.stdout,
    new RegExp(`fixture version POST ${candidate}\\nfixture version GET ${candidate}`),
  );
  for (const method of ["GET", "HEAD"]) {
    for (const path of ["/join", "/release-check"]) {
      assert.ok(
        result.stdout.includes(`fixture smoke ${candidate} ${method} ${path}`),
        result.stdout,
      );
    }
  }
});

test("a failed repeat promotion restores the prior version and captured enabled telemetry", async (t) => {
  const result = await release(t, "promote", "", enabledPrior);
  assert.equal(result.status, 1);
  const changed = result.stdout.indexOf(`fixture settings PATCH ${JSON.stringify(desired)}`);
  const restored = result.stdout.indexOf(`fixture settings PATCH ${JSON.stringify(enabledPrior)}`);
  assert.ok(changed >= 0 && restored > changed, result.stdout);
  assert.ok(
    result.stdout.slice(restored).includes(`fixture settings GET ${JSON.stringify(enabledPrior)}`),
    result.stdout,
  );
  assert.match(result.stdout, /Rollback telemetry settings restored and verified/);
  assertRecovered(result);
});

test("snapshot rejects settings that could log request headers", async (t) => {
  const result = await release(t, "snapshot", "", {
    ...desired,
    logs: { ...desired.logs, invocation_logs: true },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unsupported or unsafe telemetry profile/);
  assert.doesNotMatch(result.stdout, /fixture settings PATCH|fixture version POST/);
});

test("snapshot rejects an enabled stream when the top-level telemetry flag is off", async (t) => {
  const result = await release(t, "snapshot", "", { enabled: false, traces: { enabled: true } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Telemetry stream enabled with telemetry off/);
  assert.doesNotMatch(result.stdout, /fixture settings PATCH|fixture version POST/);
});

test("manual rollback rejects an artifact for another candidate before any API requests", async (t) => {
  const result = await release(t, "rollback", "", enabledPrior, prior);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Rollback artifact is for a different candidate/);
  assert.equal(result.stdout, "");
});

test("rollback reports rejected version write and telemetry failures", async (t) => {
  const { status, stdout, stderr } = await release(t, "rollback", "version-write,settings-patch");
  assert.equal(status, 1);
  assert.match(stdout, new RegExp(`fixture version POST ${prior}`));
  assert.match(stderr, /Rollback telemetry settings restore failed/);
  assert.match(stderr, /Rollback Worker version restore failed/);
  assert.doesNotMatch(stdout, /fixture smoke|Rollback Worker version restored/);
});

test("rollback reports an unverified version after a successful deployment write", async (t) => {
  const { status, stdout, stderr } = await release(t, "rollback", "version-read");
  assert.equal(status, 1);
  assert.match(stdout, /Rollback telemetry settings restored and verified/);
  assert.match(stdout, new RegExp(`fixture version POST ${prior}\\nfixture version GET ${prior}`));
  assert.match(stderr, /Rollback Worker version restore failed/);
  assert.doesNotMatch(stdout, /fixture smoke|Rollback Worker version restored/);
});

test("rollback reports a confirmed version and failed redirect smoke", async (t) => {
  const { status, stdout, stderr } = await release(t, "rollback", "smoke");
  assert.equal(status, 1);
  assert.match(stdout, /Rollback Worker version restored at 100%/);
  assert.match(stderr, /Rollback redirect verification failed/);
  assert.doesNotMatch(stdout, /redirects verified/);
});

test("forward promotion upgrades 5-key live profile to 6-key config with Issues on", async (t) => {
  assert.deepEqual(desired, expectedDesired);
  const result = await release(t, "promote", "candidate-healthy", fiveKeyPrior);
  assert.equal(result.status, 0, result.stderr);
  const releaseConfig = JSON.parse(
    await readFile(join(result.cwd, "wrangler.release.json"), "utf8"),
  );
  assert.equal("observability" in releaseConfig, false);
  assert.ok(
    result.stdout.includes(`fixture settings PATCH ${JSON.stringify(expectedDesired)}`),
    result.stdout,
  );
  assert.ok(
    result.stdout.includes(`fixture settings GET ${JSON.stringify(expectedDesired)}`),
    result.stdout,
  );
  assert.ok(result.stdout.includes(`fixture smoke ${candidate} GET /join`), result.stdout);
});

test("failed forward promotion from a 5-key live profile turns Issues back off", async (t) => {
  const result = await release(t, "promote", "", fiveKeyPrior);
  assert.equal(result.status, 1);
  const disabledIssues = { ...fiveKeyPrior, issues: { enabled: false } };
  const changed = result.stdout.indexOf(
    `fixture settings PATCH ${JSON.stringify(expectedDesired)}`,
  );
  const restored = result.stdout.indexOf(
    `fixture settings PATCH ${JSON.stringify(disabledIssues)}`,
  );
  assert.ok(changed >= 0 && restored > changed, result.stdout);
  assert.ok(
    result.stdout
      .slice(restored)
      .includes(`fixture settings GET ${JSON.stringify(disabledIssues)}`),
    result.stdout,
  );
  assert.match(result.stdout, /Rollback telemetry settings restored and verified/);
  assertRecovered(result);
});

test("reverse promotion from 6-key live profile to 5-key config turns Issues off", async (t) => {
  const result = await release(t, "promote", "candidate-healthy", expectedDesired, candidate, {
    configObservability: fiveKeyPrior,
  });
  assert.equal(result.status, 0, result.stderr);
  const disabledIssues = { ...fiveKeyPrior, issues: { enabled: false } };
  assert.ok(
    result.stdout.includes(`fixture settings PATCH ${JSON.stringify(disabledIssues)}`),
    result.stdout,
  );
  assert.ok(
    result.stdout.includes(`fixture settings GET ${JSON.stringify(disabledIssues)}`),
    result.stdout,
  );
});

test("failed reverse promotion restores a 6-key live profile with Issues enabled", async (t) => {
  const result = await release(t, "promote", "", expectedDesired, candidate, {
    configObservability: fiveKeyPrior,
  });
  assert.equal(result.status, 1);
  const disabledIssues = { ...fiveKeyPrior, issues: { enabled: false } };
  const changed = result.stdout.indexOf(`fixture settings PATCH ${JSON.stringify(disabledIssues)}`);
  const restored = result.stdout.indexOf(
    `fixture settings PATCH ${JSON.stringify(expectedDesired)}`,
  );
  assert.ok(changed >= 0 && restored > changed, result.stdout);
  assert.ok(
    result.stdout
      .slice(restored)
      .includes(`fixture settings GET ${JSON.stringify(expectedDesired)}`),
    result.stdout,
  );
  assert.match(result.stdout, /Rollback telemetry settings restored and verified/);
  assertRecovered(result);
});

test("manual rollback to 5-key record disables Issues when echoed or omitted", async (t) => {
  const disabledIssues = { ...fiveKeyPrior, issues: { enabled: false } };
  const echoed = await release(t, "rollback", "", fiveKeyPrior);
  assert.equal(echoed.status, 0, echoed.stderr);
  assert.ok(
    echoed.stdout.includes(`fixture settings PATCH ${JSON.stringify(disabledIssues)}`),
    echoed.stdout,
  );
  assert.ok(
    echoed.stdout.includes(`fixture settings GET ${JSON.stringify(disabledIssues)}`),
    echoed.stdout,
  );
  assert.match(echoed.stdout, /Rollback telemetry settings restored and verified/);
  assertRecovered(echoed);

  const omitted = await release(t, "rollback", "omit-disabled-issues", fiveKeyPrior);
  assert.equal(omitted.status, 0, omitted.stderr);
  assert.ok(
    omitted.stdout.includes(`fixture settings PATCH ${JSON.stringify(disabledIssues)}`),
    omitted.stdout,
  );
  assert.ok(
    omitted.stdout.includes(`fixture settings GET ${JSON.stringify(fiveKeyPrior)}`),
    omitted.stdout,
  );
  assert.match(omitted.stdout, /Rollback telemetry settings restored and verified/);
  assertRecovered(omitted);
});

test("manual rollback to a 5-key record fails if Issues stays enabled after PATCH", async (t) => {
  const result = await release(t, "rollback", "keep-issues-on", fiveKeyPrior);
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /Rollback telemetry settings restore failed: Telemetry profile did not match/,
  );
  assert.match(result.stderr, /Rollback incomplete: telemetry settings could not be verified/);
  assertRecovered(result);
});

test("manual rollback from 5-key live profile restores 6-key record with Issues on", async (t) => {
  const result = await release(t, "rollback", "", expectedDesired, candidate, {
    current: fiveKeyPrior,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    result.stdout.includes(`fixture settings PATCH ${JSON.stringify(expectedDesired)}`),
    result.stdout,
  );
  assert.ok(
    result.stdout.includes(`fixture settings GET ${JSON.stringify(expectedDesired)}`),
    result.stdout,
  );
  assert.match(result.stdout, /Rollback telemetry settings restored and verified/);
  assertRecovered(result);
});

test("snapshot rejects unknown telemetry keys and invalid issues shapes", async (t) => {
  const invalidProfiles = [
    { ...fiveKeyPrior, extra: true },
    { ...expectedDesired, extra: true },
    { ...expectedDesired, issues: { enabled: true, extra: 1 } },
    { ...expectedDesired, issues: { enabled: "true" } },
    { ...expectedDesired, issues: {} },
    { ...expectedDesired, issues: null },
    {
      enabled: true,
      head_sampling_rate: 1,
      redact_query_string: true,
      issues: { enabled: true },
      logs: expectedDesired.logs,
    },
  ];
  const results = await Promise.all(
    invalidProfiles.map(async (invalid) => ({
      invalid,
      result: await release(t, "snapshot", "", invalid),
    })),
  );
  for (const { invalid, result } of results) {
    assert.equal(result.status, 1, JSON.stringify(invalid));
    assert.match(result.stderr, /Unsupported or unsafe telemetry profile/);
    assert.doesNotMatch(result.stdout, /fixture settings PATCH|fixture version POST/);
  }
});

test("snapshot rejects enabled Issues when top-level telemetry is off", async (t) => {
  const result = await release(t, "snapshot", "", { enabled: false, issues: { enabled: true } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Telemetry stream enabled with telemetry off/);
  assert.doesNotMatch(result.stdout, /fixture settings PATCH|fixture version POST/);
});

test("stage-config preserves the exact 6-key observability block", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "redirect-release-stage-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await copyFile(config, join(cwd, "wrangler.jsonc"));
  const result = spawnSync(process.execPath, [script, "stage-config", "stage"], {
    cwd,
    env: { WORKERS_DEV_SUBDOMAIN: "example-sub" },
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const stageConfig = JSON.parse(await readFile(join(cwd, "wrangler.stage.json"), "utf8"));
  assert.deepEqual(stageConfig.observability, expectedDesired);
});
