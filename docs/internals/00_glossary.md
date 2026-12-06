# Glossary

- **Route** or **slug**: a path on `go.two.gg` with a fixed destination, listed in `src/routes.ts`.
- **Fallback**: the `/*` route for any unknown path. Telemetry records it as `__fallback__`.
- **`source` tag**: the `source` query parameter a route adds to its destination so a sign-up can be traced to a campaign.
- **Stage**: the campaign phase a route belongs to (`stage0`, `stage1_locked`, `post_cutover`, …).
- **Referrer bucket**: one of a closed set of 14 values a referrer collapses to before it is counted.
- **Candidate**: a Worker version uploaded for a release, tagged with the release commit, not yet serving.
- **Rollback record**: the serving version and telemetry profile captured before a promotion, plus the candidate ID.
