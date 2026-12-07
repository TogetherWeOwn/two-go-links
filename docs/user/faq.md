# FAQ

## Why does a short link drop my query string?

Incoming query strings (`fbclid`, `gclid`, `?source=` overrides) are stripped by default (`APPEND_UTM=false`, `PASS_THROUGH_UTM=false`), so a link always reports the campaign it was made for.

## Does a short link set cookies or track me?

No cookies. Click counters, when enabled, store only the route, the UTC day and a coarse referrer bucket. See [Architecture](../internals/01_architecture.md#telemetry-and-privacy).
