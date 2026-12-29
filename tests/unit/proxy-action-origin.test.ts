import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ checkRateLimit: vi.fn(), checkRateLimitById: vi.fn() }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: mocks.checkRateLimit, checkRateLimitById: mocks.checkRateLimitById, getClientIp: () => "203.0.113.1" }));
vi.mock("@/lib/rateLimitIdentity", () => ({ verifiedRateLimitIdentity: vi.fn().mockResolvedValue(null) }));

import { proxy } from "@/proxy";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.checkRateLimit.mockResolvedValue(true);
  mocks.checkRateLimitById.mockResolvedValue(true);
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_PUBLIC_BASE_URL", "https://events.example.test");
  vi.stubEnv("ALLOWED_ACTION_ORIGINS", "");
  vi.stubEnv("CI", "");
  vi.stubEnv("ALLOW_INSECURE_PRODUCTION_TESTS", "");
  vi.stubEnv("GITHUB_ACTIONS", "");
  vi.stubEnv("ALLOW_INSECURE_PRODUCTION_TESTS_LOCALLY", "");
});

afterEach(() => vi.unstubAllEnvs());

function action(headers: Record<string, string>, path = "/acme/launch") {
  return proxy(new NextRequest(`https://events.example.test${path}`, { method: "POST", headers: { "next-action": "0123456789abcdef", ...headers } }));
}

describe("Server Action origin", () => {
  it("runs actions from the canonical origin and from requests without an Origin header", async () => {
    const cases: Array<Record<string, string>> = [{ origin: "https://events.example.test" }, {}];
    for (const headers of cases) {
      const response = await action(headers);
      expect(response.status, JSON.stringify(headers)).toBe(200);
      expect(response.headers.get("x-middleware-next")).toBe("1");
    }
  });

  it("refuses another origin even when X-Forwarded-Host claims it, before any limiter runs", async () => {
    const cases: Array<Record<string, string>> = [
      { origin: "https://evil.example" },
      { origin: "https://evil.example", "x-forwarded-host": "evil.example" },
      { origin: "https://evil.example", host: "evil.example" },
      { origin: "null" },
      { origin: "https://events.example.test.evil.example" },
      { origin: "https://events.example.test:8443" },
    ];
    for (const headers of cases) {
      const response = await action(headers);
      expect(response.status, JSON.stringify(headers)).toBe(403);
      expect(response.headers.get("x-middleware-next")).toBeNull();
    }
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it("refuses the canonical host on another scheme", async () => {
    expect((await action({ origin: "http://events.example.test" })).status).toBe(403);
  });

  it("checks page posts without the action header too (JavaScript-free form submissions)", async () => {
    const response = await proxy(new NextRequest("https://events.example.test/acme/launch", { method: "POST", headers: { origin: "https://evil.example" } }));
    expect(response.status).toBe(403);
  });

  it("leaves API routes to their own checks", async () => {
    const response = await proxy(new NextRequest("https://events.example.test/api/rsvp", { method: "POST", headers: { origin: "https://evil.example" } }));
    expect(response.status).toBe(200);
  });

  it("accepts hosts listed in ALLOWED_ACTION_ORIGINS on the canonical scheme", async () => {
    vi.stubEnv("ALLOWED_ACTION_ORIGINS", "cdn.example.test, *.edge.example.test");
    expect((await action({ origin: "https://cdn.example.test" })).status).toBe(200);
    expect((await action({ origin: "https://a.edge.example.test" })).status).toBe(200);
    expect((await action({ origin: "http://cdn.example.test" })).status).toBe(403);
    expect((await action({ origin: "https://edge.example.test" })).status).toBe(403);
    expect((await action({ origin: "https://xcdn.example.test" })).status).toBe(403);
  });

  it("accepts the request's own host only in the CI production-build test mode", async () => {
    const loopback = { origin: "http://127.0.0.1:3000", host: "127.0.0.1:3000" };
    expect((await action(loopback)).status).toBe(403);
    vi.stubEnv("CI", "true");
    vi.stubEnv("ALLOW_INSECURE_PRODUCTION_TESTS", "1");
    // The pair alone, off a CI runner, is not the test mode.
    expect((await action(loopback)).status).toBe(403);
    vi.stubEnv("GITHUB_ACTIONS", "true");
    expect((await action(loopback)).status).toBe(200);
    expect((await action({ origin: "https://evil.example", host: "127.0.0.1:3000" })).status).toBe(403);
  });

  it("is left to Next's own check in development", async () => {
    vi.stubEnv("NODE_ENV", "development");
    expect((await action({ origin: "http://192.168.1.20:3000" })).status).toBe(200);
  });
});
