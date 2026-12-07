import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { classifyReferrer, REFERRER_BUCKETS } from "../src/referrer.ts";
import { FALLBACK_METRIC_SLUG, FALLBACK_ROUTE, ROUTES, SOURCE_TAG_RE } from "../src/routes.ts";
import {
  handleRequest,
  normalizePath,
  type AnalyticsEngineDatasetLike,
  type Env,
} from "../src/worker.ts";

interface RecordedPoint {
  blobs?: Array<string | ArrayBuffer | null>;
  doubles?: number[];
  indexes?: Array<string | ArrayBuffer | null>;
}

function makeMockClicks(): {
  dataset: AnalyticsEngineDatasetLike;
  points: RecordedPoint[];
} {
  const points: RecordedPoint[] = [];
  return {
    points,
    dataset: {
      writeDataPoint(event) {
        if (event) points.push(event);
      },
    },
  };
}

function assertRedirectHygiene(res: Response, expectedLocation: string): void {
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), expectedLocation);
  assert.equal(res.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("set-cookie"), null);
}

describe("ROUTES invariants", () => {
  it("contains all 21 explicit routes with valid canonical targets and source tags", () => {
    const entries = Object.entries(ROUTES);
    assert.equal(entries.length, 21);

    for (const [slug, entry] of entries) {
      assert.ok(slug.startsWith("/"), `slug must start with '/': ${slug}`);
      assert.equal(slug, slug.toLowerCase(), `slug must be lowercase: ${slug}`);

      const url = new URL(entry.target);
      assert.equal(url.origin, "https://togetherweown.com");
      const querySource = url.searchParams.get("source");
      assert.equal(querySource, entry.source);

      if (entry.source !== null) {
        assert.match(entry.source, SOURCE_TAG_RE);
      }
    }

    const fallbackUrl = new URL(FALLBACK_ROUTE.target);
    assert.equal(fallbackUrl.origin, "https://togetherweown.com");
    assert.equal(fallbackUrl.searchParams.get("source"), FALLBACK_ROUTE.source);
    assert.match(FALLBACK_ROUTE.source ?? "", SOURCE_TAG_RE);
  });
});

describe("normalizePath", () => {
  it("lowercases and strips trailing slashes while preserving root", () => {
    assert.equal(normalizePath("/"), "/");
    assert.equal(normalizePath("///"), "/");
    assert.equal(normalizePath("/Sunday"), "/sunday");
    assert.equal(normalizePath("/Sunday///"), "/sunday");
    assert.equal(normalizePath("/Discord-Share/"), "/discord-share");
  });
});

describe("handleRequest routing & security headers", () => {
  it("serves 302 redirects and security headers for every configured route", () => {
    for (const [slug, entry] of Object.entries(ROUTES)) {
      const req = new Request(`https://go.two.gg${slug}`);
      const res = handleRequest(req, { METRICS_ENABLED: "false" });
      assertRedirectHygiene(res, entry.target);
    }
  });

  it("normalizes mixed-case and trailing slashes", () => {
    const res1 = handleRequest(new Request("https://go.two.gg/Sunday/"));
    assertRedirectHygiene(res1, "https://togetherweown.com/join?source=stage0_sunday");

    const res2 = handleRequest(new Request("https://go.two.gg/EVENTS///"));
    assertRedirectHygiene(res2, "https://togetherweown.com/events");

    const res3 = handleRequest(new Request("https://go.two.gg/Discord-Share/"));
    assertRedirectHygiene(res3, "https://togetherweown.com/join?source=discord_launch_v2_share");
  });

  it("routes unknown paths and prototype property names to go_fallback", () => {
    for (const path of [
      "/unknown-campaign",
      "/__proto__",
      "/constructor",
      "/toString",
      "/discord",
    ]) {
      const res = handleRequest(new Request(`https://go.two.gg${path}`));
      assertRedirectHygiene(res, FALLBACK_ROUTE.target);
    }
  });

  it("strips incoming query params and blocks ?source= overrides by default", () => {
    const res = handleRequest(
      new Request("https://go.two.gg/sunday?source=hijack&fbclid=abc&utm_source=leak"),
    );
    assertRedirectHygiene(res, "https://togetherweown.com/join?source=stage0_sunday");
  });

  it("supports opt-in PASS_THROUGH_UTM without allowing source overrides", () => {
    const res = handleRequest(
      new Request(
        "https://go.two.gg/reddit?source=hijack&utm_source=Reddit&utm_medium=Social_Post&utm_campaign=Bad Value!&fbclid=123",
      ),
      { PASS_THROUGH_UTM: "true" },
    );
    assertRedirectHygiene(
      res,
      "https://togetherweown.com/join?source=stage0_reddit_rebuild&utm_source=reddit&utm_medium=social_post",
    );
  });

  it("enforces host guard and GET/HEAD method guard", () => {
    const wrongHost = handleRequest(new Request("https://two.gg/sunday"));
    assert.equal(wrongHost.status, 404);
    assert.equal(wrongHost.headers.get("x-robots-tag"), "noindex, nofollow");

    for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
      const badMethod = handleRequest(new Request("https://go.two.gg/sunday", { method }));
      assert.equal(badMethod.status, 405);
      assert.equal(badMethod.headers.get("allow"), "GET, HEAD");
    }
  });

  it("serves utility routes /robots.txt, /favicon.ico, and /_health without metrics", async () => {
    const { dataset, points } = makeMockClicks();
    const env: Env = { METRICS_ENABLED: "true", CLICKS: dataset };

    const robots = handleRequest(new Request("https://go.two.gg/robots.txt"), env);
    assert.equal(robots.status, 200);
    assert.equal(robots.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.equal(await robots.text(), "User-agent: *\nDisallow: /\n");

    const favicon = handleRequest(new Request("https://go.two.gg/favicon.ico"), env);
    assert.equal(favicon.status, 204);

    const health = handleRequest(new Request("https://go.two.gg/_health"), env);
    assert.equal(health.status, 200);
    const json = (await health.json()) as Record<string, unknown>;
    assert.deepEqual(json, {
      ok: true,
      host: "go.two.gg",
      routes: 21,
      metricsEnabled: true,
    });

    assert.equal(points.length, 0);
  });
});

it("logs only the resolved route, method, and status for redirects", (t) => {
  const info = t.mock.method(console, "info", () => {});
  const headers = {
    Referer: "https://example.invalid/private-path?token=referrer-marker",
    "User-Agent": "private-browser-marker",
    "CF-Connecting-IP": "203.0.113.42",
  };
  assertRedirectHygiene(
    handleRequest(new Request("https://go.two.gg/Join/?source=query-marker", { headers })),
    "https://togetherweown.com/join?source=go_join",
  );
  assertRedirectHygiene(
    handleRequest(
      new Request("https://go.two.gg/private-path?source=query-marker", {
        headers,
        method: "HEAD",
      }),
    ),
    FALLBACK_ROUTE.target,
  );
  assert.deepEqual(
    info.mock.calls.map(({ arguments: args }) => args),
    [
      [{ event: "redirect", route: "/join", method: "GET", status: 302 }],
      [{ event: "redirect", route: FALLBACK_METRIC_SLUG, method: "HEAD", status: 302 }],
    ],
  );
});

describe("privacy-safe aggregate click metrics", () => {
  const fixedNow = new Date("2026-11-28T22:40:15.123Z");

  it("emits zero points when METRICS_ENABLED is false (Day-1 stateless default)", () => {
    const { dataset, points } = makeMockClicks();
    const res = handleRequest(
      new Request("https://go.two.gg/sunday", {
        headers: { Referer: "https://old.reddit.com/r/gaming" },
      }),
      { METRICS_ENABLED: "false", CLICKS: dataset },
      fixedNow,
    );
    assertRedirectHygiene(res, "https://togetherweown.com/join?source=stage0_sunday");
    assert.equal(points.length, 0);
  });

  it("emits strictly closed-enum {slug, utc_day, referrer_bucket} on GET when enabled", () => {
    const { dataset, points } = makeMockClicks();
    const res = handleRequest(
      new Request("https://go.two.gg/Sunday/?fbclid=secret", {
        headers: {
          Referer: "https://old.reddit.com/r/gaming/comments/123?token=pii",
          "User-Agent": "Mozilla/5.0 SecretBrowser",
          "CF-Connecting-IP": "203.0.113.42",
        },
      }),
      { METRICS_ENABLED: "true", CLICKS: dataset },
      fixedNow,
    );
    assertRedirectHygiene(res, "https://togetherweown.com/join?source=stage0_sunday");
    assert.equal(points.length, 1);
    assert.deepEqual(points[0], {
      blobs: ["/sunday", "2026-11-28", "reddit"],
      doubles: [1],
      indexes: ["/sunday"],
    });
  });

  it("collapses arbitrary unknown paths into __fallback__ so raw paths are never stored", () => {
    const { dataset, points } = makeMockClicks();
    const res = handleRequest(
      new Request("https://go.two.gg/some-random-typo-or-pii-path"),
      { METRICS_ENABLED: "true", CLICKS: dataset },
      fixedNow,
    );
    assertRedirectHygiene(res, FALLBACK_ROUTE.target);
    assert.equal(points.length, 1);
    assert.deepEqual(points[0], {
      blobs: [FALLBACK_METRIC_SLUG, "2026-11-28", "direct"],
      doubles: [1],
      indexes: [FALLBACK_METRIC_SLUG],
    });
  });

  it("does not emit metrics on HEAD requests and swallows Analytics Engine errors safely", () => {
    const { dataset, points } = makeMockClicks();
    const headRes = handleRequest(
      new Request("https://go.two.gg/sunday", { method: "HEAD" }),
      { METRICS_ENABLED: "true", CLICKS: dataset },
      fixedNow,
    );
    assertRedirectHygiene(headRes, "https://togetherweown.com/join?source=stage0_sunday");
    assert.equal(points.length, 0);

    const brokenRes = handleRequest(
      new Request("https://go.two.gg/sunday"),
      {
        METRICS_ENABLED: "true",
        CLICKS: {
          writeDataPoint() {
            throw new Error("dataset unavailable");
          },
        },
      },
      fixedNow,
    );
    assertRedirectHygiene(brokenRes, "https://togetherweown.com/join?source=stage0_sunday");
  });
});

describe("classifyReferrer closed enum", () => {
  it("maps every supported platform and degrades unknown hosts to other/direct", () => {
    const cases: Array<[string | null, (typeof REFERRER_BUCKETS)[number]]> = [
      [null, "direct"],
      ["", "direct"],
      ["not-a-url", "direct"],
      ["javascript:alert(1)", "direct"],
      ["https://www.reddit.com/r/gaming", "reddit"],
      ["https://t.co/xyz", "x"],
      ["https://l.instagram.com/?u=1", "instagram"],
      ["https://lm.facebook.com/", "facebook"],
      ["https://www.threads.net/@togetherweown", "threads"],
      ["https://bsky.app/profile/two", "bluesky"],
      ["https://vm.tiktok.com/abc", "tiktok"],
      ["https://youtu.be/abc", "youtube"],
      ["https://www.eventbrite.com/e/sunday-squad", "eventbrite"],
      ["https://steamcommunity.com/groups/two", "steam"],
      ["https://discord.com/channels/1/2", "discord"],
      ["https://www.google.co.uk/search?q=two", "search"],
      ["https://duckduckgo.com/?q=two", "search"],
      ["https://perplexity.ai/search", "search"],
      ["https://news.ycombinator.com/item?id=1", "other"],
    ];

    for (const [referer, expected] of cases) {
      const got = classifyReferrer(referer);
      assert.equal(got, expected, `referer=${String(referer)}`);
      assert.ok(REFERRER_BUCKETS.includes(got));
    }
  });
});
