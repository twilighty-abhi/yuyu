import { readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
// The matcher Next uses for `headers()` sources.
import { getPathMatch } from "next/dist/shared/lib/router/utils/path-match";
import nextConfig from "@/next.config";

type HeaderRule = { source: string; headers: Array<{ key: string; value: string }> };
type AppRoute = { file: string; pathname: string; tokenBearing: boolean };

/**
 * The value of one header a response gets from `next.config.ts`: rules apply
 * in order and a later match replaces an earlier one. These headers also
 * replace a value that a route handler sets on its own response.
 */
function headerFor(rules: HeaderRule[], pathname: string, key: string) {
  let value: string | undefined;
  for (const rule of rules) {
    if (!getPathMatch(rule.source, { strict: true })(pathname)) continue;
    for (const header of rule.headers) if (header.key.toLowerCase() === key.toLowerCase()) value = header.value;
  }
  return value;
}

/** Every page and route handler under `app/` as a sample request path. */
function appRoutes(directory = path.join(process.cwd(), "app"), segments: string[] = []): AppRoute[] {
  const routes: AppRoute[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      // Route groups such as `(auth)` are not part of the URL.
      const next = /^\(.+\)$/.test(entry.name) ? segments : [...segments, entry.name];
      routes.push(...appRoutes(path.join(directory, entry.name), next));
    } else if (/^(?:page|route)\.(?:tsx?|jsx?)$/.test(entry.name)) {
      routes.push({
        file: path.join(...segments, entry.name),
        pathname: `/${segments.map((segment) => segment.replace(/^\[\[?(?:\.\.\.)?(.+?)\]?\]$/, "sample-$1")).join("/")}`,
        tokenBearing: segments.some((segment) => /^\[[A-Za-z]*[Tt]oken\]$/.test(segment)),
      });
    }
  }
  return routes;
}

describe("capability link referrer policy", () => {
  it("sends no-referrer on invitation, password-reset and email-verification pages", async () => {
    const rules = await nextConfig.headers!();
    const noReferrer = (source: string) =>
      rules.some((rule) => rule.source === source && rule.headers.some((h) => h.key === "Referrer-Policy" && h.value === "no-referrer"));
    for (const source of ["/join/:kind/:token", "/reset-password", "/verify-email", "/ticket/:token", "/team/:token", "/submit/:token", "/attend/:token", "/pass/:path*", "/display/:token", "/api/display/:token", "/sponsor/:token", "/sponsor/booth/:code", "/speaker/:token", "/proposal/:token", "/:orgSlug/:eventSlug/door", "/email/preferences/:token"]) {
      expect(noReferrer(source), source).toBe(true);
    }
  });

  it("keeps no-referrer on the ticket status, live stream and download routes", async () => {
    const rules = await nextConfig.headers!();
    const token = "t".repeat(24);
    for (const pathname of [
      `/api/ticket/${token}/status`,
      `/api/ticket/${token}/events`,
      `/api/ticket/${token}/download`,
      `/api/ticket/${token}/wallet/apple`,
      `/api/ticket/${token}/wallet/google`,
      `/api/pass/${"p".repeat(43)}/wallet/apple`,
      `/api/pass/${"p".repeat(43)}/wallet/google`,
      `/api/feedback/certificate/${token}`,
      `/ticket/${token}`,
      `/api/ticket/${token}/calendar`,
      `/cal/${"c".repeat(43)}.ics`,
      `/api/calendar/personal/${"c".repeat(43)}`,
      "/api/integrations/notion/callback",
    ]) {
      expect(headerFor(rules, pathname, "Referrer-Policy"), pathname).toBe("no-referrer");
    }
    // Ordinary pages and routes keep the default.
    for (const pathname of ["/acme", "/acme/launch", "/api/rsvp", "/api/health", "/ticket", "/acme/calendar.ics", "/acme/launch/schedule.ics"]) {
      expect(headerFor(rules, pathname, "Referrer-Policy"), pathname).toBe("strict-origin-when-cross-origin");
    }
  });

  it("covers every page and route handler whose path contains a token segment", async () => {
    const rules = await nextConfig.headers!();
    const tokenRoutes = appRoutes().filter((route) => route.tokenBearing);
    expect(tokenRoutes.length).toBeGreaterThanOrEqual(12);
    expect(tokenRoutes.map((route) => route.pathname)).toEqual(expect.arrayContaining([
      "/api/ticket/sample-token/status",
      "/api/ticket/sample-token/events",
      "/api/ticket/sample-token/download",
      "/ticket/sample-token",
    ]));
    for (const route of tokenRoutes) {
      expect(headerFor(rules, route.pathname, "Referrer-Policy"), `${route.file} (${route.pathname})`).toBe("no-referrer");
    }
  });
});

describe("frame protection without the proxy", () => {
  it("denies framing everywhere except the public embed route", async () => {
    const rules = await nextConfig.headers!();
    for (const pathname of ["/", "/acme", "/acme/launch", "/apidays/launch", "/ticket/abc", "/dashboard/acme", "/api/rsvp", "/embedx/a/b"]) {
      expect(headerFor(rules, pathname, "X-Frame-Options"), pathname).toBe("DENY");
    }
    expect(headerFor(rules, "/embed/acme/launch", "X-Frame-Options")).toBeUndefined();
  });
});

describe("runtime configuration", () => {
  it("turns off the unused image optimizer", () => {
    expect(nextConfig.images?.unoptimized).toBe(true);
  });

  it("buffers at most 7 MB of a request body for the proxy, above the Server Action limit", () => {
    expect(nextConfig.experimental?.proxyClientMaxBodySize).toBe("7mb");
    expect(nextConfig.experimental?.serverActions?.bodySizeLimit).toBe("6mb");
  });
});
