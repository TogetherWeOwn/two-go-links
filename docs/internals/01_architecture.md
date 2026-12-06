# Architecture

One Cloudflare Worker (`src/worker.ts`) on the Custom Domain `go.two.gg`. It has no storage of its own and no dependencies at run time. Routes live in `src/routes.ts`, referrer bucketing in `src/referrer.ts`, and deploy settings in `wrangler.jsonc`.

## Guarantees

- **Host scope:** Custom Domain `go.two.gg` only (`two.gg` apex and `www.two.gg` stay separate `301` redirects to `https://togetherweown.com`, never wildcard `*.two.gg`).
- **302 redirects:** All 21 campaign slugs plus `/*` fallback return `302 Found` with:
  - `X-Robots-Tag: noindex, nofollow`
  - `Cache-Control: no-store`
  - `Referrer-Policy: no-referrer`
  - `X-Content-Type-Options: nosniff`
- **Telemetry and privacy** (see below)
  - Workers Logs records a structured event for each redirect with its known route or `__fallback__`, method, and status. Invocation logs are disabled because Cloudflare's URL-query redaction leaves query strings in the `Referer` header. Native Workers Traces use URL-query redaction but record the request path, User-Agent with parsed browser, OS and device details, city-level location, ASN, and `Accept-Language`. Cloudflare can retain Logs and Traces for up to seven days. Production activation follows [privacy policy v12](https://togetherweown.com/privacy).
  - The redirector sets no cookies. Its click counters store no IP addresses, User-Agent strings, geolocation, or Discord IDs.
  - Incoming query strings (`fbclid`, `gclid`, `?source=` override attempts) are stripped by default (`APPEND_UTM=false`, `PASS_THROUGH_UTM=false`).
  - Day-1 default runs stateless (`METRICS_ENABLED="false"`). When `METRICS_ENABLED="true"` is authorized, `GET` requests record strictly `{slug, utc_day, referrer_bucket}` in Workers Analytics Engine dataset `two_go_clicks` (unknown paths collapse to `__fallback__` and referrers collapse to a closed 14-value enum).

## Telemetry and privacy

The rules above are a privacy commitment, not an implementation detail. A change that records more about a visitor (headers, IP-derived data, full referrers, query strings) needs the owner's sign-off and a matching privacy policy update before it ships.

## Click counts (when `METRICS_ENABLED="true"`)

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

## Releases

Staging is a separate Worker, `two-go-links-staging`, on `workers.dev`. Production releases upload a version tagged with the release commit and switch traffic to it with `scripts/redirect-release.mjs`, which captures the serving version and telemetry settings first and restores them if the production smoke fails. See [Release](../operations/03_release.md) and [Production rollback](../operations/04_rollback.md).
