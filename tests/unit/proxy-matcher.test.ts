import { describe, expect, it, vi } from "vitest";
// Next's own matcher compiler and runtime: the same code that decides, for a
// built application, whether proxy() runs for a request.
import * as pageStaticInfo from "next/dist/build/analysis/get-page-static-info";
import type { ProxyMatcher } from "next/dist/build/analysis/get-page-static-info";
import { getMiddlewareRouteMatcher } from "next/dist/shared/lib/router/utils/middleware-route-matcher";

vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: vi.fn().mockResolvedValue(true), checkRateLimitById: vi.fn().mockResolvedValue(true), getClientIp: () => "203.0.113.1" }));
vi.mock("@/lib/rateLimitIdentity", () => ({ verifiedRateLimitIdentity: vi.fn().mockResolvedValue(null) }));

import { config } from "@/proxy";

// Not part of Next's public typings; the build calls it with `config.matcher`.
const { getMiddlewareMatchers } = pageStaticInfo as unknown as {
  getMiddlewareMatchers: (matcher: unknown, nextConfig: Record<string, unknown>) => ProxyMatcher[];
};
type MatcherRequest = Parameters<ReturnType<typeof getMiddlewareRouteMatcher>>[1];

const matches = getMiddlewareRouteMatcher(getMiddlewareMatchers(config.matcher, {}));

function proxyRuns(pathname: string, headers: Record<string, string> = {}) {
  return matches(pathname, { headers } as unknown as MatcherRequest, {});
}

describe("proxy matcher coverage", () => {
  it("runs for organisation slugs that merely start with an excluded prefix", () => {
    for (const path of [
      "/apidays",
      "/apidays/summit-2027",
      "/apidays/summit-2027/check-in",
      "/apidays/summit-2027/team/" + "j".repeat(43),
      "/api-first-meetup/launch",
      "/favicon-icons",
      "/favicon-icons/launch",
      "/apiAb12",
      "/apiary",
      "/api-club/some-event",
      "/apix/y/team/" + "z".repeat(43),
    ]) {
      expect(proxyRuns(path), path).toBe(true);
    }
  });

  it("still covers ordinary pages and every API route", () => {
    for (const path of ["/", "/acme", "/acme/launch", "/discover", "/search", "/ticket/abcdefgh", "/dashboard/acme", "/api", "/api/rsvp", "/api/ticket/abcdefgh/status", "/api/mobile/v1/me"]) {
      expect(proxyRuns(path), path).toBe(true);
    }
  });

  it("skips only real static assets", () => {
    for (const path of ["/_next/static/chunks/main.js", "/_next/static/", "/_next/image", "/_next/image/", "/favicon.ico"]) {
      expect(proxyRuns(path), path).toBe(false);
    }
  });

  it("runs for paths that only start with the letters of a static prefix", () => {
    for (const path of ["/_next/staticx", "/_next/static", "/_next/static-files/a", "/_next/imagex", "/_next/images/a", "/favicon.icox", "/favicon.ico/x", "/faviconXico", "/_next", "/_next/data"]) {
      expect(proxyRuns(path), path).toBe(true);
    }
  });

  it("runs whatever prefetch header a client sends", () => {
    const prefetchHeaders: Array<Record<string, string>> = [
      { purpose: "prefetch" },
      { "sec-purpose": "prefetch" },
      { "next-router-prefetch": "1" },
      { rsc: "1", "next-router-prefetch": "1" },
      { rsc: "1", "next-router-prefetch": "1", "next-router-segment-prefetch": "/_tree" },
    ];
    for (const headers of prefetchHeaders) {
      const label = JSON.stringify(headers);
      for (const path of ["/", "/login", "/acme/launch", "/apidays", "/ticket/abcdefgh", "/discover", "/search", "/api/rsvp", "/no-such-page"]) {
        expect(proxyRuns(path, headers), `${path} ${label}`).toBe(true);
        // A Server Action can be posted to any page URL.
        expect(proxyRuns(path, { ...headers, "next-action": "0123456789abcdef" }), `action ${path} ${label}`).toBe(true);
      }
      expect(proxyRuns("/_next/static/chunks/main.js", headers), label).toBe(false);
    }
  });

  it("runs for percent-encoded and mixed-case spellings of API and page paths", () => {
    for (const path of ["/%61pi/rsvp", "/%61pi/mobile/v1/auth/login", "/%2561pi/rsvp", "/API/rsvp", "/Api/auth/callback/credentials", "/api%2Frsvp", "/%64iscover", "/%5Fnext/static/x.js", "/favicon%2Eico"]) {
      expect(proxyRuns(path), path).toBe(true);
    }
  });
});
