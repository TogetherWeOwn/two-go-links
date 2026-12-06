---
title: Project Conventions
model: gpt-6-1-sol
reasoning: low
input: incremental
tools:
  - browse_code
  - modify_pr
include:
  - "src/**/*.ts"
  - "scripts/**/*.mjs"
exclude:
  - "**/*.test.*"
requires:
  - Check
maxBudgetPerRun: 5
maxBudgetPerPR: 25
conclusion: neutral
showToolCalls: true
---

# Project conventions review

- The Worker has no runtime dependencies. Flag any new `import` of a package in `src/`.
- Every redirect is a `302` with `X-Robots-Tag: noindex, nofollow`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff`.
- Telemetry records only route, method, status, UTC day and referrer bucket. Flag anything that records headers, IP-derived data, full referrers, or query strings.
- A new route goes in `src/routes.ts` and in the route table in `docs/user/README.md`.
