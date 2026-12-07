# Short links on go.two.gg

`go.two.gg` sends campaign short links to Together We Own (`https://togetherweown.com`). Every link answers with a `302` and tags the visit with a `source` so sign-ups can be traced to a campaign. Unknown paths fall back to the join page.

## Routes (21 Explicit + `/*` Fallback)

| Slug              | Destination                                                      | `source` Tag               | Stage                        |
| ----------------- | ---------------------------------------------------------------- | -------------------------- | ---------------------------- |
| `/`               | `https://togetherweown.com/join?source=go_root`                  | `go_root`                  | `stage0`                     |
| `/join`           | `https://togetherweown.com/join?source=go_join`                  | `go_join`                  | `stage0`                     |
| `/events`         | `https://togetherweown.com/events`                               | `—`                        | `stage0`                     |
| `/cal`            | `https://togetherweown.com/events.ics`                           | `—`                        | `stage0`                     |
| `/sunday`         | `https://togetherweown.com/join?source=stage0_sunday`            | `stage0_sunday`            | `stage0`                     |
| `/friends`        | `https://togetherweown.com/join?source=stage0_friend_invite`     | `stage0_friend_invite`     | `stage0`                     |
| `/reddit`         | `https://togetherweown.com/join?source=stage0_reddit_rebuild`    | `stage0_reddit_rebuild`    | `stage0`                     |
| `/reddit-ad`      | `https://togetherweown.com/join?source=stage0_reddit_promoted`   | `stage0_reddit_promoted`   | `stage1_locked`              |
| `/eventbrite`     | `https://togetherweown.com/join?source=stage0_eventbrite_anchor` | `stage0_eventbrite_anchor` | `stage0`                     |
| `/steam`          | `https://togetherweown.com/join?source=stage0_steam_group`       | `stage0_steam_group`       | `stage0`                     |
| `/x`              | `https://togetherweown.com/join?source=stage0_x_anchor`          | `stage0_x_anchor`          | `stage0`                     |
| `/x-ad`           | `https://togetherweown.com/join?source=stage0_x_paid_anchor`     | `stage0_x_paid_anchor`     | `stage1_locked`              |
| `/bsky`           | `https://togetherweown.com/join?source=stage0_bsky_rebuild`      | `stage0_bsky_rebuild`      | `stage0`                     |
| `/ig`             | `https://togetherweown.com/join?source=stage0_ig_bio`            | `stage0_ig_bio`            | `stage0`                     |
| `/story`          | `https://togetherweown.com/join?source=stage0_ig_story_dayone`   | `stage0_ig_story_dayone`   | `stage0`                     |
| `/reels`          | `https://togetherweown.com/join?source=stage0_ig_reels_dayone`   | `stage0_ig_reels_dayone`   | `stage0`                     |
| `/tiktok`         | `https://togetherweown.com/join?source=stage0_tiktok_dayone`     | `stage0_tiktok_dayone`     | `stage0`                     |
| `/shorts`         | `https://togetherweown.com/join?source=stage0_yt_shorts_dayone`  | `stage0_yt_shorts_dayone`  | `stage0`                     |
| `/meta`           | `https://togetherweown.com/join?source=stage0_meta_founding`     | `stage0_meta_founding`     | `stage0_organic_stage1_paid` |
| `/threads`        | `https://togetherweown.com/join?source=stage0_threads_founding`  | `stage0_threads_founding`  | `stage0`                     |
| `/discord-share`  | `https://togetherweown.com/join?source=discord_launch_v2_share`  | `discord_launch_v2_share`  | `post_cutover`               |
| `/*` _(fallback)_ | `https://togetherweown.com/join?source=go_fallback`              | `go_fallback`              | `stage0`                     |

Utility endpoints: `/_health` (`200` JSON), `/robots.txt` (`Disallow: /`), `/favicon.ico` (`204`).
