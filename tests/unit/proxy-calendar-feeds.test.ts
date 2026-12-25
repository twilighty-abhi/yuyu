import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ checkRateLimit: vi.fn() }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: mocks.checkRateLimit, checkRateLimitById: vi.fn(async () => true), getClientIp: () => "198.18.0.1", notePageLimitRefusal: vi.fn() }));
vi.mock("@/lib/rateLimitIdentity", () => ({ verifiedRateLimitIdentity: vi.fn(async () => null) }));

import { proxy } from "@/proxy";

const ORIGIN = "https://events.example.test";
const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde";

beforeEach(() => {
  mocks.checkRateLimit.mockReset();
  mocks.checkRateLimit.mockResolvedValue(true);
});

describe("calendar feed paths in the proxy (docs/ROUTES.md, Calendar feeds)", () => {
  it("rewrites each feed to its route handler without the page CSP, cache header or page bucket", async () => {
    const cases: Array<[string, string]> = [
      ["/acme/calendar.ics", "/api/calendar/organisation/acme"],
      ["/acme/launch/schedule.ics", "/api/calendar/programme/acme/launch"],
      ["/acme/launch/event.ics", "/api/calendar/event/acme/launch"],
      ["/acme/i/cm123/event.ics", "/api/calendar/instance/acme/cm123"],
      [`/cal/${TOKEN}.ics`, `/api/calendar/personal/${TOKEN}`],
    ];
    for (const [path, target] of cases) {
      mocks.checkRateLimit.mockClear();
      const response = await proxy(new NextRequest(`${ORIGIN}${path}`));
      expect(response.headers.get("x-middleware-rewrite"), path).toBe(`${ORIGIN}${target}`);
      expect(response.headers.get("content-security-policy"), path).toBeNull();
      expect(response.headers.get("cache-control"), path).toBeNull();
      expect(response.headers.get("x-frame-options"), path).toBe("DENY");
      expect(mocks.checkRateLimit.mock.calls.map((call) => call[1]), path).toEqual(["calendarFeed"]);
    }
  });

  it("keeps the personal token's case", async () => {
    expect(TOKEN).toHaveLength(43);
    const response = await proxy(new NextRequest(`${ORIGIN}/cal/${TOKEN}.ics`));
    expect(response.headers.get("x-middleware-rewrite")).toContain(TOKEN);
  });

  it("answers anything but GET and HEAD with 405", async () => {
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
      const response = await proxy(new NextRequest(`${ORIGIN}/acme/calendar.ics`, { method }));
      expect(response.status, method).toBe(405);
      expect(response.headers.get("allow")).toBe("GET, HEAD");
    }
    const head = await proxy(new NextRequest(`${ORIGIN}/acme/calendar.ics`, { method: "HEAD" }));
    expect(head.headers.get("x-middleware-rewrite")).toBe(`${ORIGIN}/api/calendar/organisation/acme`);
  });

  it("answers 429 once the feed bucket is spent", async () => {
    mocks.checkRateLimit.mockResolvedValue(false);
    const response = await proxy(new NextRequest(`${ORIGIN}/acme/calendar.ics`));
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
  });

  it("leaves pages and look-alike paths to the pages", async () => {
    for (const path of ["/acme/launch/schedule", "/Acme/calendar.ics", `/cal/${TOKEN}`, "/cal/short.ics"]) {
      const response = await proxy(new NextRequest(`${ORIGIN}${path}`));
      expect(response.headers.get("x-middleware-rewrite"), path).toBeNull();
      expect(response.headers.get("content-security-policy"), path).toContain("default-src 'self'");
    }
  });
});
