const assert = require("node:assert/strict");
const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const YAML = require("yaml");

const dir = join(__dirname, "..", "workflows");
const workflows = readdirSync(dir)
  .filter((file) => /\.ya?ml$/.test(file))
  .map((file) => {
    const raw = readFileSync(join(dir, file), "utf8");
    try {
      const doc = YAML.parse(raw, { merge: true, uniqueKeys: true });
      if (!isPlainObject(doc)) {
        return { file, raw, doc: null, parseError: "workflow must be a YAML mapping" };
      }
      return { file, raw, doc, parseError: null };
    } catch (error) {
      return {
        file,
        raw,
        doc: null,
        parseError: error instanceof Error ? error.message : String(error),
      };
    }
  });

const RUNS_PROJECT_CODE =
  /setup-ci-deps|setup-vp@|\b(?:vp|pnpm|npm|npx|yarn|bun|cargo|uv|pip|poetry|go|make) (?:install|i|ci|run|build|test|exec|sync|get|generate)\b/;
const PRODUCTION_TAG_GUARD = /^startsWith\(\s*github\.ref\s*,\s*'refs\/tags\/production-'\s*\)$/;
const MANUAL_DISPATCH_GUARD =
  /^(?:github\.event_name\s*==\s*'workflow_dispatch'|'workflow_dispatch'\s*==\s*github\.event_name)$/;
const SECRET_REF = /\bsecrets(?:\.|\[)/;
const PR_HEAD_REF =
  /github\.event\.pull_request\.head\.(?:sha|ref)|github\.head_ref|refs\/pull\/[^/\s]+\/(?:head|merge)/;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseWorkflow(raw, file = "new.yml") {
  let doc;
  try {
    doc = YAML.parse(raw, { merge: true, uniqueKeys: true });
  } catch (error) {
    assert.fail(`${file}: invalid YAML: ${error instanceof Error ? error.message : String(error)}`);
  }
  assert.ok(isPlainObject(doc), `${file}: workflow must be a YAML mapping`);
  return { file, raw, doc, parseError: null };
}

function requireDoc(workflow) {
  if (workflow.parseError) assert.fail(`${workflow.file}: invalid YAML: ${workflow.parseError}`);
  assert.ok(isPlainObject(workflow.doc), `${workflow.file}: workflow must be a YAML mapping`);
  return workflow.doc;
}

function workflowJobs(doc, file) {
  if (!Object.hasOwn(doc, "jobs") || doc.jobs === null) return {};
  assert.ok(isPlainObject(doc.jobs), `${file}: jobs must be a YAML mapping`);
  return doc.jobs;
}

function jobSteps(job) {
  return isPlainObject(job) && Array.isArray(job.steps) ? job.steps : [];
}

function containsPattern(value, pattern, seen = new Set()) {
  if (typeof value === "string") return pattern.test(value);
  if (value === null || typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.some((item) => containsPattern(item, pattern, seen));
  return Object.values(value).some((item) => containsPattern(item, pattern, seen));
}

function permissionsCanWrite(permissions) {
  if (permissions === "write-all") return true;
  if (!isPlainObject(permissions)) return false;
  return permissions.contents === "write" || permissions.packages === "write";
}

function jobCanWrite(doc, job) {
  const effective = Object.hasOwn(job, "permissions") ? job.permissions : doc.permissions;
  return permissionsCanWrite(effective) || containsPattern(job, /create-github-app-token/);
}

function jobRunsProjectCode(job) {
  return containsPattern(jobSteps(job), RUNS_PROJECT_CODE);
}

function workflowTriggers(doc, file = "workflow") {
  if (!Object.hasOwn(doc, "on") || doc.on === null) return [];
  if (typeof doc.on === "string") return [doc.on];
  if (Array.isArray(doc.on)) {
    for (const item of doc.on) {
      assert.equal(typeof item, "string", `${file}: trigger entries must be strings`);
    }
    return doc.on;
  }
  if (isPlainObject(doc.on)) return Object.keys(doc.on);
  assert.fail(`${file}: unsupported 'on' trigger shape`);
}

function environmentName(job) {
  if (!isPlainObject(job) || !Object.hasOwn(job, "environment")) return null;
  const env = job.environment;
  if (typeof env === "string") return env;
  if (isPlainObject(env) && typeof env.name === "string") return env.name;
  return "${{ invalid-environment }}";
}

function isProductionJob(job) {
  const name = environmentName(job);
  return name !== null && /production|\$\{\{/i.test(name);
}

function productionJobs(all) {
  return all.flatMap((workflow) => {
    const doc = requireDoc(workflow);
    return Object.entries(workflowJobs(doc, workflow.file))
      .filter(([, job]) => isProductionJob(job))
      .map(([name, job]) => ({ file: workflow.file, name, job, doc }));
  });
}

function collectRefValues(value, out = [], seen = new Set()) {
  if (value === null || typeof value !== "object" || seen.has(value)) return out;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectRefValues(item, out, seen);
    return out;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (key === "ref" && typeof entry === "string") out.push(entry);
    else collectRefValues(entry, out, seen);
  }
  return out;
}

function assertPullRequestTargetPolicy(doc, file) {
  if (!workflowTriggers(doc, file).includes("pull_request_target")) return;
  for (const ref of collectRefValues(doc)) {
    assert.doesNotMatch(ref, PR_HEAD_REF, `${file}: pull_request_target checks out the PR head`);
  }
}

function unwrapExpression(condition, label) {
  assert.equal(typeof condition, "string", `${label}: condition must be a string`);
  if (condition.includes("${{") || condition.includes("}}")) {
    assert.ok(
      condition.startsWith("${{") && condition.endsWith("}}"),
      `${label}: extra characters around expression in condition`,
    );
    const inner = condition.slice(3, -2).trim();
    assert.ok(
      !inner.includes("${{") && !inner.includes("}}"),
      `${label}: nested or multiple expressions in condition`,
    );
    assert.ok(inner.length > 0, `${label}: empty expression in condition`);
    return inner;
  }
  const trimmed = condition.trim();
  assert.ok(trimmed.length > 0, `${label}: condition must not be empty`);
  return trimmed;
}

function assertRerunGuard(doc, file) {
  const [first] = jobSteps(workflowJobs(doc, file).deploy_production);
  assert.ok(isPlainObject(first), `${file}: deploy_production has a first step`);
  const continueOnError = first["continue-on-error"];
  assert.ok(
    continueOnError !== true && continueOnError !== "true",
    `${file}: deploy_production step 0 must fail on rerun`,
  );
  assert.match(
    unwrapExpression(first.if, `${file} deploy_production step 0`),
    /^github\.run_attempt\s*!=\s*1$/,
  );
  assert.equal(typeof first.run, "string");
  assert.match(first.run, /\bexit 1\b/);
}

function isWrappedByParens(expr) {
  if (!expr.startsWith("(") || !expr.endsWith(")")) return false;
  let depth = 0;
  let inQuote = false;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (inQuote) {
      if (ch === "'") {
        if (expr[i + 1] === "'") i += 1;
        else inQuote = false;
      }
      continue;
    }
    if (ch === "'") {
      inQuote = true;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0 && i < expr.length - 1) return false;
    }
  }
  return depth === 0;
}

function requiredConjuncts(condition, label) {
  const expr = unwrapExpression(condition, label);
  assert.ok(!expr.includes("||"), `${label}: has a second way in`);
  const parts = [];
  let start = 0;
  let depth = 0;
  let inQuote = false;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (inQuote) {
      if (ch === "'") {
        if (expr[i + 1] === "'") i += 1;
        else inQuote = false;
      }
      continue;
    }
    if (ch === "'") {
      inQuote = true;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      assert.ok(depth >= 0, `${label}: unbalanced parentheses in condition`);
    } else if (depth === 0 && ch === "&" && expr[i + 1] === "&") {
      parts.push(expr.slice(start, i));
      start = i + 2;
      i += 1;
    }
  }
  assert.ok(!inQuote, `${label}: unterminated string in condition`);
  assert.equal(depth, 0, `${label}: unbalanced parentheses in condition`);
  parts.push(expr.slice(start));

  const conjuncts = [];
  for (const part of parts) {
    const trimmed = part.trim();
    assert.ok(trimmed.length > 0, `${label}: empty conjunct in condition`);
    if (isWrappedByParens(trimmed)) {
      conjuncts.push(...requiredConjuncts(trimmed.slice(1, -1), label));
    } else {
      conjuncts.push(trimmed);
    }
  }
  return conjuncts;
}

function assertProductionPolicy(all) {
  for (const workflow of all) {
    const doc = requireDoc(workflow);
    const jobs = workflowJobs(doc, workflow.file);
    const prod = Object.entries(jobs).filter(([, job]) => isProductionJob(job));
    if (prod.length === 0) continue;

    const triggers = workflowTriggers(doc, workflow.file);
    assert.ok(
      triggers.includes("workflow_dispatch"),
      `${workflow.file}: production workflow must allow workflow_dispatch`,
    );
    for (const trigger of triggers) {
      assert.ok(
        trigger === "workflow_dispatch" || trigger === "schedule",
        `${workflow.file}: production workflow has disallowed trigger ${trigger}`,
      );
    }
    const hasSchedule = triggers.includes("schedule");
    if (hasSchedule) {
      assert.ok(
        Object.values(jobs).some((job) => !isProductionJob(job)),
        `${workflow.file}: scheduled workflow with production jobs must keep a non-production job`,
      );
    }
    for (const [name, job] of prod) {
      const label = `${workflow.file} ${name}`;
      const conjuncts = requiredConjuncts(job.if, label);
      assert.ok(
        conjuncts.some((item) => PRODUCTION_TAG_GUARD.test(item)),
        `${label}: missing production- tag guard`,
      );
      if (hasSchedule) {
        assert.ok(
          conjuncts.some((item) => MANUAL_DISPATCH_GUARD.test(item)),
          `${label}: missing workflow_dispatch guard in scheduled workflow`,
        );
      }
    }
  }
}

for (const workflow of workflows) {
  const { file } = workflow;

  test(`${file}: parses as a single valid YAML mapping`, () => {
    requireDoc(workflow);
  });

  test(`${file}: third-party actions are pinned to a full commit SHA`, () => {
    const doc = requireDoc(workflow);
    for (const [name, job] of Object.entries(workflowJobs(doc, file))) {
      const refs = [];
      if (isPlainObject(job) && Object.hasOwn(job, "uses")) refs.push(job.uses);
      for (const step of jobSteps(job)) {
        if (isPlainObject(step) && Object.hasOwn(step, "uses")) refs.push(step.uses);
      }
      for (const ref of refs) {
        assert.equal(typeof ref, "string", `${name}: uses must be a string`);
        // ./ and $/ are actions in this repository; $/ reads them at the workflow's own commit.
        if (ref.startsWith("./") || ref.startsWith("$/") || ref.startsWith("docker://")) continue;
        assert.match(ref, /@[0-9a-f]{40}$/, `${ref} is not pinned to a commit SHA`);
      }
    }
  });

  test(`${file}: permissions are declared, at the top or on every job`, () => {
    const doc = requireDoc(workflow);
    if (Object.hasOwn(doc, "permissions") && doc.permissions !== null) return;
    for (const [name, job] of Object.entries(workflowJobs(doc, file))) {
      assert.ok(
        isPlainObject(job) && Object.hasOwn(job, "permissions") && job.permissions !== null,
        `${name} has no permissions block`,
      );
    }
  });

  test(`${file}: secrets reach steps, never the whole workflow or job`, () => {
    const doc = requireDoc(workflow);
    for (const [key, value] of Object.entries(doc)) {
      if (key === "jobs") continue;
      assert.ok(!containsPattern(value, SECRET_REF), `workflow-level ${key} holds a secret`);
    }
    for (const [name, job] of Object.entries(workflowJobs(doc, file))) {
      if (!isPlainObject(job) || typeof job.uses === "string") continue;
      assert.ok(!containsPattern(job.env, SECRET_REF), `${name} puts a secret in job-level env`);
    }
  });

  test(`${file}: no job both holds a write token and installs or runs project code`, () => {
    const doc = requireDoc(workflow);
    for (const [name, job] of Object.entries(workflowJobs(doc, file))) {
      if (!isPlainObject(job) || typeof job.uses === "string") continue;
      assert.ok(
        !(jobCanWrite(doc, job) && jobRunsProjectCode(job)),
        `${name} can write and runs code`,
      );
    }
  });

  test(`${file}: pull_request_target never checks out the pull request's code`, () => {
    assertPullRequestTargetPolicy(requireDoc(workflow), file);
  });
}

test("every job that checks out code does not keep the token unless it pushes", () => {
  for (const workflow of workflows) {
    const doc = requireDoc(workflow);
    for (const [name, job] of Object.entries(workflowJobs(doc, workflow.file))) {
      for (const step of jobSteps(job)) {
        if (!isPlainObject(step) || typeof step.uses !== "string") continue;
        if (!step.uses.startsWith("actions/checkout@")) continue;
        const persist = isPlainObject(step.with) ? step.with["persist-credentials"] : undefined;
        if (persist === true || persist === "true") {
          assert.ok(
            jobCanWrite(doc, job),
            `${workflow.file} ${name} keeps checkout credentials but never writes`,
          );
        }
      }
    }
  }
});

test("a job gets the production environment only in a manual run on a production- tag", () => {
  for (const [environment, count] of [
    [" production", 1],
    [' "production"', 1],
    ['\n      name: "production"', 1],
    ["\n      url: https://go.two.gg\n      name: production", 1],
    [" { name: production, deployment: false }", 1],
    [" ${{ inputs.target }}", 1],
    ["\n      name: ${{ inputs.target }}", 1],
    [" staging", 0],
    ["\n      name: staging\n      url: https://production.example.com", 0],
  ]) {
    const beforeSteps = `jobs:\n  new:\n    environment:${environment}\n    steps:\n      - run: true\n`;
    const afterSteps = `jobs:\n  new:\n    steps:\n      - run: true\n    environment:${environment}\n`;
    assert.equal(productionJobs([parseWorkflow(beforeSteps)]).length, count, environment);
    assert.equal(productionJobs([parseWorkflow(afterSteps)]).length, count, environment);
  }

  assertProductionPolicy(workflows);

  const found = productionJobs(workflows);
  assert.deepEqual(found.map(({ file, name }) => `${file} ${name}`).sort(), [
    "release.yml deploy_production",
    "rollback.yml rollback",
  ]);

  const release = workflows.find(({ file }) => file === "release.yml");
  const releaseDoc = requireDoc(release);
  const releaseTriggers = workflowTriggers(releaseDoc, "release.yml");
  assert.ok(releaseTriggers.includes("schedule"));
  assert.ok(releaseTriggers.includes("workflow_dispatch"));
  const stagingJob = workflowJobs(releaseDoc, "release.yml").deploy_staging;
  assert.equal(environmentName(stagingJob), "staging");
  assert.equal(isProductionJob(stagingJob), false);
});

test("rejects automatic triggers on Rollback", () => {
  const rollback = workflows.find(({ file }) => file === "rollback.yml");
  const baseDoc = requireDoc(rollback);
  for (const on of [
    { workflow_dispatch: baseDoc.on.workflow_dispatch, schedule: [{ cron: "0 0 * * *" }] },
    { workflow_dispatch: baseDoc.on.workflow_dispatch, push: { branches: ["main"] } },
    { workflow_dispatch: baseDoc.on.workflow_dispatch, create: {} },
    { workflow_dispatch: baseDoc.on.workflow_dispatch, workflow_run: { workflows: ["Release"] } },
    { workflow_dispatch: baseDoc.on.workflow_dispatch, workflow_call: {} },
    { workflow_dispatch: baseDoc.on.workflow_dispatch, release: { types: ["published"] } },
    { workflow_dispatch: baseDoc.on.workflow_dispatch, pull_request: {} },
    ["workflow_dispatch", "create"],
    "push",
  ]) {
    const mutated = { ...structuredClone(baseDoc), on };
    assert.throws(
      () => assertProductionPolicy([{ file: "rollback.yml", raw: "", doc: mutated }]),
      assert.AssertionError,
      JSON.stringify(on),
    );
  }
});

test("rejects an extra unguarded production job wherever environment appears", () => {
  const cases = [
    ["string before steps", "    environment: production\n    steps:\n      - run: true\n"],
    ["string after steps", "    steps:\n      - run: true\n    environment: production\n"],
    ["quoted string after steps", '    steps:\n      - run: true\n    environment: "production"\n'],
    [
      "dynamic string after steps",
      "    steps:\n      - run: true\n    environment: ${{ inputs.target }}\n",
    ],
    [
      "object before steps",
      "    environment:\n      name: production\n    steps:\n      - run: true\n",
    ],
    [
      "object url-first after steps",
      "    steps:\n      - run: true\n    environment:\n      url: https://go.two.gg\n      name: production\n",
    ],
    [
      "flow object after steps",
      "    steps:\n      - run: true\n    environment: { name: production, deployment: false }\n",
    ],
    [
      "dynamic object after steps",
      "    steps:\n      - run: true\n    environment:\n      name: ${{ inputs.target }}\n",
    ],
  ];
  for (const [label, body] of cases) {
    const workflow = parseWorkflow(
      `on:\n  workflow_dispatch:\njobs:\n  extra:\n${body}`,
      "extra.yml",
    );
    assert.throws(() => assertProductionPolicy([workflow]), assert.AssertionError, label);
  }

  for (const [label, condition] of [
    ["missing tag guard", "github.event_name == 'workflow_dispatch'"],
    ["negated tag guard", "!startsWith(github.ref, 'refs/tags/production-')"],
    ["or bypass", "startsWith(github.ref, 'refs/tags/production-') || true"],
    ["mixed literal", "ok ${{ startsWith(github.ref, 'refs/tags/production-') }}"],
    [
      "double expression",
      "${{ github.event_name == 'workflow_dispatch' }} && ${{ startsWith(github.ref, 'refs/tags/production-') }}",
    ],
  ]) {
    const workflow = parseWorkflow(
      `on:\n  workflow_dispatch:\njobs:\n  extra:\n    if: ${JSON.stringify(condition)}\n    steps:\n      - run: true\n    environment:\n      url: https://go.two.gg\n      name: production\n`,
      "bad-if.yml",
    );
    assert.throws(() => assertProductionPolicy([workflow]), assert.AssertionError, label);
  }

  const scheduledMissingDispatch = parseWorkflow(
    [
      "on:",
      "  schedule:",
      '    - cron: "17 9 * * *"',
      "  workflow_dispatch:",
      "jobs:",
      "  staging:",
      "    environment: staging",
      "    steps:",
      "      - run: true",
      "  extra:",
      "    steps:",
      "      - run: true",
      "    environment:",
      "      name: production",
      "    if: startsWith(github.ref, 'refs/tags/production-')",
      "",
    ].join("\n"),
    "scheduled.yml",
  );
  assert.throws(
    () => assertProductionPolicy([scheduledMissingDispatch]),
    assert.AssertionError,
    "scheduled workflow missing workflow_dispatch guard",
  );
});

test("accepts a correctly guarded production job with reordered keys", () => {
  const dispatchOnly = parseWorkflow(
    [
      "on:",
      "  workflow_dispatch:",
      "jobs:",
      "  deploy:",
      "    steps:",
      "      - run: true",
      "    environment:",
      "      url: https://go.two.gg",
      "      name: production",
      "    if: >-",
      "      startsWith(github.ref, 'refs/tags/production-') &&",
      "      github.repository == 'TogetherWeOwn/two-go-links'",
      "",
    ].join("\n"),
    "dispatch.yml",
  );
  assert.doesNotThrow(() => assertProductionPolicy([dispatchOnly]));

  const scheduledWithStaging = parseWorkflow(
    [
      "on:",
      "  schedule:",
      '    - cron: "17 9 * * *"',
      "  workflow_dispatch:",
      "jobs:",
      "  staging:",
      "    environment: staging",
      "    steps:",
      "      - run: true",
      "  deploy:",
      "    steps:",
      "      - run: true",
      "    environment: production",
      "    if: ${{ (startsWith(github.ref, 'refs/tags/production-') && github.event_name == 'workflow_dispatch') && needs.preflight.result == 'success' }}",
      "",
    ].join("\n"),
    "scheduled-ok.yml",
  );
  assert.doesNotThrow(() => assertProductionPolicy([scheduledWithStaging]));
});

test("rejects extra whitespace or newlines around ${{ }} conditions", () => {
  const prodExpr =
    "${{ startsWith(github.ref, 'refs/tags/production-') && github.event_name == 'workflow_dispatch' }}";
  for (const [label, ifBlock] of [
    ["literal block scalar", `    if: |\n      ${prodExpr}`],
    ["folded block scalar", `    if: >\n      ${prodExpr}`],
    ["surrounding spaces", `    if: " ${prodExpr} "`],
  ]) {
    const workflow = parseWorkflow(
      [
        "on:",
        "  schedule:",
        '    - cron: "17 9 * * *"',
        "  workflow_dispatch:",
        "jobs:",
        "  staging:",
        "    environment: staging",
        "    steps:",
        "      - run: true",
        "  deploy:",
        ifBlock,
        "    environment: production",
        "    steps:",
        "      - run: true",
        "",
      ].join("\n"),
      "wrapped-if.yml",
    );
    assert.throws(() => assertProductionPolicy([workflow]), assert.AssertionError, label);
  }

  for (const [label, ifBlock] of [
    ["rerun literal block scalar", "        if: |\n          ${{ github.run_attempt != 1 }}"],
    ["rerun folded block scalar", "        if: >\n          ${{ github.run_attempt != 1 }}"],
    ["rerun surrounding spaces", '        if: " ${{ github.run_attempt != 1 }} "'],
    [
      "rerun continue-on-error",
      "        if: github.run_attempt != 1\n        continue-on-error: true",
    ],
  ]) {
    const workflow = parseWorkflow(
      [
        "jobs:",
        "  deploy_production:",
        "    steps:",
        "      - name: Refuse a rerun",
        ifBlock,
        "        run: exit 1",
        "",
      ].join("\n"),
      "wrapped-rerun.yml",
    );
    assert.throws(
      () => assertRerunGuard(workflow.doc, workflow.file),
      assert.AssertionError,
      label,
    );
  }

  for (const [label, ifBlock] of [
    ["strip literal block scalar", `    if: |-\n      ${prodExpr}`],
    ["strip folded block scalar", `    if: >-\n      ${prodExpr}`],
    [
      "plain literal block scalar",
      "    if: |\n      startsWith(github.ref, 'refs/tags/production-') && github.event_name == 'workflow_dispatch'",
    ],
  ]) {
    const workflow = parseWorkflow(
      [
        "on:",
        "  schedule:",
        '    - cron: "17 9 * * *"',
        "  workflow_dispatch:",
        "jobs:",
        "  staging:",
        "    environment: staging",
        "    steps:",
        "      - run: true",
        "  deploy:",
        ifBlock,
        "    environment: production",
        "    steps:",
        "      - run: true",
        "",
      ].join("\n"),
      "valid-block-if.yml",
    );
    assert.doesNotThrow(() => assertProductionPolicy([workflow]), label);
  }

  for (const [label, ifBlock] of [
    [
      "rerun strip literal block scalar",
      "        if: |-\n          ${{ github.run_attempt != 1 }}",
    ],
    ["rerun plain literal block scalar", "        if: |\n          github.run_attempt != 1"],
  ]) {
    const workflow = parseWorkflow(
      [
        "jobs:",
        "  deploy_production:",
        "    steps:",
        "      - name: Refuse a rerun",
        ifBlock,
        "        run: exit 1",
        "",
      ].join("\n"),
      "valid-rerun.yml",
    );
    assert.doesNotThrow(() => assertRerunGuard(workflow.doc, workflow.file), label);
  }
});

test("rejects pull_request_target PR head refs in reusable jobs and steps", () => {
  for (const [label, jobsYaml] of [
    [
      "reusable job head.sha",
      "  call:\n    uses: ./.github/workflows/ci.yml\n    with:\n      ref: ${{ github.event.pull_request.head.sha }}",
    ],
    [
      "reusable job head.ref",
      "  call:\n    uses: ./.github/workflows/ci.yml\n    with:\n      ref: ${{ github.event.pull_request.head.ref }}",
    ],
    [
      "reusable job github.head_ref",
      "  call:\n    uses: ./.github/workflows/ci.yml\n    with:\n      ref: ${{ github.head_ref }}",
    ],
    [
      "step refs/pull merge",
      "  checkout:\n    runs-on: ubuntu-24.04\n    steps:\n      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803\n        with:\n          ref: refs/pull/19/merge",
    ],
  ]) {
    const workflow = parseWorkflow(
      `on:\n  pull_request_target:\npermissions:\n  contents: read\njobs:\n${jobsYaml}\n`,
      "bad-prt.yml",
    );
    assert.throws(
      () => assertPullRequestTargetPolicy(workflow.doc, workflow.file),
      assert.AssertionError,
      label,
    );
  }

  const safeWorkflow = parseWorkflow(
    [
      "on:",
      "  pull_request_target:",
      "permissions:",
      "  contents: read",
      "jobs:",
      "  call:",
      "    uses: ./.github/workflows/ci.yml",
      "    with:",
      "      ref: ${{ github.event.repository.default_branch }}",
      "",
    ].join("\n"),
    "safe-prt.yml",
  );
  assert.doesNotThrow(() => assertPullRequestTargetPolicy(safeWorkflow.doc, safeWorkflow.file));
});

test("a rerun of a stable release fails before it reads a production secret", () => {
  const release = workflows.find(({ file }) => file === "release.yml");
  assertRerunGuard(requireDoc(release), "release.yml");
});

test("no workflow pushes to main, where changes land through reviewed pull requests", () => {
  for (const workflow of workflows) {
    assert.ok(
      !containsPattern(requireDoc(workflow), /git push[^\n]*\bmain\b/),
      `${workflow.file} pushes to main`,
    );
  }
});
