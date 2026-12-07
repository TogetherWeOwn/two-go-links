# Testing

## What to test

Tests run on `node:test`: `test/worker.test.ts` calls the Worker's `fetch` handler in-process, and `test/redirect-release.test.mjs` runs the release script against a stubbed Cloudflare API (`test/fixtures/redirect-release-fetch.mjs`).

Keep a new test when it pins one of these:

- a route's destination, status, or response headers;
- a privacy guarantee: query stripping, what telemetry records, what it never records;
- a release-script safety check: version pinning, snapshot, automatic restore, rollback.

Not worth a test: copying the route table into assertions route by route, or Cloudflare platform behavior.
