#!/usr/bin/env bash
# Deploy step of .github/workflows/release.yml. Needs RELEASE_SHA, CLOUDFLARE_API_TOKEN and
# CLOUDFLARE_ACCOUNT_ID; staging also needs WORKERS_DEV_SUBDOMAIN.
#   staging     deploys the two-go-links-staging Worker on workers.dev and smokes it.
#   production  uploads a version tagged with RELEASE_SHA, then promotes it with
#               redirect-release.mjs, which restores the serving version and its
#               telemetry settings if the go.two.gg smoke fails.
set -euo pipefail

target="${1:?usage: scripts/release-deploy.sh staging|production}"
: "${RELEASE_SHA:?RELEASE_SHA is required}"
uuid='^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
summary="${GITHUB_STEP_SUMMARY:-/dev/stderr}"

case "$target" in
  staging)
    host="$(node scripts/redirect-release.mjs stage-config stage)"
    vp exec wrangler deploy --config wrangler.stage.json
    node scripts/redirect-release.mjs stage-smoke "$host"
    ;;
  production)
    # snapshot re-reads the serving version and fails if it moved since this read.
    serving="$(curl --fail --silent --show-error --retry 3 \
      -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
      "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/two-go-links/deployments" |
      jq -er '.result.deployments[0].versions[0].version_id')"
    EXPECTED_VERSION="$serving" node scripts/redirect-release.mjs snapshot

    output="$(mktemp)"
    WRANGLER_OUTPUT_FILE_PATH="$output" vp exec wrangler versions upload \
      --config wrangler.release.json --tag "$RELEASE_SHA"
    version="$(jq -esr --arg uuid "$uuid" '
      map(select(.type == "version-upload" and .worker_name == "two-go-links")) |
      select(length == 1) | .[0].version_id | select(test($uuid))
    ' "$output")"
    jq -c --arg version "$version" '.candidate = $version' rollback.json > rollback-pinned.json

    # Recorded before traffic moves, so a rollback works even if this job dies mid-promotion.
    {
      echo "### Rollback record"
      echo
      echo "Serving before this release: \`$serving\`. Candidate: \`$version\`."
      echo "To roll back, run the Rollback workflow with expected_version \`$version\` and this record:"
      echo
      echo '```json'
      cat rollback-pinned.json
      echo
      echo '```'
    } >> "$summary"

    GITHUB_SHA="$RELEASE_SHA" node scripts/redirect-release.mjs promote "$version"
    ;;
  *)
    echo "unknown target: $target" >&2
    exit 2
    ;;
esac
