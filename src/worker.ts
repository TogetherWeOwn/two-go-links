import { classifyReferrer } from "./referrer.ts";
import {
  FALLBACK_METRIC_SLUG,
  FALLBACK_ROUTE,
  ROUTES,
  type RouteEntry,
  type UtmKey,
} from "./routes.ts";

export interface AnalyticsEngineDatasetLike {
  writeDataPoint(event?: {
    blobs?: Array<string | ArrayBuffer | null>;
    doubles?: number[];
    indexes?: Array<string | ArrayBuffer | null>;
  }): void;
}

export interface Env {
  CANONICAL_HOST?: string;
  METRICS_ENABLED?: string;
  APPEND_UTM?: string;
  PASS_THROUGH_UTM?: string;
  CLICKS?: AnalyticsEngineDatasetLike;
}

const ALLOWLISTED_UTM_KEYS: readonly UtmKey[] = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
];

const UTM_VALUE_RE = /^[a-z0-9_-]{1,64}$/;
const REDIRECT_STATUS = 302;

const BASE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

/** Normalize path to lowercase with trailing slashes stripped (preserving `/`). */
export function normalizePath(pathname: string): string {
  const lower = pathname.toLowerCase();
  if (lower.length <= 1) return "/";
  const trimmed = lower.replace(/\/+$/, "");
  return trimmed.length === 0 ? "/" : trimmed;
}

function isEnabled(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === "true";
}

function sanitizeUtmValue(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const clean = raw.trim().toLowerCase();
  return UTM_VALUE_RE.test(clean) ? clean : null;
}

/**
 * Resolve final redirect Location URL without ever letting incoming query
 * parameters override the canonical `source` tag or leak arbitrary tracking junk.
 */
export function buildDestination(
  route: RouteEntry,
  incomingSearchParams: URLSearchParams,
  env: Env,
): string {
  const appendUtm = isEnabled(env.APPEND_UTM);
  const passThroughUtm = isEnabled(env.PASS_THROUGH_UTM);

  if (!appendUtm && !passThroughUtm) {
    return route.target;
  }

  const dest = new URL(route.target);

  if (appendUtm && route.utm) {
    for (const key of ALLOWLISTED_UTM_KEYS) {
      const val = sanitizeUtmValue(route.utm[key]);
      if (val && !dest.searchParams.has(key)) {
        dest.searchParams.set(key, val);
      }
    }
  }

  if (passThroughUtm) {
    for (const key of ALLOWLISTED_UTM_KEYS) {
      const val = sanitizeUtmValue(incomingSearchParams.get(key));
      if (val && !dest.searchParams.has(key)) {
        dest.searchParams.set(key, val);
      }
    }
  }

  return dest.toString();
}

function resolveRoute(normalizedPath: string): {
  route: RouteEntry;
  metricSlug: string;
} {
  if (Object.hasOwn(ROUTES, normalizedPath)) {
    const matched = ROUTES[normalizedPath];
    if (matched) {
      return { route: matched, metricSlug: normalizedPath };
    }
  }
  return { route: FALLBACK_ROUTE, metricSlug: FALLBACK_METRIC_SLUG };
}

function emitAggregateClick(
  env: Env,
  metricSlug: string,
  refererHeader: string | null,
  now: Date,
): void {
  if (!isEnabled(env.METRICS_ENABLED) || !env.CLICKS) {
    return;
  }
  const utcDay = now.toISOString().slice(0, 10);
  const referrerBucket = classifyReferrer(refererHeader);
  try {
    env.CLICKS.writeDataPoint({
      blobs: [metricSlug, utcDay, referrerBucket],
      doubles: [1],
      indexes: [metricSlug],
    });
  } catch {
    // Telemetry failure must never interrupt or fail a user redirect.
  }
}

export function handleRequest(
  request: Request,
  env: Env = {},
  now: Date = new Date(),
): Response {
  const url = new URL(request.url);
  const canonicalHost = (env.CANONICAL_HOST ?? "go.two.gg").trim().toLowerCase();

  if (url.hostname.toLowerCase() !== canonicalHost) {
    return new Response("Not Found\n", {
      status: 404,
      headers: {
        ...BASE_SECURITY_HEADERS,
        "Cache-Control": "no-store",
        "Content-Type": "text/plain; charset=utf-8",
      },
    });
  }

  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return new Response("Method Not Allowed\n", {
      status: 405,
      headers: {
        ...BASE_SECURITY_HEADERS,
        Allow: "GET, HEAD",
        "Cache-Control": "no-store",
        "Content-Type": "text/plain; charset=utf-8",
      },
    });
  }

  const normalized = normalizePath(url.pathname);

  if (normalized === "/robots.txt") {
    return new Response(
      method === "HEAD" ? null : "User-agent: *\nDisallow: /\n",
      {
        status: 200,
        headers: {
          ...BASE_SECURITY_HEADERS,
          "Cache-Control": "public, max-age=86400",
          "Content-Type": "text/plain; charset=utf-8",
        },
      },
    );
  }

  if (normalized === "/favicon.ico") {
    return new Response(null, {
      status: 204,
      headers: {
        ...BASE_SECURITY_HEADERS,
        "Cache-Control": "public, max-age=86400",
      },
    });
  }

  if (normalized === "/_health") {
    const body =
      method === "HEAD"
        ? null
        : JSON.stringify({
            ok: true,
            host: canonicalHost,
            routes: Object.keys(ROUTES).length,
            metricsEnabled: isEnabled(env.METRICS_ENABLED),
          });
    return new Response(body, {
      status: 200,
      headers: {
        ...BASE_SECURITY_HEADERS,
        "Cache-Control": "no-store",
        "Content-Type": "application/json; charset=utf-8",
      },
    });
  }

  const { route, metricSlug } = resolveRoute(normalized);
  const destination = buildDestination(route, url.searchParams, env);

  if (method === "GET") {
    emitAggregateClick(env, metricSlug, request.headers.get("referer"), now);
  }

  // Invocation logs are disabled because their Referer can retain query strings.
  console.info({ event: "redirect", route: metricSlug, method, status: REDIRECT_STATUS });

  return new Response(null, {
    status: REDIRECT_STATUS,
    headers: {
      ...BASE_SECURITY_HEADERS,
      Location: destination,
      "Cache-Control": "no-store",
    },
  });
}

const worker: ExportedHandler<Env> = {
  fetch(request: Request, env: Env): Response {
    return handleRequest(request, env);
  },
};

export default worker;
