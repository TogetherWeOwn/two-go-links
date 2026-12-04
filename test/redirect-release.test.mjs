import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const prior = "11111111-1111-1111-1111-111111111111";
const candidate = "22222222-2222-2222-2222-222222222222";
const config = new URL("../wrangler.jsonc", import.meta.url);
const script = fileURLToPath(new URL("../.github/scripts/redirect-release.mjs", import.meta.url));
const stub = fileURLToPath(new URL("./fixtures/redirect-release-fetch.mjs", import.meta.url));

async function release(t, operation, failures = "") {
  const cwd = await mkdtemp(join(tmpdir(), "redirect-release-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await copyFile(config, join(cwd, "wrangler.jsonc"));
  await writeFile(join(cwd, "rollback.json"), JSON.stringify({ version: prior }));
  const result = spawnSync(process.execPath, [
    "--import", stub, script, operation, operation === "promote" ? candidate : prior,
  ], {
    cwd,
    env: {
      CLOUDFLARE_ACCOUNT_ID: "0".repeat(32),
      CLOUDFLARE_API_TOKEN: "fixture-placeholder",
      EXPECTED_VERSION: candidate,
      FIXTURE_FAILURES: failures,
      GITHUB_SHA: "a".repeat(40),
    },
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.ifError(result.error);
  const { stdout, stderr, status } = result;
  return { stdout, stderr, status };
}

function assertRecovered({ stdout }) {
  const start = stdout.indexOf("fixture settings PATCH enabled=false");
  assert.ok(start >= 0, stdout);
  const restore = stdout.slice(start);
  assert.match(restore, new RegExp(`fixture version POST ${prior}\\nfixture version GET ${prior}`));
  for (const method of ["GET", "HEAD"]) {
    for (const path of ["/join", "/release-check"]) {
      assert.ok(restore.includes(`fixture smoke ${prior} ${method} ${path}`), restore);
    }
  }
  assert.match(restore, /Rollback Worker version restored at 100%/);
  assert.match(restore, /Rollback redirects verified/);
}

test("failed promotion restores and verifies the prior Worker when the telemetry PATCH fails", async (t) => {
  const result = await release(t, "promote", "settings-patch");
  assert.equal(result.status, 1);
  assert.match(result.stdout, new RegExp(`fixture smoke ${candidate} GET /join`));
  assert.match(result.stderr, /Production deployment failed/);
  assertRecovered(result);
  assert.match(result.stderr, /Rollback telemetry settings restore failed: Cloudflare PATCH failed \(HTTP 503\)/);
  assert.match(result.stderr, /Rollback incomplete: telemetry settings could not be verified/);
});

test("manual rollback restores redirects when telemetry readback fails", async (t) => {
  const result = await release(t, "rollback", "settings-read");
  assert.equal(result.status, 1);
  assert.match(result.stdout, /fixture settings GET enabled=false/);
  assert.match(result.stderr, /Rollback telemetry settings restore failed/);
  assertRecovered(result);
});

test("a successful manual rollback verifies both settings and redirects", async (t) => {
  const result = await release(t, "rollback");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Rollback telemetry settings restored and verified/);
  assertRecovered(result);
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
