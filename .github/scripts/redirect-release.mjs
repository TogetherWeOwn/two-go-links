import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const production = "two-go-links";
const testWorker = "ts-two-go-links-obsredirect";
const config = JSON.parse(await readFile("wrangler.jsonc", "utf8"));
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

async function cloudflare(path, method = "GET", data, allowMissing = false) {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
  assert.match(account ?? "", /^[a-f0-9]{32}$/);
  assert.ok(token, "Cloudflare credential is required");
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/workers/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data),
    signal: AbortSignal.timeout(30_000),
  });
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
    if (await activeVersion() === version) return;
    await delay(1_000);
  }
  throw new Error(`Deployment did not confirm version ${version}`);
}

async function verifyObservability(worker, observability) {
  const result = (await cloudflare(`scripts/${worker}/script-settings`)).observability;
  assert.equal(result?.enabled ?? false, observability.enabled);
  if (observability.enabled) {
    assert.equal(result.redact_query_string, true);
    for (const stream of ["logs", "traces"]) {
      for (const [key, value] of Object.entries(observability[stream])) {
        assert.equal(result[stream]?.[key], value);
      }
    }
  }
}

async function setObservability(observability) {
  await cloudflare(`scripts/${production}/script-settings`, "PATCH", { observability });
  await verifyObservability(production, observability);
}

async function restore(version) {
  let settingsRestored = false;
  try {
    await setObservability({ enabled: false });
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
    for (const [path, source] of [["/join", "go_join"], ["/release-check", "go_fallback"]]) {
      let response;
      for (let attempt = 1; ; attempt += 1) {
        response = await fetch(`https://${host}${path}?source=${marker}`, {
          method, redirect: "manual", signal: AbortSignal.timeout(15_000),
          headers: {
            Referer: `https://example.invalid/?reference=${marker}`,
            "User-Agent": "two-go-links-release-smoke/1.0",
          },
        });
        // A newly deployed workers.dev hostname can briefly return an edge 404.
        if (!waitForHostname || attempt === 6 || response.status !== 404 ||
            response.headers.has("x-robots-tag")) break;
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
    await writeFile("wrangler.stage.json", JSON.stringify({
      ...config, name, workers_dev: true, routes: [], analytics_engine_datasets: [],
      vars: { ...config.vars, CANONICAL_HOST: host },
    }));
    console.log(host);
    break;
  }
  case "stage-smoke":
    await verifyObservability(argument.split(".")[0], config.observability);
    await smoke(argument, true);
    break;
  case "snapshot": {
    const version = await activeVersion();
    assert.equal(version, process.env.EXPECTED_VERSION, "Production changed since approval");
    const { observability } = await cloudflare(`scripts/${production}/script-settings`);
    // This release enables telemetry from the existing disabled state.
    assert.equal(observability?.enabled ?? false, false, "Telemetry is already enabled");
    assert.equal(config.observability.redact_query_string, true);
    await writeFile("rollback.json", JSON.stringify({ version, observability: { enabled: false } }));
    // Observability is script-level and is applied explicitly after the version switch.
    const { observability: _, ...uploadConfig } = config;
    await writeFile("wrangler.release.json", JSON.stringify(uploadConfig));
    break;
  }
  case "promote": {
    const { version } = JSON.parse(await readFile("rollback.json", "utf8"));
    assert.equal(await activeVersion(), version, "Production changed since snapshot");
    assert.match(argument, uuid);
    const candidate = await cloudflare(`scripts/${production}/versions/${argument}`);
    assert.equal(candidate.annotations?.["workers/tag"], process.env.GITHUB_SHA);
    console.log(`Prior version ${version}, candidate ${argument}`);
    try {
      await setVersion(argument);
      await setObservability(config.observability);
      await smoke("go.two.gg");
    } catch (error) {
      console.error("Production deployment failed:", error.message);
      const current = await activeVersion();
      assert.ok([version, argument].includes(current), "Another version is serving; verify before rollback");
      await restore(version);
      throw error;
    }
    break;
  }
  case "rollback": {
    assert.match(argument, uuid);
    assert.equal(await activeVersion(), process.env.EXPECTED_VERSION, "Production changed since approval");
    await restore(argument);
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
      for (const domain of attached) await cloudflare(`domains/${domain.id}`, "DELETE", undefined, true);
      await cloudflare(`scripts/${testWorker}`, "DELETE", undefined, true);
    }
    assert.equal(attached.length, 0, "Test site had a custom domain and was removed");
    break;
  }
  default:
    throw new Error(`Unknown release command ${command}`);
}
