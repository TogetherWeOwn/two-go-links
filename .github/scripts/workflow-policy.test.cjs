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
  /\bgithub\.(?:event\.pull_request\.(?:head(?:\.(?:sha|ref)\b|\s*\[)|merge_commit_sha\b)|head_ref\b)|\brefs\/pull\/(?:[^/\s]|\$\{\{[\s\S]*?\}\})+\/(?:(?:head|merge)\b|\$\{\{[\s\S]*?\}\}|\{\d+\})/i;
const ALLOWED_RERUN_SHELLS = new Set(["bash", "sh"]);
const SAFE_RERUN_DIAGNOSTIC_COMMANDS = new Set(["echo", "printf", ":"]);
const FORBIDDEN_RERUN_OPERATORS = new Set(["||", "|", "|&", "&", "(", ")", ";;", ";&", ";;&"]);
const FORBIDDEN_RERUN_KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "for",
  "select",
  "while",
  "until",
  "do",
  "done",
  "case",
  "esac",
  "function",
  "!",
  "{",
  "}",
]);
const PRODUCTION_JOB_ID = /(?:^|[_-])(?:production|rollback)(?:$|[_-])/i;
const SAFE_REDIRECT_RELEASE_COMMANDS = new Set(["stage-config", "stage-smoke", "sweep"]);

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

function hasProductionEnvironment(job) {
  const name = environmentName(job);
  return name !== null && /production|\$\{\{/i.test(name);
}

function stepRunsProductionDeployOrRollback(run) {
  const cleaned = run.replace(/^\s*#.*$/gm, "");
  for (const match of cleaned.matchAll(
    /(?:^|[\s/"'])release-deploy\.sh\b[ \t]*(?:"([^"]*)"|'([^']*)'|([^\s;|&]*))/g,
  )) {
    const target = match[1] ?? match[2] ?? match[3] ?? "";
    if (target !== "staging") return true;
  }
  for (const match of cleaned.matchAll(
    /(?:^|[\s/"'])redirect-release\.mjs\b[ \t]*(?:"([^"]*)"|'([^']*)'|([^\s;|&]*))/g,
  )) {
    const command = match[1] ?? match[2] ?? match[3] ?? "";
    if (!SAFE_REDIRECT_RELEASE_COMMANDS.has(command)) return true;
  }
  for (const segment of cleaned.split(/\r?\n|;|&&|\|\||\|/)) {
    if (/\bwrangler\s+versions\s+(?:upload|deploy)\b/.test(segment)) return true;
    if (
      /\bwrangler\s+deploy\b/.test(segment) &&
      !/--dry-run\b/.test(segment) &&
      !/--config(?:=|\s+)["']?wrangler\.stage\.json["']?(?:\s|$)/.test(segment)
    ) {
      return true;
    }
    if (/\b(?:vp|pnpm|npm|yarn|bun)\s+(?:run\s+)?deploy(?:\s|$)/.test(segment)) return true;
  }
  return false;
}

function jobRunsProductionDeployOrRollback(job) {
  return jobSteps(job).some(
    (step) =>
      isPlainObject(step) &&
      typeof step.run === "string" &&
      stepRunsProductionDeployOrRollback(step.run),
  );
}

function isProductionWorkJob(name, job) {
  return PRODUCTION_JOB_ID.test(name) || jobRunsProductionDeployOrRollback(job);
}

function isProductionJob(job, name = "") {
  return hasProductionEnvironment(job) || isProductionWorkJob(name, job);
}

function productionJobs(all) {
  return all.flatMap((workflow) => {
    const doc = requireDoc(workflow);
    return Object.entries(workflowJobs(doc, workflow.file))
      .filter(([name, job]) => isProductionJob(job, name))
      .map(([name, job]) => ({ file: workflow.file, name, job, doc }));
  });
}

function normalizeGitHubExpression(value) {
  return value
    .replace(/\s*\[\s*'([^']*)'\s*\]/g, ".$1")
    .replace(/\s*\[\s*"([^"]*)"\s*\]/g, ".$1")
    .replace(/\s*\.\s*/g, ".");
}

function collectRefValues(value, out = [], seen = new Set()) {
  if (value === null || typeof value !== "object" || seen.has(value)) return out;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectRefValues(item, out, seen);
    return out;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (key.toLowerCase() === "ref" && typeof entry === "string") out.push(entry);
    else collectRefValues(entry, out, seen);
  }
  return out;
}

function assertPullRequestTargetPolicy(doc, file) {
  if (!workflowTriggers(doc, file).includes("pull_request_target")) return;
  for (const ref of collectRefValues(doc)) {
    assert.doesNotMatch(
      normalizeGitHubExpression(ref),
      PR_HEAD_REF,
      `${file}: pull_request_target checks out the PR head`,
    );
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

function readShellWord(src, start, label) {
  let i = start;
  let value = "";
  let quoted = false;
  let hasCommandSubst = false;
  while (i < src.length) {
    const ch = src[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ";|&()<>".includes(ch)) break;
    if (ch === "\\") {
      if (src[i + 1] === "\n") {
        i += 2;
        continue;
      }
      assert.ok(i + 1 < src.length, `${label}: trailing backslash in rerun script`);
      quoted = true;
      value += src[i + 1];
      i += 2;
      continue;
    }
    if (ch === "'") {
      quoted = true;
      i += 1;
      const close = src.indexOf("'", i);
      assert.ok(close !== -1, `${label}: unterminated single quote in rerun script`);
      value += src.slice(i, close);
      i = close + 1;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      i += 1;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\") {
          const next = src[i + 1];
          assert.ok(next !== undefined, `${label}: trailing backslash in rerun script`);
          if (next === "\n") {
            i += 2;
            continue;
          }
          if (next === "\\" || next === '"' || next === "$" || next === "`") {
            value += next;
            i += 2;
            continue;
          }
        }
        if (src[i] === "`" || (src[i] === "$" && src[i + 1] === "(")) {
          hasCommandSubst = true;
        }
        value += src[i];
        i += 1;
      }
      assert.equal(src[i], '"', `${label}: unterminated double quote in rerun script`);
      i += 1;
      continue;
    }
    if (ch === "`" || (ch === "$" && src[i + 1] === "(")) {
      hasCommandSubst = true;
    }
    value += ch;
    i += 1;
  }
  return { word: { type: "word", value, quoted, hasCommandSubst }, next: i };
}

function matchShellRedirection(src, index) {
  const fdMatch = /^[0-9]+(?=<|>)/.exec(src.slice(index));
  const opStart = fdMatch ? index + fdMatch[0].length : index;
  for (const op of ["<<<", "<<-", "<<", ">>", ">&", "<&", "<>", ">|", "&>>", "&>", "<", ">"]) {
    if (src.startsWith(op, opStart)) {
      return { op, end: opStart + op.length };
    }
  }
  return null;
}

function matchShellOperator(src, index) {
  for (const op of [";;&", "&&", "||", "|&", ";;", ";&", ";", "|", "&", "(", ")"]) {
    if (src.startsWith(op, index)) return op;
  }
  return null;
}

function tokenizeRerunScript(script, label) {
  const src = script.replace(/\r\n/g, "\n");
  const tokens = [];
  const pendingHeredocs = [];
  let i = 0;

  while (i < src.length) {
    const ch = src[i];
    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }
    if (ch === "\\" && src[i + 1] === "\n") {
      i += 2;
      continue;
    }
    if (ch === "#") {
      const nl = src.indexOf("\n", i);
      i = nl === -1 ? src.length : nl;
      continue;
    }
    if (ch === "\n") {
      tokens.push({ type: "newline", value: "\n" });
      i += 1;
      while (pendingHeredocs.length > 0) {
        const heredoc = pendingHeredocs.shift();
        let closed = false;
        while (i < src.length) {
          const nl = src.indexOf("\n", i);
          const lineEnd = nl === -1 ? src.length : nl;
          const rawLine = src.slice(i, lineEnd);
          i = nl === -1 ? src.length : nl + 1;
          const line = heredoc.stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
          if (line === heredoc.delimiter) {
            closed = true;
            break;
          }
        }
        assert.ok(closed, `${label}: unterminated heredoc in rerun script`);
      }
      continue;
    }
    const redir = matchShellRedirection(src, i);
    if (redir) {
      i = redir.end;
      if (redir.op === "<<" || redir.op === "<<-") {
        while (src[i] === " " || src[i] === "\t") i += 1;
        assert.ok(i < src.length && src[i] !== "\n", `${label}: missing heredoc delimiter`);
        const parsed = readShellWord(src, i, label);
        assert.ok(parsed.word.value.length > 0, `${label}: empty heredoc delimiter`);
        pendingHeredocs.push({
          delimiter: parsed.word.value,
          stripTabs: redir.op === "<<-",
        });
        tokens.push({ type: "heredoc", value: redir.op });
        i = parsed.next;
      } else {
        tokens.push({ type: "redir", value: redir.op });
      }
      continue;
    }
    const op = matchShellOperator(src, i);
    if (op) {
      tokens.push({ type: "op", value: op });
      i += op.length;
      continue;
    }
    const parsed = readShellWord(src, i, label);
    tokens.push(parsed.word);
    i = parsed.next;
  }

  assert.equal(pendingHeredocs.length, 0, `${label}: unterminated heredoc in rerun script`);
  return tokens;
}

function assertFailingRerunScript(script, label) {
  const tokens = tokenizeRerunScript(script, label);
  const commands = [];
  let current = [];
  let expectingAfterAnd = false;
  let lastSeparator = null;

  const flushCommand = () => {
    assert.ok(current.length > 0, `${label}: empty command in rerun script`);
    assert.ok(
      !(!current[0].quoted && FORBIDDEN_RERUN_KEYWORDS.has(current[0].value)),
      `${label}: rerun script uses disallowed shell construct ${current[0].value}`,
    );
    commands.push(current);
    current = [];
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type === "op" && FORBIDDEN_RERUN_OPERATORS.has(token.value)) {
      assert.fail(`${label}: rerun script uses disallowed operator ${token.value}`);
    }
    if (token.type === "word") {
      assert.ok(!token.hasCommandSubst, `${label}: rerun script uses command substitution`);
      assert.ok(
        !(!token.quoted && (token.value === "{" || token.value === "}")),
        `${label}: rerun script uses disallowed shell construct ${token.value}`,
      );
      current.push(token);
      expectingAfterAnd = false;
      lastSeparator = null;
      continue;
    }
    if (token.type === "heredoc") {
      assert.fail(`${label}: rerun script uses disallowed heredoc`);
    }
    if (token.type === "redir") {
      const target = tokens[i + 1];
      assert.ok(
        target && target.type === "word" && !target.hasCommandSubst,
        `${label}: invalid redirection target in rerun script`,
      );
      i += 1;
      expectingAfterAnd = false;
      lastSeparator = null;
      continue;
    }
    if (token.type === "newline") {
      if (current.length > 0) {
        flushCommand();
        lastSeparator = "newline";
      }
      continue;
    }
    if (token.value === ";") {
      assert.ok(current.length > 0, `${label}: unexpected ';' in rerun script`);
      flushCommand();
      lastSeparator = ";";
      continue;
    }
    if (token.value === "&&") {
      assert.ok(current.length > 0, `${label}: unexpected '&&' in rerun script`);
      flushCommand();
      expectingAfterAnd = true;
      lastSeparator = "&&";
    }
  }

  if (current.length > 0) {
    flushCommand();
  } else {
    assert.ok(!expectingAfterAnd, `${label}: trailing '&&' in rerun script`);
    assert.notEqual(lastSeparator, "&&", `${label}: trailing '&&' in rerun script`);
  }

  assert.ok(commands.length >= 1, `${label}: rerun script must execute a failing exit command`);
  for (const words of commands.slice(0, -1)) {
    assert.ok(
      SAFE_RERUN_DIAGNOSTIC_COMMANDS.has(words[0].value),
      `${label}: rerun script runs ${words[0].value} before failing`,
    );
  }

  const finalWords = commands[commands.length - 1];
  if (finalWords[0].value === "exit") {
    assert.equal(finalWords.length, 2, `${label}: exit must take exactly one numeric status`);
    assert.match(
      finalWords[1].value,
      /^[0-9]+$/,
      `${label}: exit status must be a literal integer`,
    );
    const code = Number(finalWords[1].value);
    assert.ok(
      Number.isSafeInteger(code) && code >= 1 && code <= 255,
      `${label}: exit status must be between 1 and 255`,
    );
    return;
  }
  if (finalWords[0].value === "false") {
    assert.equal(finalWords.length, 1, `${label}: false must not take arguments`);
    return;
  }
  assert.fail(`${label}: rerun script must end with exit <1-255> or false`);
}

function assertRerunGuard(doc, file) {
  const [first] = jobSteps(workflowJobs(doc, file).deploy_production);
  const label = `${file} deploy_production step 0`;
  assert.ok(isPlainObject(first), `${label} must exist`);
  assert.ok(!Object.hasOwn(first, "uses"), `${label} must be a run step`);
  const continueOnError = first["continue-on-error"];
  assert.ok(
    continueOnError === undefined || continueOnError === false || continueOnError === "false",
    `${label} must fail on rerun`,
  );
  if (first.shell !== undefined) {
    assert.ok(
      typeof first.shell === "string" && ALLOWED_RERUN_SHELLS.has(first.shell),
      `${label} uses disallowed shell ${String(first.shell)}`,
    );
  }
  assert.ok(!containsPattern(first, SECRET_REF), `${label} must not reference secrets`);
  assert.match(unwrapExpression(first.if, label), /^github\.run_attempt\s*!=\s*1$/);
  assert.equal(typeof first.run, "string");
  assertFailingRerunScript(first.run, label);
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
    const prod = Object.entries(jobs).filter(([name, job]) => isProductionJob(job, name));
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
        Object.entries(jobs).some(([name, job]) => !isProductionJob(job, name)),
        `${workflow.file}: scheduled workflow with production jobs must keep a non-production job`,
      );
    }
    for (const [name, job] of prod) {
      const label = `${workflow.file} ${name}`;
      if (isProductionWorkJob(name, job)) {
        assert.equal(
          environmentName(job),
          "production",
          `${label}: production deploy or rollback job must declare environment: production`,
        );
      }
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
  assert.equal(isProductionJob(stagingJob, "deploy_staging"), false);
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

test("rejects pull_request_target PR head refs with bracket access or spaced expressions", () => {
  const badRefs = [
    ["bracket head.sha", "github['event']['pull_request']['head']['sha']"],
    ["bracket head.ref", "github['event']['pull_request']['head']['ref']"],
    ["mixed bracket and dot", "github['event'].pull_request['head'].sha"],
    ["spaced bracket and dot", "github[ 'event' ] . pull_request [ 'head' ] [ 'ref' ]"],
    ["spaced dynamic bracket head", "github['event']['pull_request']['head'] [inputs.key]"],
    ["bracket head_ref", "github['head_ref']"],
    ["spaced bracket head_ref", "github[ 'head_ref' ]"],
    ["spaced dot head_ref", "github . head_ref"],
    ["uppercase bracket head.sha", "GITHUB['EVENT']['PULL_REQUEST']['HEAD']['SHA']"],
    ["bracket merge_commit_sha", "github['event']['pull_request']['merge_commit_sha']"],
    [
      "refs/pull spaced expression merge",
      "refs/pull/${{ github.event.pull_request.number }}/merge",
    ],
    ["refs/pull compact expression merge", "refs/pull/${{github.event.pull_request.number}}/merge"],
    ["refs/pull spaced expression head", "refs/pull/${{ github.event.pull_request.number }}/head"],
    [
      "refs/pull bracketed expression merge",
      "refs/pull/${{ github['event']['pull_request']['number'] }}/merge",
    ],
    [
      "format refs/pull merge",
      "${{ format('refs/pull/{0}/merge', github.event.pull_request.number) }}",
    ],
  ];
  for (const [label, rawRef] of badRefs) {
    const ref = rawRef.includes("${{") || rawRef.startsWith("refs/") ? rawRef : `\${{ ${rawRef} }}`;
    const stepWorkflow = parseWorkflow(
      [
        "on:",
        "  pull_request_target:",
        "permissions:",
        "  contents: read",
        "jobs:",
        "  checkout:",
        "    runs-on: ubuntu-24.04",
        "    steps:",
        "      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803",
        "        with:",
        `          ref: ${JSON.stringify(ref)}`,
        "",
      ].join("\n"),
      "bad-prt-step.yml",
    );
    assert.throws(
      () => assertPullRequestTargetPolicy(stepWorkflow.doc, stepWorkflow.file),
      assert.AssertionError,
      `step: ${label}`,
    );

    const jobWorkflow = parseWorkflow(
      [
        "on:",
        "  pull_request_target:",
        "permissions:",
        "  contents: read",
        "jobs:",
        "  call:",
        "    uses: ./.github/workflows/ci.yml",
        "    with:",
        `      ref: ${JSON.stringify(ref)}`,
        "",
      ].join("\n"),
      "bad-prt-job.yml",
    );
    assert.throws(
      () => assertPullRequestTargetPolicy(jobWorkflow.doc, jobWorkflow.file),
      assert.AssertionError,
      `job: ${label}`,
    );
  }

  const upperKeyWorkflow = parseWorkflow(
    [
      "on:",
      "  pull_request_target:",
      "permissions:",
      "  contents: read",
      "jobs:",
      "  checkout:",
      "    runs-on: ubuntu-24.04",
      "    steps:",
      "      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803",
      "        with:",
      "          REF: ${{ github['head_ref'] }}",
      "",
    ].join("\n"),
    "bad-prt-upper.yml",
  );
  assert.throws(
    () => assertPullRequestTargetPolicy(upperKeyWorkflow.doc, upperKeyWorkflow.file),
    assert.AssertionError,
    "uppercase REF key",
  );

  const safeRefs = [
    ["default_branch", "${{ github.event.repository.default_branch }}"],
    ["bracket default_branch", "${{ github['event']['repository']['default_branch'] }}"],
    ["base.sha", "${{ github.event.pull_request.base.sha }}"],
    ["bracket base.ref", "${{ github['event']['pull_request']['base']['ref'] }}"],
    ["bracket base_ref", "${{ github['base_ref'] }}"],
    ["refs/heads/main", "refs/heads/main"],
  ];
  for (const [label, ref] of safeRefs) {
    const workflow = parseWorkflow(
      [
        "on:",
        "  pull_request_target:",
        "permissions:",
        "  contents: read",
        "jobs:",
        "  checkout:",
        "    runs-on: ubuntu-24.04",
        "    steps:",
        "      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803",
        "        with:",
        `          ref: ${JSON.stringify(ref)}`,
        "",
      ].join("\n"),
      "safe-prt-ref.yml",
    );
    assert.doesNotThrow(() => assertPullRequestTargetPolicy(workflow.doc, workflow.file), label);
  }
});

test("requires deploy_production step 0 to actually fail on rerun", () => {
  const badScripts = [
    ["single-quoted echo", "echo 'exit 1'"],
    ["double-quoted echo", 'echo "exit 1"'],
    ["comment only", "# exit 1"],
    ["echo then comment", 'echo "msg"\n# exit 1'],
    ["heredoc body", "cat <<'EOF'\nexit 1\nEOF"],
    ["indented heredoc body", "cat <<-EOF\n\texit 1\n\tEOF"],
    ["exit 0 before exit 1", "exit 0\nexit 1"],
    ["bare exit before exit 1", "exit\nexit 1"],
    ["exit 256 wraps to 0", "exit 256"],
    ["exit too many args", "exit 1 2"],
    ["exit variable", 'exit "$CODE"'],
    ["if false branch", "if false; then exit 1; fi"],
    ["or bypass", "true || exit 1"],
    ["subshell or bypass", "(exit 1) || true"],
    ["backgrounded exit", "exit 1 &"],
    ["piped exit", "exit 1 | cat"],
    ["trap overriding exit", "trap 'exit 0' EXIT\nexit 1"],
    ["function overriding exit", "exit() { return 0; }\nexit 1"],
    ["exec replacing shell", "exec true\nexit 1"],
    ["deploy before exit", "./scripts/release-deploy.sh production\nexit 1"],
    ["command substitution", 'echo "$(./scripts/release-deploy.sh production)"\nexit 1'],
    [
      "unquoted heredoc expansion on echo",
      "echo hi <<EOF\n$(./scripts/release-deploy.sh production)\nEOF\nexit 1",
    ],
  ];
  for (const [label, script] of badScripts) {
    const doc = {
      jobs: {
        deploy_production: {
          steps: [{ if: "github.run_attempt != 1", run: script }],
        },
      },
    };
    assert.throws(() => assertRerunGuard(doc, "bad-rerun.yml"), assert.AssertionError, label);
  }

  const badSteps = [
    [
      "continue-on-error expression true",
      { if: "github.run_attempt != 1", "continue-on-error": "${{ true }}", run: "exit 1" },
    ],
    [
      "continue-on-error input expression",
      { if: "github.run_attempt != 1", "continue-on-error": "${{ inputs.allow }}", run: "exit 1" },
    ],
    ["custom no-op shell", { if: "github.run_attempt != 1", shell: "cat {0}", run: "exit 1" }],
    [
      "secret in step env",
      {
        if: "github.run_attempt != 1",
        env: { TOKEN: "${{ secrets.CLOUDFLARE_API_TOKEN }}" },
        run: "exit 1",
      },
    ],
    [
      "secret in step run",
      { if: "github.run_attempt != 1", run: 'echo "${{ secrets.TOKEN }}"\nexit 1' },
    ],
  ];
  for (const [label, step] of badSteps) {
    const doc = { jobs: { deploy_production: { steps: [step] } } };
    assert.throws(() => assertRerunGuard(doc, "bad-rerun.yml"), assert.AssertionError, label);
  }

  const goodSteps = [
    ["exit 1", { if: "github.run_attempt != 1", run: "exit 1" }],
    ["exit 2", { if: "github.run_attempt != 1", run: "exit 2" }],
    [
      "echo then exit 1",
      { if: "github.run_attempt != 1", run: 'echo "::error::Refusing rerun"\nexit 1' },
    ],
    [
      "echo stderr and exit 1",
      { if: "github.run_attempt != 1", run: 'echo "::error::Refusing rerun" >&2 && exit 1' },
    ],
    [
      "printf stderr semicolon exit 1",
      {
        if: "github.run_attempt != 1",
        run: "printf '%s\\n' \"::error::Refusing rerun\" >&2; exit 1",
      },
    ],
    [
      "comment echo exit 1",
      {
        if: "github.run_attempt != 1",
        run: '# Refuse reruns\necho "::error::Refusing rerun"\nexit 1',
      },
    ],
    [
      "echo then false",
      { if: "github.run_attempt != 1", run: 'echo "::error::Refusing rerun"\nfalse' },
    ],
    ["false", { if: "github.run_attempt != 1", run: "false" }],
    ["shell bash", { if: "github.run_attempt != 1", shell: "bash", run: "exit 1" }],
    ["shell sh", { if: "github.run_attempt != 1", shell: "sh", run: "exit 1" }],
    [
      "continue-on-error false",
      { if: "github.run_attempt != 1", "continue-on-error": false, run: "exit 1" },
    ],
  ];
  for (const [label, step] of goodSteps) {
    const doc = { jobs: { deploy_production: { steps: [step] } } };
    assert.doesNotThrow(() => assertRerunGuard(doc, "good-rerun.yml"), label);
  }
});

test("requires known production deploy and rollback jobs to declare environment: production", () => {
  const release = workflows.find(({ file }) => file === "release.yml");
  const rollback = workflows.find(({ file }) => file === "rollback.yml");

  const releaseNoEnv = structuredClone(requireDoc(release));
  delete releaseNoEnv.jobs.deploy_production.environment;
  const releaseStagingEnv = structuredClone(requireDoc(release));
  releaseStagingEnv.jobs.deploy_production.environment = "staging";
  const releaseDynamicEnv = structuredClone(requireDoc(release));
  releaseDynamicEnv.jobs.deploy_production.environment = "${{ inputs.target }}";

  const rollbackNoEnv = structuredClone(requireDoc(rollback));
  delete rollbackNoEnv.jobs.rollback.environment;
  const rollbackStagingEnv = structuredClone(requireDoc(rollback));
  rollbackStagingEnv.jobs.rollback.environment = "staging";

  for (const [label, file, doc] of [
    ["release without environment", "release.yml", releaseNoEnv],
    ["release with staging environment", "release.yml", releaseStagingEnv],
    ["release with dynamic environment", "release.yml", releaseDynamicEnv],
    ["rollback without environment", "rollback.yml", rollbackNoEnv],
    ["rollback with staging environment", "rollback.yml", rollbackStagingEnv],
  ]) {
    assert.throws(
      () => assertProductionPolicy([{ file, raw: "", doc }]),
      assert.AssertionError,
      label,
    );
  }

  const badWorkflows = [
    [
      "push release-deploy production without env",
      [
        "on: push",
        "jobs:",
        "  ship:",
        "    steps:",
        "      - run: ./scripts/release-deploy.sh production",
        "",
      ].join("\n"),
    ],
    [
      "dispatch release-deploy production without env",
      [
        "on: workflow_dispatch",
        "jobs:",
        "  ship:",
        "    if: startsWith(github.ref, 'refs/tags/production-')",
        "    steps:",
        "      - run: ./scripts/release-deploy.sh production",
        "",
      ].join("\n"),
    ],
    [
      "dispatch redirect-release rollback without env",
      [
        "on: workflow_dispatch",
        "jobs:",
        "  restore:",
        "    if: startsWith(github.ref, 'refs/tags/production-')",
        "    steps:",
        '      - run: node scripts/redirect-release.mjs rollback "$record"',
        "",
      ].join("\n"),
    ],
    [
      "dispatch release-deploy dynamic target without env",
      [
        "on: workflow_dispatch",
        "jobs:",
        "  ship:",
        "    if: startsWith(github.ref, 'refs/tags/production-')",
        "    steps:",
        '      - run: ./scripts/release-deploy.sh "${{ inputs.target }}"',
        "",
      ].join("\n"),
    ],
    [
      "push wrangler deploy without dry-run or env",
      [
        "on: push",
        "jobs:",
        "  publish:",
        "    steps:",
        "      - run: vp exec wrangler deploy",
        "",
      ].join("\n"),
    ],
    [
      "dispatch deploy_production id without env",
      [
        "on: workflow_dispatch",
        "jobs:",
        "  deploy_production:",
        "    if: startsWith(github.ref, 'refs/tags/production-')",
        "    steps:",
        "      - run: true",
        "",
      ].join("\n"),
    ],
  ];
  for (const [label, raw] of badWorkflows) {
    assert.throws(
      () => assertProductionPolicy([parseWorkflow(raw, "bad-prod-env.yml")]),
      assert.AssertionError,
      label,
    );
  }

  const goodWorkflows = [
    [
      "scheduled staging-only",
      [
        "on:",
        "  schedule:",
        '    - cron: "17 9 * * *"',
        "jobs:",
        "  deploy_staging:",
        "    environment: staging",
        "    steps:",
        "      - run: ./scripts/release-deploy.sh staging",
        "",
      ].join("\n"),
    ],
    [
      "push ci dry-run deploy",
      [
        "on: push",
        "jobs:",
        "  build:",
        "    steps:",
        "      - run: vp exec wrangler deploy --dry-run",
        "      - run: vp run deploy:dry-run",
        "",
      ].join("\n"),
    ],
    [
      "manual production release-deploy with env",
      [
        "on: workflow_dispatch",
        "jobs:",
        "  ship:",
        "    environment: production",
        "    if: startsWith(github.ref, 'refs/tags/production-')",
        "    steps:",
        "      - run: ./scripts/release-deploy.sh production",
        "",
      ].join("\n"),
    ],
    [
      "manual rollback with object env",
      [
        "on: workflow_dispatch",
        "jobs:",
        "  restore:",
        "    environment:",
        "      name: production",
        "      url: https://go.two.gg",
        "    if: startsWith(github.ref, 'refs/tags/production-')",
        "    steps:",
        '      - run: node scripts/redirect-release.mjs rollback "$record"',
        "",
      ].join("\n"),
    ],
    [
      "scheduled staging alongside guarded production",
      [
        "on:",
        "  schedule:",
        '    - cron: "17 9 * * *"',
        "  workflow_dispatch:",
        "jobs:",
        "  deploy_staging:",
        "    environment: staging",
        "    steps:",
        "      - run: ./scripts/release-deploy.sh staging",
        "  deploy_production:",
        "    environment: production",
        "    if: >-\n      startsWith(github.ref, 'refs/tags/production-') &&",
        "      github.event_name == 'workflow_dispatch'",
        "    steps:",
        "      - run: ./scripts/release-deploy.sh production",
        "",
      ].join("\n"),
    ],
  ];
  for (const [label, raw] of goodWorkflows) {
    assert.doesNotThrow(
      () => assertProductionPolicy([parseWorkflow(raw, "good-prod-env.yml")]),
      label,
    );
  }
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
