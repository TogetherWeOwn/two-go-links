# Release runbook

How TWO Go Links ships. The whole flow lives in `.github/workflows/release.yml`; this page explains the parts a person has to know or set up once.

## Channels

| Channel | Trigger                                      | What it produces                                                                                                            |
| ------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| nightly | Scheduled (`17 9 * * *`) or manual `nightly` | A prerelease tagged `vX.Y.Z-nightly.YYYYMMDD.N`, only when `main` is at least 20 hours and one commit past the last nightly |
| stable  | Manual `stable` on a `production-*` tag      | The latest nightly's exact commit, promoted. Stable never ships a commit nightly has not run                                |
| preview | Manual only                                  | An untagged draft release for any branch, never published                                                                   |

Set the repository variable `PAUSE_NIGHTLY=true` to stop scheduled nightlies. Manual runs still work.

Agents may start a release themselves (a manual `nightly`, `stable` or `preview` run of `release.yml`) whenever they are working toward a specific release; it needs no separate approval. The scheduled nightly keeps its `17 9 * * *` (UTC) schedule.

## How a version is decided

The version comes from the tag and is stamped into the build in memory. Nothing is committed before the release. After a stable release, the `finalize` job pushes the version to the branch `release/record-<tag>` and opens the pull request `chore(release): prepare <tag>`. `main` records the version once that pull request merges.

## One-time setup

1. Keep **Allow GitHub Actions to create and approve pull requests** on under Settings > Actions > General. `finalize` opens the version pull request with the workflow's own token, so it needs no app or key.
2. Create an environment named `production` that admits only `production-*` tags. Stable deploys and rollbacks use it. A repository rule lets only the release app and organization owners make, move or delete these tags, so a run on `main` or on any other tag gets no production secret.
3. Register the trusted publisher (OIDC, no stored token) for the registry this project uses, naming workflow `release.yml` and environment `production`.
4. Optional: add `DISCORD_RELEASE_WEBHOOK_URL` for announcements.

## Cutting a stable release

1. Confirm the latest nightly is healthy.
2. Tag the head of `main` and start a stable release on the tag. The tag only opens production. The release still ships the latest nightly's commit.

   ```sh
   tag=production-$(date -u +%Y%m%d-%H%M%S)
   gh api 'repos/{owner}/{repo}/git/refs' -f ref="refs/tags/$tag" -f sha="$(gh api 'repos/{owner}/{repo}/commits/main' --jq .sha)"
   gh workflow run release.yml --ref "$tag" -f channel=stable
   ```

3. Watch `release`, the publish or deploy job, and `finalize`.

## Merging the version pull request

After a stable release, open the pull request that `finalize` prints.

1. Select **Approve workflows to run**. GitHub holds CI because a workflow opened the pull request, and drops the held runs after 30 days.
2. Review and merge it like any other change. If `main` already records a later version, close it instead.

## Recovering

- A failed publisher is never cancelled by a newer run. Fix the cause and re-run the failed jobs.
- `Deploy to production` refuses a re-run, because a re-run keeps its old commit. Start a new stable release instead.
- A release stuck as a draft holds no tag. Delete it and start again.
- If `finalize` fails, re-run the failed jobs. It picks up the branch and pull request it already made. If it reports that the branch holds other changes, delete or rename that branch first.
