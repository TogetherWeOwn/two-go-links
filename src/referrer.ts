/** Closed 14-value referrer platform taxonomy (zero raw URLs or arbitrary hostnames). */
export const REFERRER_BUCKETS = [
  "direct",
  "reddit",
  "x",
  "instagram",
  "facebook",
  "threads",
  "bluesky",
  "tiktok",
  "youtube",
  "eventbrite",
  "steam",
  "discord",
  "search",
  "other",
] as const;

export type ReferrerBucket = (typeof REFERRER_BUCKETS)[number];

const PLATFORM_DOMAINS: ReadonlyArray<readonly [ReferrerBucket, readonly string[]]> = [
  ["reddit", ["reddit.com", "redd.it"]],
  ["x", ["x.com", "t.co", "twitter.com"]],
  ["instagram", ["instagram.com", "l.instagram.com"]],
  ["facebook", ["facebook.com", "fb.com", "l.facebook.com", "lm.facebook.com", "m.facebook.com"]],
  ["threads", ["threads.net", "threads.com"]],
  ["bluesky", ["bsky.app", "bsky.social"]],
  ["tiktok", ["tiktok.com", "vm.tiktok.com"]],
  ["youtube", ["youtube.com", "youtu.be", "m.youtube.com"]],
  ["eventbrite", ["eventbrite.com", "eventbrite.co.uk", "eventbrite.ca", "evbuc.com"]],
  ["steam", ["steamcommunity.com", "steampowered.com", "s.team"]],
  ["discord", ["discord.com", "discord.gg", "discordapp.com"]],
  [
    "search",
    [
      "bing.com",
      "duckduckgo.com",
      "search.brave.com",
      "kagi.com",
      "ecosia.org",
      "yahoo.com",
      "startpage.com",
      "perplexity.ai",
      "chatgpt.com",
    ],
  ],
];

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function isGoogleSearchHost(host: string): boolean {
  return /^((www|encrypted)\.)?google\.[a-z]{2,3}(\.[a-z]{2})?$/.test(host);
}

/** Map an optional Referer header into the closed coarse bucket enum. */
export function classifyReferrer(refererHeader: string | null): ReferrerBucket {
  if (!refererHeader) return "direct";
  const trimmed = refererHeader.trim();
  if (!trimmed) return "direct";

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "direct";
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "direct";
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host) return "direct";

  if (isGoogleSearchHost(host)) {
    return "search";
  }

  for (const [bucket, domains] of PLATFORM_DOMAINS) {
    if (domains.some((domain) => hostMatches(host, domain))) {
      return bucket;
    }
  }

  return "other";
}
