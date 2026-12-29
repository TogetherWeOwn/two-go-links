import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const prior = "11111111-1111-1111-1111-111111111111";
const candidate = "22222222-2222-2222-2222-222222222222";
const worker = "/client/v4/accounts/00000000000000000000000000000000/workers/scripts/two-go-links";
const failures = process.env.FIXTURE_FAILURES.split(",").filter(Boolean);
const staleDirective = failures.find((entry) => entry.startsWith("stale-reads="));
const staleLimit = staleDirective
  ? staleDirective.slice("stale-reads=".length) === "infinity"
    ? Infinity
    : Number(staleDirective.slice("stale-reads=".length))
  : 0;
const stateFile = process.env.FIXTURE_STATE_FILE;
const initialState =
  stateFile && existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : undefined;
let active = initialState?.active ?? (process.argv[2] === "rollback" ? candidate : prior);
let observability = initialState?.observability ?? JSON.parse(process.env.FIXTURE_PROFILE);
let restoring = false;
let writes = 0;
let staleProfile;
let staleReadsRemaining = 0;
let queuedGets = [];

function saveState() {
  if (stateFile) {
    writeFileSync(stateFile, JSON.stringify({ active, observability }));
  }
}

function success(result) {
  return Response.json({ success: true, result });
}

function unavailable() {
  return Response.json({ success: false }, { status: 503 });
}

globalThis.fetch = async (input, options) => {
  const url = new URL(input);
  const method = options.method;
  if (url.origin === "https://api.cloudflare.com") {
    if (url.pathname === `${worker}/versions/${candidate}` && method === "GET") {
      return success({ annotations: { "workers/tag": process.env.GITHUB_SHA } });
    }
    if (url.pathname === `${worker}/script-settings`) {
      if (method === "PATCH") {
        const next = JSON.parse(options.body).observability;
        const previous = observability;
        writes += 1;
        restoring = process.argv[2] === "rollback" || writes > 1;
        console.log(`fixture settings PATCH ${JSON.stringify(next)}`);
        if (restoring && failures.includes("settings-patch")) {
          return new Response("Service unavailable", { status: 503 });
        }
        if (failures.includes("keep-issues-on") && observability?.issues?.enabled === true) {
          observability = { ...next, issues: { enabled: true } };
        } else {
          observability =
            next.issues === undefined && observability?.issues !== undefined
              ? { ...next, issues: observability.issues }
              : next;
        }
        saveState();
        if (writes === 1 && failures.includes("interrupt-after-write")) {
          process.exit(137);
        }
        if (
          writes === 1 &&
          process.argv[2] === "promote" &&
          failures.includes("promote-patch-drop")
        ) {
          return new Response("Service unavailable", { status: 503 });
        }
        if (writes === 1 && staleLimit > 0) {
          staleProfile = previous;
          staleReadsRemaining = staleLimit;
        }
        if (writes === 1 && process.argv[2] === "rollback" && failures.includes("rollback-flap")) {
          queuedGets = [observability, previous];
        }
        return success({});
      }
      assert.equal(method, "GET");
      let reported = observability;
      if (queuedGets.length > 0) {
        reported = queuedGets.shift();
      } else if (staleReadsRemaining > 0) {
        reported = staleProfile;
        staleReadsRemaining -= 1;
      }
      if (failures.includes("omit-disabled-issues") && reported?.issues?.enabled === false) {
        const { issues: _, ...withoutIssues } = reported;
        reported = withoutIssues;
      }
      console.log(`fixture settings GET ${JSON.stringify(reported)}`);
      if (restoring && failures.includes("settings-read")) return unavailable();
      return success({ observability: reported });
    }
    if (url.pathname === `${worker}/deployments`) {
      if (method === "POST") {
        const { strategy, versions } = JSON.parse(options.body);
        assert.equal(strategy, "percentage");
        const next = versions[0].version_id;
        assert.deepEqual(versions, [{ version_id: next, percentage: 100 }]);
        assert.ok([prior, candidate].includes(next));
        console.log(`fixture version POST ${next}`);
        if (next === prior && failures.includes("version-write")) return unavailable();
        active = next;
        saveState();
        return success({});
      }
      assert.equal(method, "GET");
      console.log(`fixture version GET ${active}`);
      if (restoring && active === prior && failures.includes("version-read")) return unavailable();
      return success({ deployments: [{ versions: [{ version_id: active, percentage: 100 }] }] });
    }
  }
  if (url.origin === "https://go.two.gg") {
    assert.ok(["/join", "/release-check"].includes(url.pathname));
    assert.equal(options.redirect, "manual");
    console.log(`fixture smoke ${active} ${method} ${url.pathname}`);
    if (
      (active === candidate && !failures.includes("candidate-healthy")) ||
      failures.includes("smoke")
    )
      return unavailable();
    const source = url.pathname === "/join" ? "go_join" : "go_fallback";
    return new Response(null, {
      status: 302,
      headers: {
        location: `https://togetherweown.com/join?source=${source}`,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "x-robots-tag": "noindex, nofollow",
      },
    });
  }
  throw new Error(`Unexpected fixture request ${method} ${url.origin}${url.pathname}`);
};
