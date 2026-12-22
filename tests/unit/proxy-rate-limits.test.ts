import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ checkRateLimit: vi.fn(), checkRateLimitById: vi.fn(), identity: vi.fn() }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: mocks.checkRateLimit, checkRateLimitById: mocks.checkRateLimitById, getClientIp: () => "203.0.113.20" }));
vi.mock("@/lib/rateLimitIdentity", () => ({ verifiedRateLimitIdentity: mocks.identity }));

import { proxy } from "@/proxy";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.checkRateLimit.mockResolvedValue(true);
  mocks.checkRateLimitById.mockResolvedValue(true);
  mocks.identity.mockResolvedValue(null);
});

const action = () => new NextRequest("https://events.example.test/dashboard/acme/event/e1/check-in", { method: "POST", headers: { "next-action": "abc" } });
const api = (path: string, method = "GET") => new NextRequest(`https://events.example.test${path}`, { method });
const buckets = () => [...mocks.checkRateLimit.mock.calls.map((call) => call[1]), ...mocks.checkRateLimitById.mock.calls.map((call) => call[0])];

describe("proxy rate limits", () => {
  it("keeps the per-IP action and global buckets for anonymous requests", async () => {
    await proxy(action());
    await proxy(api("/api/check-in/station", "POST"));
    expect(mocks.checkRateLimit.mock.calls.map((call) => call[1])).toEqual(["action", "global"]);
    expect(mocks.checkRateLimitById).not.toHaveBeenCalled();
  });

  it("limits a verified desk or station per identity under a wider per-IP ceiling", async () => {
    mocks.identity.mockResolvedValue("station:event_1:device_1");
    await proxy(action());
    await proxy(api("/api/check-in/station", "POST"));
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.checkRateLimitById.mock.calls).toEqual([
      ["actionVerified", "station:event_1:device_1"],
      ["verifiedIp", "ip:203.0.113.20"],
      ["globalVerified", "station:event_1:device_1"],
      ["verifiedIp", "ip:203.0.113.20"],
    ]);
  });

  it("refuses when either the identity or the network ceiling is exhausted", async () => {
    mocks.identity.mockResolvedValue("user:abc");
    mocks.checkRateLimitById.mockImplementation(async (bucket: string) => bucket !== "verifiedIp");
    expect((await proxy(api("/api/mobile/v1/me"))).status).toBe(429);
    mocks.checkRateLimitById.mockImplementation(async (bucket: string) => bucket !== "globalVerified");
    expect((await proxy(action())).status).not.toBe(429);
    expect((await proxy(api("/api/mobile/v1/me"))).status).toBe(429);
  });

  it("leaves sign-up limits to the RSVP routes and never limits liveness", async () => {
    await proxy(api("/api/rsvp", "POST"));
    expect(buckets()).toEqual(["global"]);
    vi.clearAllMocks();
    mocks.checkRateLimit.mockResolvedValue(true);
    await proxy(api("/api/health"));
    expect(buckets()).toEqual([]);
    expect(mocks.identity).not.toHaveBeenCalled();
  });

  it("does not look up an identity for anonymous page loads", async () => {
    await proxy(api("/acme/launch"));
    expect(mocks.identity).not.toHaveBeenCalled();
    expect(buckets()).toEqual(["page"]);
  });

  it("limits /discover as a page and a search, and router prefetches of it only as prefetches", async () => {
    await proxy(api("/discover"));
    expect(buckets()).toEqual(["page", "search"]);
    vi.clearAllMocks();
    mocks.checkRateLimit.mockResolvedValue(true);
    await proxy(new NextRequest("https://events.example.test/discover", { headers: { rsc: "1", "next-router-prefetch": "1" } }));
    expect(buckets()).toEqual(["pagePrefetch"]);
    vi.clearAllMocks();
    mocks.checkRateLimit.mockResolvedValue(true);
    // Any other prefetch-like header is an ordinary render and pays the search limit.
    await proxy(new NextRequest("https://events.example.test/discover", { headers: { purpose: "prefetch" } }));
    expect(buckets()).toEqual(["page", "search"]);
  });

  it("limits mobile API traffic per access token under the per-IP ceiling", async () => {
    mocks.identity.mockResolvedValue("mobile:0123456789abcdef0123456789abcdef");
    await proxy(api("/api/mobile/v1/orgs/acme/events"));
    expect(mocks.checkRateLimitById.mock.calls).toEqual([
      ["globalVerified", "mobile:0123456789abcdef0123456789abcdef"],
      ["verifiedIp", "ip:203.0.113.20"],
    ]);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });
});
