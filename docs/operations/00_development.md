# Development

## First checkout

1. Install the Vite+ CLI (`vp`, https://vite.plus) and Node 24.
2. `vp i` installs dependencies with pnpm.
3. `vp run dev` serves the Worker locally with `wrangler dev` on a port unique to the worktree. No Cloudflare account is needed. Put local-only settings in `.dev.vars` (see `.env.example`).

## The commands CI runs

- `vp check`: format and lint.
- `vp run typecheck`: TypeScript for the Worker and its tests.
- `vp run test`: the Worker tests and the release-script tests, on `node:test`.
- `vp exec wrangler deploy --dry-run`: bundles the Worker without deploying.
- `vp run knip:check`: unused files, exports and dependencies.

`vp run check:changed` runs the subset a change needs.

## Deploying by hand

Don't. Releases deploy through `.github/workflows/release.yml`; see [Release](./03_release.md). `vp run deploy` exists for a break-glass deploy with your own Cloudflare credentials and skips the snapshot and automatic restore.
