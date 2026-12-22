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
const pages = ["/", "/login", "/acme/launch", "/ticket/abc12345", "/discover", "/dashboard/acme", "/.well-known/assetlinks.json", "/no-such-page"];

describe("request methods on pages", () => {
  it("answers 405 with an Allow header for methods a page never serves", async () => {
    for (const method of ["PUT", "DELETE", "PATCH", "PROPFIND", "MKCOL", "LOCK", "REPORT", "propfind"]) {
      for (const path of pages) {
        mocks.checkRateLimit.mockClear();
        const response = await proxy(new NextRequest(`${ORIGIN}${path}`, { method }));
        expect(response.status, `${method} ${path}`).toBe(405);
        expect(response.headers.get("allow"), `${method} ${path}`).toBe("GET, HEAD, POST, OPTIONS");
        expect(response.headers.get("cache-control"), `${method} ${path}`).toBe("no-store");
        expect(await response.text(), `${method} ${path}`).toBe("Method not allowed.");
        // Refused before any limiter is counted and without handing the request on to a render.
        expect(mocks.checkRateLimit, `${method} ${path}`).not.toHaveBeenCalled();
        expect(response.headers.get("x-middleware-next"), `${method} ${path}`).toBeNull();
      }
    }
  });

  it("refuses a Server Action header on a method that is not POST", async () => {
    const response = await proxy(new NextRequest(`${ORIGIN}/acme/launch`, { method: "PUT", headers: { "next-action": "0123456789abcdef" } }));
    expect(response.status).toBe(405);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it("lets reads, posts and OPTIONS through to Next", async () => {
    for (const method of ["GET", "HEAD", "POST", "OPTIONS"]) {
      for (const path of pages) {
        const response = await proxy(new NextRequest(`${ORIGIN}${path}`, { method }));
        expect(response.status, `${method} ${path}`).toBe(200);
        expect(response.headers.get("x-middleware-next"), `${method} ${path}`).toBe("1");
        expect(response.headers.get("content-security-policy"), `${method} ${path}`).toContain("script-src");
      }
    }
    mocks.checkRateLimit.mockClear();
    const action = await proxy(new NextRequest(`${ORIGIN}/acme/launch`, { method: "POST", headers: { "next-action": "0123456789abcdef" } }));
    expect(action.headers.get("x-middleware-next")).toBe("1");
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(expect.anything(), "action", {});
  });
});

describe("request methods on /api", () => {
  it("are left to the route handlers, which answer 405 for what they do not export", async () => {
    // The mobile API serves PATCH and DELETE.
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "PROPFIND"]) {
      for (const path of ["/api", "/api/rsvp", "/api/mobile/v1/me", "/api/health"]) {
        const response = await proxy(new NextRequest(`${ORIGIN}${path}`, { method }));
        expect(response.status, `${method} ${path}`).toBe(200);
        expect(response.headers.get("x-middleware-next"), `${method} ${path}`).toBe("1");
      }
    }
  });
});

describe("TRACE", () => {
  // Recorded here because it explains a gap: Next answers TRACE with a bare
  // 500 before any application code runs, since a request with that method
  // cannot be constructed. Only the reverse proxy can answer it differently.
  it("never reaches the proxy: the runtime refuses to build such a request", () => {
    expect(() => new NextRequest(`${ORIGIN}/`, { method: "TRACE" })).toThrow();
    expect(() => new Request(`${ORIGIN}/`, { method: "TRACK" })).toThrow();
    expect(() => new Request(`${ORIGIN}/`, { method: "CONNECT" })).toThrow();
  });
});
