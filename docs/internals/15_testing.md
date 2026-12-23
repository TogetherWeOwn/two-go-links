# Testing

## What to test

"Assert what the code's users can observe, so that the test fails when that behavior breaks and keeps passing when only the internals change." ([pstack](https://github.com/backnotprop/pstack/blob/main/skills/principle-test-behavior-not-implementation/SKILL.md))

Tests run on `node:test`: `test/worker.test.ts` calls the Worker's `fetch` handler in-process, and `test/redirect-release.test.mjs` runs the release script against a stubbed Cloudflare API (`test/fixtures/redirect-release-fetch.mjs`).
