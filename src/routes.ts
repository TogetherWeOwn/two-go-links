/** Canonical `two-web-next` `sanitizeSource` validation pattern (lowercase strict). */
export const SOURCE_TAG_RE = /^[a-z0-9][a-z0-9:_-]{0,63}$/;

/** Metric slug emitted for unmatched paths when edge aggregate metrics are enabled. */
export const FALLBACK_METRIC_SLUG = "__fallback__";

export type RouteStage =
  | "stage0"
  | "stage1_locked"
  | "stage0_organic_stage1_paid"
  | "post_cutover";

export type UtmKey =
  | "utm_source"
  | "utm_medium"
  | "utm_campaign"
  | "utm_content"
  | "utm_term";

export type UtmParams = Partial<Record<UtmKey, string>>;

export interface RouteEntry {
  readonly target: string;
  readonly source: string | null;
  readonly stage: RouteStage;
  readonly utm?: UtmParams;
}

export const FALLBACK_ROUTE: RouteEntry = {
  target: "https://togetherweown.com/join?source=go_fallback",
  source: "go_fallback",
  stage: "stage0",
};

/**
 * Canonical 21-route `go.two.gg` campaign short-link map.
 * Synced with Growth's finalized `go-two-gg-slug-map.md`.
 */
export const ROUTES: Readonly<Record<string, RouteEntry>> = {
  "/": {
    target: "https://togetherweown.com/join?source=go_root",
    source: "go_root",
    stage: "stage0",
  },
  "/join": {
    target: "https://togetherweown.com/join?source=go_join",
    source: "go_join",
    stage: "stage0",
  },
  "/events": {
    target: "https://togetherweown.com/events",
    source: null,
    stage: "stage0",
  },
  "/cal": {
    target: "https://togetherweown.com/events.ics",
    source: null,
    stage: "stage0",
  },
  "/sunday": {
    target: "https://togetherweown.com/join?source=stage0_sunday",
    source: "stage0_sunday",
    stage: "stage0",
  },
  "/friends": {
    target: "https://togetherweown.com/join?source=stage0_friend_invite",
    source: "stage0_friend_invite",
    stage: "stage0",
  },
  "/reddit": {
    target: "https://togetherweown.com/join?source=stage0_reddit_rebuild",
    source: "stage0_reddit_rebuild",
    stage: "stage0",
  },
  "/reddit-ad": {
    target: "https://togetherweown.com/join?source=stage0_reddit_promoted",
    source: "stage0_reddit_promoted",
    stage: "stage1_locked",
  },
  "/eventbrite": {
    target: "https://togetherweown.com/join?source=stage0_eventbrite_anchor",
    source: "stage0_eventbrite_anchor",
    stage: "stage0",
  },
  "/steam": {
    target: "https://togetherweown.com/join?source=stage0_steam_group",
    source: "stage0_steam_group",
    stage: "stage0",
  },
  "/x": {
    target: "https://togetherweown.com/join?source=stage0_x_anchor",
    source: "stage0_x_anchor",
    stage: "stage0",
  },
  "/x-ad": {
    target: "https://togetherweown.com/join?source=stage0_x_paid_anchor",
    source: "stage0_x_paid_anchor",
    stage: "stage1_locked",
  },
  "/bsky": {
    target: "https://togetherweown.com/join?source=stage0_bsky_rebuild",
    source: "stage0_bsky_rebuild",
    stage: "stage0",
  },
  "/ig": {
    target: "https://togetherweown.com/join?source=stage0_ig_bio",
    source: "stage0_ig_bio",
    stage: "stage0",
  },
  "/story": {
    target: "https://togetherweown.com/join?source=stage0_ig_story_dayone",
    source: "stage0_ig_story_dayone",
    stage: "stage0",
  },
  "/reels": {
    target: "https://togetherweown.com/join?source=stage0_ig_reels_dayone",
    source: "stage0_ig_reels_dayone",
    stage: "stage0",
  },
  "/tiktok": {
    target: "https://togetherweown.com/join?source=stage0_tiktok_dayone",
    source: "stage0_tiktok_dayone",
    stage: "stage0",
  },
  "/shorts": {
    target: "https://togetherweown.com/join?source=stage0_yt_shorts_dayone",
    source: "stage0_yt_shorts_dayone",
    stage: "stage0",
  },
  "/meta": {
    target: "https://togetherweown.com/join?source=stage0_meta_founding",
    source: "stage0_meta_founding",
    stage: "stage0_organic_stage1_paid",
  },
  "/threads": {
    target: "https://togetherweown.com/join?source=stage0_threads_founding",
    source: "stage0_threads_founding",
    stage: "stage0",
  },
  "/discord-share": {
    target: "https://togetherweown.com/join?source=discord_launch_v2_share",
    source: "discord_launch_v2_share",
    stage: "post_cutover",
  },
};
