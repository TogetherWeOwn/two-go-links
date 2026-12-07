# TWO Go Links (`go.two.gg`)

Zero-bloat Cloudflare Worker that redirects campaign short links on `go.two.gg` to Together We Own (`https://togetherweown.com`). Every link answers with a `302`, sets no cookies, and strips incoming query strings.

## Documentation

- [Routes](./docs/user/README.md)
- [Architecture and privacy](./docs/internals/01_architecture.md)
- [Release](./docs/operations/03_release.md) and [rollback](./docs/operations/04_rollback.md)

[All docs](./docs/README.md) has the full list.

## Contributing

We have limited review capacity. Small, focused fixes are the most likely to be merged. Features need an approved discussion first.

- Read [CONTRIBUTING.md](./CONTRIBUTING.md) before you report a bug or open a pull request.
- Put feature requests in [Ideas](https://github.com/TogetherWeOwn/two-go-links/discussions/categories/ideas).
- Build from source with the [development runbook](./docs/operations/00_development.md#first-checkout). The [architecture overview](./docs/internals/01_architecture.md) explains how it works.

## License

Copyright (c) 2026 TWO Gaming LLC. All rights reserved. No licence is granted to use, copy, modify, or distribute the source code; see [LICENSE](./LICENSE).

## Trademarks

The **TWO Go Links** name, wordmark, logos, and application icons belong to TWO Gaming LLC. Do not use them in a way that suggests official status, sponsorship, or affiliation. For permission requests or to report impersonation, contact [legal@two.gg](mailto:legal@two.gg).
