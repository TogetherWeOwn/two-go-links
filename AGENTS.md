# TWO Go Links

- A redirect records nothing beyond what [01_architecture.md](docs/internals/01_architecture.md) lists.
- Campaign links are printed and posted. Never change a live route's destination or `source` tag. Add a route.
- Production releases go through `release.yml`, which takes a snapshot and restores it when a route breaks.
- No runtime dependencies and no storage.
