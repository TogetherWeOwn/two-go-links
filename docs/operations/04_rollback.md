# Production rollback

A stable release deploys with `scripts/release-deploy.sh production`. Before traffic moves, it
records the version that was serving, that version's telemetry settings, and the new candidate
version. If the `go.two.gg` smoke fails during the release, the script restores that record by
itself and the release job fails. This page covers a regression found after the release
finished.

## Roll back a release

1. Open the release run in Actions and the summary of its **Deploy to production** job. Copy the
   JSON under **Rollback record** and the candidate version ID above it.
2. Confirm that the candidate still serves 100% of traffic (Cloudflare dashboard, Workers,
   `two-go-links`, Deployments). If another version serves, stop: the record no longer applies.
3. Run the **Rollback** workflow on the newest `production-*` tag with `expected_version` set to the
   candidate ID and `rollback_record` set to the JSON. If there is no such tag yet, make one as in
   [03_release.md](./03_release.md). The `production` environment refuses a run on `main`.

The workflow checks that the candidate still serves all traffic, verifies or restores the
captured telemetry profile, and restores the prior version even if the settings request or
readback fails. It then confirms the prior version serves 100% of traffic and checks the known
and fallback redirects with `GET` and `HEAD`. It reports telemetry and Worker recovery
separately. A failed telemetry restore keeps the workflow failed even when the redirect checks
pass.

## Releases from before the blueprint

The first production promotion (run
[47417284170](https://github.com/TogetherWeOwn/two-go-links/actions/runs/47417284170), candidate
`04224fa5-d027-437e-b587-2a75cb9d55c7`) stored its record as the `redirector-rollback` artifact,
without a `candidate` field. While that candidate serves, download the artifact, add
`"candidate": "04224fa5-d027-437e-b587-2a75cb9d55c7"` to its JSON, and pass it to the Rollback
workflow as above. Later promotions stored `redirector-rollback-<candidate>` artifacts that already
hold the field.
