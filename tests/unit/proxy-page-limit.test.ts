import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// The real limiter on its in-process store (REDIS_URL is cleared below); only
// the verified-identity check is replaced. Not Redis: these tests make about
// 2,000 limiter calls, which on a busy machine took over 5 s as Redis round
// trips, and Redis keys outlive the run, so a later run could meet them.
const mocks = vi.hoisted(() => ({ identity: vi.fn() }));
vi.mock("@/lib/rateLimitIdentity", () => ({ verifiedRateLimitIdentity: mocks.identity }));

import { proxy } from "@/proxy";

const ORIGIN = "https://events.example.test";
let address = "";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.identity.mockResolvedValue(null);
  vi.stubEnv("TRUSTED_PROXY_IP_HEADER", "x-real-ip");
  vi.stubEnv("REDIS_URL", "");
  // A plain-HTTP deployment, where the session cookie has no prefix (lib/sessionCookieName.ts).
  vi.stubEnv("AUTH_URL", "http://localhost:3000");
  // A fresh documentation-range address per test, so buckets never carry over.
  address = `198.18.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250) + 1}`;
});

afterEach(() => vi.unstubAllEnvs());

const get = (path: string, headers: Record<string, string> = {}) =>
  proxy(new NextRequest(`${ORIGIN}${path}`, { headers: { "x-real-ip": address, ...headers } }));

describe("anonymous page renders per client address", () => {
  it("allows 240 page and share-image renders a minute and answers the 241st with 429", async () => {
    for (let i = 0; i < 240; i += 1) {
      const response = await get(i % 2 ? "/acme/launch" : "/acme/launch/opengraph-image");
      expect(response.status, String(i)).toBe(200);
    }
    const refused = await get("/acme/launch");
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
    // Another network is not affected.
    address = "198.19.0.1";
    expect((await get("/acme/launch")).status).toBe(200);
  });

  it("does not count public files, which one landing page loads by the dozen", async () => {
    for (let i = 0; i < 300; i += 1) {
      expect((await get(i % 2 ? "/landing/hero-cover-dots.svg" : "/brand/email-lockup.png")).status).toBe(200);
    }
    expect((await get("/sw.js")).status).toBe(200);
    expect((await get("/robots.txt")).status).toBe(200);
    expect((await get("/acme/launch")).status).toBe(200);
  });

  it("counts a dotted path that is not a public file like any page", async () => {
    for (let i = 0; i < 240; i += 1) await get(`/acme/launch.${i}`);
    expect((await get("/acme/launch")).status).toBe(429);
  });

  it("gives router prefetches their own wider allowance", async () => {
    for (let i = 0; i < 240; i += 1) await get("/acme/launch");
    expect((await get("/acme/launch")).status).toBe(429);
    expect((await get("/acme/other", { rsc: "1", "next-router-prefetch": "1" })).status).toBe(200);
    // A client-set prefetch header without the RSC header is an ordinary render.
    expect((await get("/acme/other", { "next-router-prefetch": "1" })).status).toBe(429);
    expect((await get("/acme/other", { purpose: "prefetch" })).status).toBe(429);
  });

  it("gives a verified session or station its own wider bucket and looks it up only when such a cookie is sent", async () => {
    for (let i = 0; i < 240; i += 1) await get("/acme/launch");
    expect(mocks.identity).not.toHaveBeenCalled();
    expect((await get("/acme/launch")).status).toBe(429);

    const user = `user:${address}`;
    mocks.identity.mockResolvedValue(user);
    expect((await get("/acme/launch", { cookie: "yuyu.session-token.v2=jwt" })).status).toBe(200);
    mocks.identity.mockResolvedValue(`station:${address}`);
    expect((await get("/acme/launch", { cookie: "yuyu.check-in-station.v2=proof" })).status).toBe(200);
    expect(mocks.identity).toHaveBeenCalledTimes(2);

    // Not unlimited: 1,200 renders a minute per verified identity.
    mocks.identity.mockResolvedValue(user);
    for (let i = 1; i < 1_200; i += 1) await get("/acme/launch", { cookie: "yuyu.session-token.v2=jwt" });
    expect((await get("/acme/launch", { cookie: "yuyu.session-token.v2=jwt" })).status).toBe(429);

    // A cookie that does not verify stays on the per-address bucket.
    mocks.identity.mockResolvedValue(null);
    expect((await get("/acme/launch", { cookie: "yuyu.session-token.v2=forged" })).status).toBe(429);
  });
});
