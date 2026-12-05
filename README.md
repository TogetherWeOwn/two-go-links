# `two-go-links` (`go.two.gg`)

Zero-bloat Cloudflare Worker short-link redirector for Together We Own (`https://togetherweown.com`).

## Architecture & Guarantees

- **Host scope:** Custom Domain `go.two.gg` only (`two.gg` apex and `www.two.gg` stay separate `301` redirects to `https://togetherweown.com`, never wildcard `*.two.gg`).
- **302 redirects:** All 21 campaign slugs plus `/*` fallback return `302 Found` with:
  - `X-Robots-Tag: noindex, nofollow`
  - `Cache-Control: no-store`
  - `Referrer-Policy: no-referrer`
  - `X-Content-Type-Options: nosniff`
- **Telemetry and privacy**
  - Workers Logs records a structured event for each redirect with its known route or `__fallback__`, method, and status. Invocation logs are disabled because Cloudflare's URL-query redaction leaves query strings in the `Referer` header. Native Workers Traces use URL-query redaction but record the request path, User-Agent with parsed browser, OS and device details, city-level location, ASN, and `Accept-Language`. Cloudflare can retain Logs and Traces for up to seven days. Production activation follows [privacy policy v12](https://togetherweown.com/privacy).
  - The redirector sets no cookies. Its click counters store no IP addresses, User-Agent strings, geolocation, or Discord IDs.
  - Incoming query strings (`fbclid`, `gclid`, `?source=` override attempts) are stripped by default (`APPEND_UTM=false`, `PASS_THROUGH_UTM=false`).
  - Day-1 default runs stateless (`METRICS_ENABLED="false"`). When `METRICS_ENABLED="true"` is authorized, `GET` requests record strictly `{slug, utc_day, referrer_bucket}` in Workers Analytics Engine dataset `two_go_clicks` (unknown paths collapse to `__fallback__` and referrers collapse to a closed 14-value enum).

## Canonical Routes (21 Explicit + `/*` Fallback)

| Slug | Destination | `source` Tag | Stage |
|---|---|---|---|
| `/` | `https://togetherweown.com/join?source=go_root` | `go_root` | `stage0` |
| `/join` | `https://togetherweown.com/join?source=go_join` | `go_join` | `stage0` |
| `/events` | `https://togetherweown.com/events` | `—` | `stage0` |
| `/cal` | `https://togetherweown.com/events.ics` | `—` | `stage0` |
| `/sunday` | `https://togetherweown.com/join?source=stage0_sunday` | `stage0_sunday` | `stage0` |
| `/friends` | `https://togetherweown.com/join?source=stage0_friend_invite` | `stage0_friend_invite` | `stage0` |
| `/reddit` | `https://togetherweown.com/join?source=stage0_reddit_rebuild` | `stage0_reddit_rebuild` | `stage0` |
| `/reddit-ad` | `https://togetherweown.com/join?source=stage0_reddit_promoted` | `stage0_reddit_promoted` | `stage1_locked` |
| `/eventbrite` | `https://togetherweown.com/join?source=stage0_eventbrite_anchor` | `stage0_eventbrite_anchor` | `stage0` |
| `/steam` | `https://togetherweown.com/join?source=stage0_steam_group` | `stage0_steam_group` | `stage0` |
| `/x` | `https://togetherweown.com/join?source=stage0_x_anchor` | `stage0_x_anchor` | `stage0` |
| `/x-ad` | `https://togetherweown.com/join?source=stage0_x_paid_anchor` | `stage0_x_paid_anchor` | `stage1_locked` |
| `/bsky` | `https://togetherweown.com/join?source=stage0_bsky_rebuild` | `stage0_bsky_rebuild` | `stage0` |
| `/ig` | `https://togetherweown.com/join?source=stage0_ig_bio` | `stage0_ig_bio` | `stage0` |
| `/story` | `https://togetherweown.com/join?source=stage0_ig_story_dayone` | `stage0_ig_story_dayone` | `stage0` |
| `/reels` | `https://togetherweown.com/join?source=stage0_ig_reels_dayone` | `stage0_ig_reels_dayone` | `stage0` |
| `/tiktok` | `https://togetherweown.com/join?source=stage0_tiktok_dayone` | `stage0_tiktok_dayone` | `stage0` |
| `/shorts` | `https://togetherweown.com/join?source=stage0_yt_shorts_dayone` | `stage0_yt_shorts_dayone` | `stage0` |
| `/meta` | `https://togetherweown.com/join?source=stage0_meta_founding` | `stage0_meta_founding` | `stage0_organic_stage1_paid` |
| `/threads` | `https://togetherweown.com/join?source=stage0_threads_founding` | `stage0_threads_founding` | `stage0` |
| `/discord-share` | `https://togetherweown.com/join?source=discord_launch_v2_share` | `discord_launch_v2_share` | `post_cutover` |
| `/*` *(fallback)* | `https://togetherweown.com/join?source=go_fallback` | `go_fallback` | `stage0` |

Utility endpoints: `/_health` (`200` JSON), `/robots.txt` (`Disallow: /`), `/favicon.ico` (`204`).

## Checks & Deploy

```bash
npm ci
npm run check
npm run deploy:dry-run
```

## Protected redirector releases

`Redirector release` runs from `main` with the exact commit SHA. Restrict its
`staging` and `production` GitHub environments to `main`. Each uses environment
secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Set
`WORKERS_DEV_SUBDOMAIN` in staging. Scope the production token to the existing
`two-go-links` Worker. Use a separate staging token. Creating or deleting test
Workers requires account-level Workers access, so deploy staging in a test
account when available and keep its environment restricted to main.

1. Dispatch `qualify` for the acceptance site. Read the smoke Rays in Workers
   Logs and Traces. Confirm the structured log has the resolved route, method,
   and status for each redirect, and that each Ray has a trace. Verify the
   synthetic marker from the request URL and Referer is absent from both
   streams. Record whether the raw `/release-check` fallback path appears in
   either stream. Verify any Cloudflare metadata against the privacy policy.
   Dispatch `cleanup` to remove the test site.
2. Dispatch `stage` on the same SHA. Record the successful run ID, the single
   serving production version ID, and independent approval of the release plan.
3. Dispatch `promote` with that SHA, staging run ID and current version ID.
   The workflow captures the serving version and its telemetry profile before
   upload. It records that snapshot with the new version ID before switching
   traffic. If the enabled settings already match the release, they carry
   across the version switch without a settings write. The workflow rolls back
   if production verification fails. Verify the production smoke Rays in both
   streams, watch health and errors for 30 minutes, and record ingestion after
   the first full day.
4. For a regression after the workflow finishes, dispatch `rollback` with the
   serving version ID as `expected_version` and the promotion's run ID as
   `rollback_run`. The workflow loads the promotion's
   `redirector-rollback-<candidate-version>` artifact and checks that its
   candidate is still serving 100% of traffic. It verifies or restores the
   captured privacy-safe telemetry profile, then restores the previous
   version even if the settings request or readback fails. It confirms the
   prior version is serving 100% of traffic and checks the known and fallback
   redirects with GET and HEAD. Both rollback paths report telemetry and
   Worker recovery separately. A failed telemetry restore keeps the workflow
   failed even when the redirect checks pass.

   The artifact must still be retained by GitHub Actions. A completed
   promotion run with a failed automatic restore can also supply the artifact.
   The workflow also recognizes the artifact from the
   [first production promotion](https://github.com/TogetherWeOwn/two-go-links/actions/runs/47417284170)
   when that run's candidate is still serving.

## Aggregate Click Query (When `METRICS_ENABLED="true"`)

```sql
SELECT
  blob1 AS slug,
  blob2 AS utc_day,
  blob3 AS referrer_bucket,
  SUM(_sample_interval * double1) AS clicks
FROM two_go_clicks
WHERE timestamp >= NOW() - INTERVAL '90' DAY
GROUP BY 1, 2, 3
ORDER BY 2 DESC, 4 DESC;
```
