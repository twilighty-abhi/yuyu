import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ checkRateLimit: vi.fn() }));

vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: mocks.checkRateLimit, checkRateLimitById: vi.fn().mockResolvedValue(true), getClientIp: () => "203.0.113.1" }));
vi.mock("@/lib/rateLimitIdentity", () => ({ verifiedRateLimitIdentity: vi.fn().mockResolvedValue(null) }));

import { proxy } from "@/proxy";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.checkRateLimit.mockResolvedValue(true);
});

const ORIGIN = "https://events.example.test";

describe("control characters in the request target", () => {
  it("answers 400 for a NUL or other control character in the path, before any limiter or render", async () => {
    for (const path of ["/a%00b", "/a%00b/launch", "/api/mobile/v1/public/events/a%00b/c", "/api/search/%00", "/acme/%0d%0aSet-Cookie", "/acme/%1f", "/acme/%7f"]) {
      mocks.checkRateLimit.mockClear();
      const response = await proxy(new NextRequest(`${ORIGIN}${path}`));
      expect(response.status, path).toBe(400);
      expect(response.headers.get("cache-control"), path).toBe("no-store");
      expect(mocks.checkRateLimit, path).not.toHaveBeenCalled();
    }
  });

  it("answers 400 for a NUL byte in a query parameter name or value", async () => {
    for (const target of ["/api/search?q=a%00b", "/discover?q=%00", "/api/mobile/v1/public/search?q=a%00", "/search?a%00=1"]) {
      const response = await proxy(new NextRequest(`${ORIGIN}${target}`));
      expect(response.status, target).toBe(400);
    }
  });

  it("leaves ordinary paths and queries alone, including encoded spaces and non-Latin text", async () => {
    for (const target of ["/discover?q=tech%20meetup", "/search?q=%E0%B4%95%E0%B5%8A%E0%B4%9A%E0%B5%8D%E0%B4%9A%E0%B4%BF", "/acme/launch", "/api/search?q=a%0Ab"]) {
      const response = await proxy(new NextRequest(`${ORIGIN}${target}`));
      expect(response.status, target).not.toBe(400);
    }
  });
});
