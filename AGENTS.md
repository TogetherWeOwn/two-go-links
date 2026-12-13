# TWO Go Links

TWO Go Links is the Cloudflare Worker behind `go.two.gg`: it redirects campaign short links to Together We Own. The Worker is at the root (`src/`, `wrangler.jsonc`); `scripts/redirect-release.mjs` runs production releases.

## What makes TWO Go Links special?

- Privacy first: a redirect records nothing beyond what [01_architecture.md](docs/internals/01_architecture.md) lists.
- Every link keeps working: a release that breaks a route rolls back.
- Zero bloat: no runtime dependencies, no storage.

## A note from Ricky

I like ambitious ideas, simple systems, and software that feels obvious. Do not preserve complexity just because it already exists. Do not introduce machinery because it looks architecturally impressive. Understand the real constraint, then fight for the smallest model that makes the correct behavior unsurprising.

Channel both "measure twice, cut once" and "yagni". Fight scope creep. Try to honor the dev's intent in both a minimal and realistic fashion.

The rest of this document is meant to help you navigate the codebase and make changes effectively. Think of these instructions less as "hard rules", more as "good defaults". The developer's preferences should be able to override anything here.

Of note: Most TWO Go Links changes come from AI agents running in T3 Code on a shared machine that also runs other projects' dev servers and agents. Be careful with processes, ports and data that are not yours. A wrong redirect sends members somewhere else, so test a link before you ship it. When you find a problem, fix its cause instead of working around it, and write code the next agent can read and change safely.

## Terminology

- People who open a link are visitors. People who make links are campaign owners.
- Domain terms (route, fallback, `source` tag, stage, referrer bucket, candidate, rollback record): [00_glossary.md](docs/internals/00_glossary.md).

## The ways to hurt yourself

1. **Killing by pattern.** Never `pkill -f`, `pgrep | kill`, or `kill` a PID you found by matching a name, path, or worktree string. Your own agent process has this worktree's path in its argv, and this machine runs several other dev servers at once. Kill only a PID you captured at spawn, or the owner of your port from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is your worktree.
1. Recording more about a visitor than the architecture page allows. Change telemetry only with the owner's sign-off.
1. Deploying by hand. It skips the snapshot and automatic restore; release through `release.yml`.
1. Changing a live route's destination or `source` tag. Campaign links are already printed and posted; add a new route instead.

## Hit every surface

The most common defect in this repo is a change that works on the path you tested and is missing everywhere else. Before calling route work done, walk this list and say which entries applied:

- `src/routes.ts` and the route table in `docs/user/README.md`.
- `test/worker.test.ts` for the route's status, destination, and headers.
- The release smoke in `scripts/redirect-release.mjs` if `/join` or the fallback changes.
- **Docs.** Check whether the change makes existing guidance inaccurate. Follow [Documentation](#documentation).

## Dev servers and test data

See [00_development.md](docs/operations/00_development.md) for setup and the local Worker. Agent-specific rules:

- Never run `vp run deploy`, `wrangler deploy` without `--dry-run`, or `scripts/redirect-release.mjs` against production.
- **Process lifecycle:** Start dev servers, and builds from your own shell so they exit with your session—never detach with `systemd-run`, `nohup`, `setsid`, or `tmux` unless asked. Stop background tasks with your harness's own stop.
- `vp run dev` serves the Worker on a port unique to the worktree; use it instead of a fixed port.
- **Extra checkouts:** Put `git worktree add` next to this worktree, not in `/tmp`, and remove it when done.

## Verifying

- Before you push, run `vp run check:changed`. **Do not run repo-wide checks** (`vp run knip:check`) unless asked—CI owns the full suite.
- Iterate with `node --test <files>` (add `-t "<name>"` for large files) and `vp run typecheck`.
- Proof of a fix is not automatically a permanent test: commit a new test only when it clears the keep bar in [15_testing.md](docs/internals/15_testing.md) (zero new tests is valid, and almost never add a new standalone test file for a single bug fix). Follow [15_testing.md](docs/internals/15_testing.md).
- Give user-visible route changes one integrated pass in a real client: `test-redirects` (primary agent only; subagents do not launch dev servers). Inspect the rendered result and walk the flow as a user using the feature—checking layout, visual hierarchy, and ergonomics—and fix anything rough until you are satisfied before handing back. Report the requests you made and the responses you saw.

## Pull requests

- Never make a PR unless the developer explicitly asks you to do so.
- Conventional commit titles, plain language: `fix(redirect): strip tracking parameters from the fallback route`.
- Body: the problem in a sentence or two, then how you fixed it. In Verification, list your proof (including ephemeral repro output or captures); `Tests kept: none` is normal when a fix does not clear the keep bar. End with the model and harness that did the work.
- UI changes need before/after images; motion or timing needs a short video. Upload PR evidence to GitHub—never commit PR-only screenshots or assets.
- One request is one PR. Split only when asked. Outside contributions follow [CONTRIBUTING.md](CONTRIBUTING.md#one-problem).
- When babysitting: watch the PR with your forge tooling and end your turn. Do not poll or sleep. Verify each bot finding against the source, fix real ones, dismiss false positives with a written reason. Stay quiet when nothing is new; stop when bots are green on the latest commit.

## Documentation

Most code changes do not need an internal documentation change. Agents can read the code.

- `docs/internals/` is for architectural decisions and their reasons, constraints that span components, and implementation traps that are hard to discover from the source. Before adding a paragraph, ask what a maintainer would get wrong without it. If reading the relevant code answers the question, leave it out.
- Do not document every feature, enumerate fields, methods, constants, timeouts, or migration numbers, narrate control flow, maintain file catalogs, or append PR summaries. Anything that can drift will drift; types, tests, and code already record the implementation. The glossary defines shared vocabulary; it is not a feature index.
- Use an internal doc when the reasoning crosses boundaries or needs context the code cannot carry well. Link to the relevant source instead of copying it.
- When a documented decision or constraint changes, rewrite or remove the affected text. Do not append another account of the new behavior. A new internal page needs a distinct, durable reason to exist.
- `docs/user/` helps users accomplish tasks in the shipped product's voice, without implementation details or contributor tooling. Focus on what a feature does, how to start, and anything unintuitive—not descriptions of buttons, layouts, or UI tweaks.
- `docs/operations/` holds maintainer setup, release, and debugging runbooks. Keep end-user server instructions in `docs/user/`.

## Plans and work artifacts

- Do not commit implementation plans, research notes, or agent scratch files (keep temporary material outside the worktree).
- Track active maintainer work in its GitHub issue or project item; external proposals belong in Ideas discussions. A merged PR is the implementation record.

## Where code lives

- `src/`: the Worker. Start with `worker.ts`, then `routes.ts`.
- `test/`: `node:test` suites and the stubbed Cloudflare API.
- `scripts/`: the release script and repository tooling.
- `wrangler.jsonc`: the Worker, its domain, and its settings.
- `oxlint-plugin-two/`: this repo's lint rules.
- `docs/`: routes, architecture, runbooks.

### Internal docs by area

Read the matching doc before changing code in that area; code review enforces them.

| Area               | Read first                                                                                               |
| ------------------ | -------------------------------------------------------------------------------------------------------- |
| Routes and privacy | [00_glossary.md](docs/internals/00_glossary.md), [01_architecture.md](docs/internals/01_architecture.md) |
| Releases           | [03_release.md](docs/operations/03_release.md), [04_rollback.md](docs/operations/04_rollback.md)         |
| Testing            | [15_testing.md](docs/internals/15_testing.md)                                                            |

## Taste

- Keep the Worker one small file set with no runtime dependencies. Complexity belongs in the release script, which has tests, not in the request path.
- Inferred types over annotations. `any` is the enemy.
- Use the pstack Comment Sicko exceptions. Make internal constraints clear in the code. Keep legal notices, public API contracts, necessary external constraints, permitted directives and issue or RFC links for constraints the code cannot express. The `two/no-low-value-comments` lint rule limits comments to four content lines. It exempts license notices and recognized directives.
- Security matters, but do not over-index on dev-mode or maintainer-only features. Read [SECURITY.md](SECURITY.md) before auditing or triaging reports.
- If a rule here fights the task in front of you, say so loudly and get a human sign-off before breaking it.
