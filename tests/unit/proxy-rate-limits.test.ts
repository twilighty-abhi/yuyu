import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ checkRateLimit: vi.fn(), checkRateLimitById: vi.fn(), identity: vi.fn() }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: mocks.checkRateLimit, checkRateLimitById: mocks.checkRateLimitById, getClientIp: () => "203.0.113.20", notePageLimitRefusal: vi.fn() }));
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
      ["actionVerified", "station:event_1:device_1", {}],
      ["verifiedIp", "ip:203.0.113.20", {}],
      ["globalVerified", "station:event_1:device_1", {}],
      ["verifiedIp", "ip:203.0.113.20", {}],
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
      ["globalVerified", "mobile:0123456789abcdef0123456789abcdef", {}],
      ["verifiedIp", "ip:203.0.113.20", {}],
    ]);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it("answers the global limit in each API's own error shape, JSON-RPC for the MCP endpoint", async () => {
    mocks.checkRateLimit.mockResolvedValue(false);
    const mcp = await proxy(api("/api/mcp", "POST"));
    expect(mcp.status).toBe(429);
    expect(mcp.headers.get("retry-after")).toBe("60");
    await expect(mcp.json()).resolves.toEqual({ jsonrpc: "2.0", id: null, error: { code: -32029, message: "Too many requests. Try again later.", data: { code: "RATE_LIMITED" } } });
    await expect((await proxy(api("/api/v1/events"))).json()).resolves.toEqual({ error: { code: "RATE_LIMITED", message: "Too many requests. Try again later." } });
  });

  it("keeps page limits counting when Redis is down, unlike the other buckets", async () => {
    await proxy(api("/acme/launch"));
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(expect.anything(), "page", { memoryWhenUnavailable: true });
    vi.clearAllMocks();
    mocks.checkRateLimit.mockResolvedValue(true);
    await proxy(api("/api/rsvp", "POST"));
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(expect.anything(), "global", {});
  });

  it("gives a verified session's page reads a wide bucket of its own under the per-IP ceiling, not no limit", async () => {
    vi.stubEnv("AUTH_URL", "http://localhost:3000");
    mocks.identity.mockResolvedValue("user:abc");
    const signedIn = (headers: Record<string, string> = {}) =>
      new NextRequest("https://events.example.test/acme/launch", { headers: { cookie: "yuyu.session-token.v2=jwt", ...headers } });
    await proxy(signedIn());
    expect(mocks.checkRateLimitById.mock.calls).toEqual([
      ["pageVerified", "user:abc", { memoryWhenUnavailable: true }],
      ["verifiedIp", "ip:203.0.113.20", { memoryWhenUnavailable: true }],
    ]);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    vi.clearAllMocks();
    mocks.checkRateLimitById.mockResolvedValue(true);
    await proxy(signedIn({ rsc: "1", "next-router-prefetch": "1" }));
    expect(mocks.checkRateLimitById.mock.calls).toEqual([["pagePrefetch", "user:abc", { memoryWhenUnavailable: true }]]);
    mocks.checkRateLimitById.mockImplementation(async (bucket: string) => bucket !== "pageVerified");
    expect((await proxy(signedIn())).status).toBe(429);
    vi.unstubAllEnvs();
  });
});

describe("percent-encoded paths", () => {
  const post = (path: string) => proxy(new NextRequest(`https://events.example.test${path}`, { method: "POST" }));

  it("classifies a path on its decoded, lower-cased form", async () => {
    for (const path of ["/%61pi/mobile/v1/auth/login", "/%61%70%69/mobile/v1/auth/login", "/API/mobile/v1/auth/login", "/%41pI/Mobile/V1/auth/login", "/api%2Fmobile%2Fv1%2Fauth%2Flogin"]) {
      vi.clearAllMocks();
      mocks.checkRateLimit.mockResolvedValue(true);
      const response = await post(path);
      expect(buckets(), path).toEqual(["global", "auth"]);
      // An API route: no page CSP.
      expect(response.headers.get("content-security-policy"), path).toBeNull();
    }
    for (const path of ["/%61pi/auth/callback/credentials", "/api/%61uth/callback/credentials", "/Api/Auth/callback/credentials"]) {
      vi.clearAllMocks();
      mocks.checkRateLimit.mockResolvedValue(true);
      await post(path);
      expect(buckets(), path).toEqual(["global", "auth"]);
    }
    vi.clearAllMocks();
    mocks.checkRateLimit.mockResolvedValue(true);
    await proxy(api("/%64iscover"));
    expect(buckets()).toEqual(["page", "search"]);
  });

  it("decodes once, as Next does, so a double-encoded path stays a page", async () => {
    const response = await post("/%2561pi/rsvp");
    expect(buckets()).toEqual([]);
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  it("answers 400 to a path that cannot be decoded, before any limiter", async () => {
    for (const path of ["/%E0%A4%A", "/api/%ZZ", "/%"]) {
      const response = await proxy(api(path));
      expect(response.status, path).toBe(400);
    }
    expect(buckets()).toEqual([]);
  });
  it("counts one-click unsubscribes in memory when Redis is down, and no other API route", async () => {
    await proxy(api("/api/email/unsubscribe?token=u1.x", "POST"));
    expect(mocks.checkRateLimit.mock.calls.map((call) => [call[1], call[2]])).toEqual([["global", { memoryWhenUnavailable: true }]]);
    vi.clearAllMocks();
    mocks.checkRateLimit.mockResolvedValue(true);
    await proxy(api("/api/email/unsubscribe-other", "POST"));
    await proxy(api("/api/rsvp", "POST"));
    expect(mocks.checkRateLimit.mock.calls.map((call) => [call[1], call[2]])).toEqual([["global", {}], ["global", {}]]);
  });
});
