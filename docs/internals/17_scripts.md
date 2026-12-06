# Scripts

- `scripts/redirect-release.mjs`: Cloudflare release operations (staging config and smoke, snapshot, promote, rollback). It is product code with its own tests; change it with a test.
- `scripts/release-deploy.sh`: the deploy step `release.yml` runs for staging and production.
- `scripts/*.ts`: repository tooling (changed-file checks, knip, worktree setup). Standalone Node, no workspace imports.
