import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

const production = "two-go-links";
const testWorker = "ts-two-go-links-obsredirect";
const config = JSON.parse(await readFile("wrangler.jsonc", "utf8"));
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const settingsConfirmAttempts = 5;
const settingsConfirmMatches = 2;
const settingsPollMs = 1_000;

async function cloudflare(path, method = "GET", data, allowMissing = false) {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
  assert.match(account ?? "", /^[a-f0-9]{32}$/);
  assert.ok(token, "Cloudflare credential is required");
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${account}/workers/${path}`,
    {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: data === undefined ? undefined : JSON.stringify(data),
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (allowMissing && response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`Cloudflare ${method} failed (HTTP ${response.status})`);
  }
  const envelope = await response.json().catch(() => {
    throw new Error(`Cloudflare ${method} returned invalid JSON (HTTP ${response.status})`);
  });
  if (envelope?.success !== true) {
    throw new Error(`Cloudflare ${method} failed (HTTP ${response.status})`);
  }
  return envelope.result;
}

async function activeVersion() {
  const result = await cloudflare(`scripts/${production}/deployments`);
  const versions = result.deployments[0]?.versions ?? [];
  assert.equal(versions.length, 1, "Expected a single production version");
  assert.equal(versions[0].percentage, 100);
  assert.match(versions[0].version_id, uuid);
  return versions[0].version_id;
}

async function setVersion(version) {
  assert.match(version, uuid);
  await cloudflare(`scripts/${production}/deployments`, "POST", {
    strategy: "percentage",
    versions: [{ version_id: version, percentage: 100 }],
  });
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if ((await activeVersion()) === version) return;
    await delay(1_000);
  }
  throw new Error(`Deployment did not confirm version ${version}`);
}

function validateProfile(profile) {
  const { enabled, head_sampling_rate, redact_query_string, issues, logs, traces } = profile ?? {};
  if (isDeepStrictEqual(profile, { enabled: false })) return profile;

  const hasIssues = profile != null && Object.hasOwn(profile, "issues");
  const validIssues =
    !hasIssues ||
    (issues != null &&
      typeof issues === "object" &&
      !Array.isArray(issues) &&
      typeof issues.enabled === "boolean" &&
      Object.keys(issues).length === 1);
  const validRate = (rate) => Number.isFinite(rate) && rate >= 0 && rate <= 1;
  const validStream = (stream) =>
    typeof stream?.enabled === "boolean" &&
    typeof stream.persist === "boolean" &&
    validRate(stream.head_sampling_rate);
  assert.ok(
    enabled === true &&
      redact_query_string === true &&
      validRate(head_sampling_rate) &&
      validIssues &&
      validStream(logs) &&
      validStream(traces) &&
      logs.invocation_logs === false &&
      Object.keys(profile).length === (hasIssues ? 6 : 5) &&
      Object.keys(logs).length === 4 &&
      Object.keys(traces).length === 3,
    "Unsupported or unsafe telemetry profile",
  );
  if (hasIssues && issues.enabled === false) {
    const { issues: _, ...withoutIssues } = profile;
    return withoutIssues;
  }
  return profile;
}

function parseObservability(observability) {
  if (observability == null || observability.enabled === false) {
    for (const stream of ["logs", "traces", "issues"]) {
      const enabled = observability?.[stream]?.enabled;
      assert.ok(
        enabled === undefined || enabled === false,
        "Telemetry stream enabled with telemetry off",
      );
    }
    return { enabled: false };
  }
  return validateProfile(observability);
}

async function readObservability(worker) {
  const { observability } = await cloudflare(`scripts/${worker}/script-settings`);
  return parseObservability(observability);
}

function assertProfile(actual, expected) {
  assert.ok(isDeepStrictEqual(actual, expected), "Telemetry profile did not match");
}

async function confirmObservability(expected) {
  let matches = 0;
  for (let attempt = 0; attempt < settingsConfirmAttempts; attempt += 1) {
    if (isDeepStrictEqual(await readObservability(production), expected)) {
      matches += 1;
      if (matches >= settingsConfirmMatches) return;
    } else {
      matches = 0;
    }
    if (attempt + 1 < settingsConfirmAttempts) await delay(settingsPollMs);
  }
  throw new Error("Telemetry profile did not match");
}

async function setObservability(observability) {
  const settings = observability.enabled
    ? { ...observability, issues: observability.issues ?? { enabled: false } }
    : {
        enabled: false,
        redact_query_string: true,
        issues: { enabled: false },
        logs: { enabled: false, invocation_logs: false },
        traces: { enabled: false },
      };
  const result = await cloudflare(`scripts/${production}/script-settings`, "PATCH", {
    observability: settings,
  });
  if (result?.observability !== undefined) {
    assertProfile(parseObservability(result.observability), observability);
  }
  await confirmObservability(observability);
}

async function readRollback(file) {
  const { version, observability, candidate } = JSON.parse(await readFile(file, "utf8"));
  assert.match(version, uuid);
  return { version, observability: validateProfile(observability), candidate };
}

async function restore({ version, observability }, { unconfirmedWrite = false } = {}) {
  let settingsRestored = false;
  try {
    await setObservability(observability);
    if (unconfirmedWrite) {
      throw new Error("Telemetry readback never confirmed the earlier settings write");
    }
    settingsRestored = true;
    console.log("Rollback telemetry settings restored and verified");
  } catch (error) {
    console.error("Rollback telemetry settings restore failed:", error.message);
  }

  try {
    await setVersion(version);
  } catch (error) {
    throw new Error("Rollback Worker version restore failed", { cause: error });
  }
  console.log(`Rollback Worker version restored at 100%: ${version}`);

  try {
    await smoke("go.two.gg");
  } catch (error) {
    throw new Error("Rollback redirect verification failed", { cause: error });
  }
  console.log("Rollback redirects verified");

  if (!settingsRestored) {
    throw new Error("Rollback incomplete: telemetry settings could not be verified");
  }
}

async function smoke(host, waitForHostname = false) {
  const marker = `redirect-smoke-${randomUUID()}`;
  for (const method of ["GET", "HEAD"]) {
    for (const [path, source] of [
      ["/join", "go_join"],
      ["/release-check", "go_fallback"],
    ]) {
      let response;
      for (let attempt = 1; ; attempt += 1) {
        response = await fetch(`https://${host}${path}?source=${marker}`, {
          method,
          redirect: "manual",
          signal: AbortSignal.timeout(15_000),
          headers: {
            Referer: `https://example.invalid/?reference=${marker}`,
            "User-Agent": "two-go-links-release-smoke/1.0",
          },
        });
        // A newly deployed workers.dev hostname can briefly return an edge 404.
        if (
          !waitForHostname ||
          attempt === 6 ||
          response.status !== 404 ||
          response.headers.has("x-robots-tag")
        )
          break;
        await response.body?.cancel();
        await delay(3_000);
      }
      console.log(`${method} ${path} marker=${marker} ray=${response.headers.get("cf-ray")}`);
      assert.equal(response.status, 302);
      const expected = {
        location: `https://togetherweown.com/join?source=${source}`,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "x-robots-tag": "noindex, nofollow",
        "set-cookie": null,
      };
      for (const [name, value] of Object.entries(expected)) {
        assert.equal(response.headers.get(name), value, name);
      }
    }
  }
}

const [command, argument] = process.argv.slice(2);
switch (command) {
  case "stage-config": {
    assert.ok(["qualify", "stage"].includes(argument));
    const name = argument === "qualify" ? testWorker : "two-go-links-staging";
    const subdomain = process.env.WORKERS_DEV_SUBDOMAIN ?? "";
    assert.match(subdomain, /^[a-z0-9-]+$/);
    const host = `${name}.${subdomain}.workers.dev`;
    await writeFile(
      "wrangler.stage.json",
      JSON.stringify({
        ...config,
        name,
        workers_dev: true,
        routes: [],
        analytics_engine_datasets: [],
        vars: { ...config.vars, CANONICAL_HOST: host },
      }),
    );
    console.log(host);
    break;
  }
  case "stage-smoke":
    assertProfile(
      await readObservability(argument.split(".")[0]),
      validateProfile(config.observability),
    );
    await smoke(argument, true);
    break;
  case "snapshot": {
    const version = await activeVersion();
    assert.equal(version, process.env.EXPECTED_VERSION, "Production changed since approval");
    validateProfile(config.observability);
    const observability = await readObservability(production);
    await writeFile("rollback.json", JSON.stringify({ version, observability }));
    // Keep script settings out of version uploads. Promotion reconciles them after the switch.
    const { observability: _, ...uploadConfig } = config;
    await writeFile("wrangler.release.json", JSON.stringify(uploadConfig));
    break;
  }
  case "promote": {
    const rollback = await readRollback("rollback.json");
    const { version, observability } = rollback;
    const desired = validateProfile(config.observability);
    assert.equal(await activeVersion(), version, "Production changed since snapshot");
    assertProfile(await readObservability(production), observability);
    assert.match(argument, uuid);
    const candidate = await cloudflare(`scripts/${production}/versions/${argument}`);
    assert.equal(candidate.annotations?.["workers/tag"], process.env.GITHUB_SHA);
    console.log(`Prior version ${version}, candidate ${argument}`);
    let settingsAttempted = false;
    let settingsConfirmed = false;
    try {
      await setVersion(argument);
      settingsAttempted = true;
      await setObservability(desired);
      settingsConfirmed = true;
      await smoke("go.two.gg");
    } catch (error) {
      console.error("Production deployment failed:", error.message);
      const current = await activeVersion();
      assert.ok(
        [version, argument].includes(current),
        "Another version is serving; verify before rollback",
      );
      await restore(rollback, {
        unconfirmedWrite:
          settingsAttempted && !settingsConfirmed && !isDeepStrictEqual(desired, observability),
      });
      throw error;
    }
    break;
  }
  case "rollback": {
    const rollback = await readRollback(argument);
    const { candidate } = rollback;
    assert.match(candidate, uuid);
    assert.equal(
      candidate,
      process.env.EXPECTED_VERSION,
      "Rollback artifact is for a different candidate",
    );
    assert.equal(
      await activeVersion(),
      process.env.EXPECTED_VERSION,
      "Production changed since approval",
    );
    await restore(rollback);
    break;
  }
  case "sweep": {
    const scripts = await cloudflare("scripts");
    const metadata = scripts.find((script) => script.id === testWorker);
    const domains = await cloudflare("domains");
    const attached = domains.filter((domain) => domain.service === testWorker);
    // This repo has one named acceptance site. Keep it until readback or 24h idle.
    if (!metadata && attached.length === 0) break;
    const age = Date.now() - Date.parse(metadata?.created_on);
    const idle = Date.now() - Date.parse(metadata?.modified_on);
    if (argument === "cleanup" || attached.length || idle >= 86_400_000 || age >= 259_200_000) {
      for (const domain of attached)
        await cloudflare(`domains/${domain.id}`, "DELETE", undefined, true);
      await cloudflare(`scripts/${testWorker}`, "DELETE", undefined, true);
    }
    assert.equal(attached.length, 0, "Test site had a custom domain and was removed");
    break;
  }
  default:
    throw new Error(`Unknown release command ${command}`);
}
