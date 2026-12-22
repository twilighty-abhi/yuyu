import { afterEach, describe, expect, it, vi } from "vitest";
import { getClientIpFromHeaders, hasRateLimitRoom, rateLimitAddress, recordRateLimitHit } from "@/lib/rateLimit";

afterEach(() => { vi.unstubAllEnvs(); });

describe("rate-limit client address", () => {
  it("does not use a client-supplied left-most X-Forwarded-For entry as the identity", () => {
    vi.stubEnv("TRUSTED_PROXY_IP_HEADER", "x-forwarded-for");
    // An appending proxy (nginx $proxy_add_x_forwarded_for, HAProxy, Traefik) adds the real peer last.
    expect(getClientIpFromHeaders(new Headers({ "x-forwarded-for": "6.6.6.6, 203.0.113.9" }))).toBe("203.0.113.9");
    expect(getClientIpFromHeaders(new Headers({ "x-forwarded-for": "198.51.100.7, 203.0.113.9" }))).not.toBe("198.51.100.7");
  });

  it("gives one client the same identity however it rotates the value it sends", () => {
    vi.stubEnv("TRUSTED_PROXY_IP_HEADER", "x-forwarded-for");
    const identities = new Set(
      ["10.8.2.1", "10.8.2.2", "192.0.2.77", "2001:db8:ffff:1::1", "not-an-ip"].map((spoof) => getClientIpFromHeaders(new Headers({ "x-forwarded-for": `${spoof}, 203.0.113.9` }))),
    );
    expect([...identities]).toEqual(["203.0.113.9"]);
  });

  it("keeps a single value written by an overwriting edge, grouping IPv6 by /64", () => {
    vi.stubEnv("TRUSTED_PROXY_IP_HEADER", "x-forwarded-for");
    expect(getClientIpFromHeaders(new Headers({ "x-forwarded-for": "203.0.113.9" }))).toBe("203.0.113.9");
    expect(getClientIpFromHeaders(new Headers({ "x-forwarded-for": "10.0.0.1, 2001:db8:aa:bb:1:2:3:4" }))).toBe("2001:db8:aa:bb::/64");
  });

  it("is still exported for the IPv6 grouping", () => {
    expect(rateLimitAddress("2001:db8:1:2::1")).toBe("2001:db8:1:2::/64");
  });
});

describe("failure-only rate limits", () => {
  it("peeks without spending and refuses once the recorded failures reach the limit", async () => {
    const id = `event:${Math.random()}`;
    for (let i = 0; i < 10; i += 1) expect(await hasRateLimitRoom("checkinStationPinFailures", id)).toBe(true);
    for (let i = 1; i <= 49; i += 1) expect(await recordRateLimitHit("checkinStationPinFailures", id)).toEqual({ count: i, max: 50 });
    expect(await hasRateLimitRoom("checkinStationPinFailures", id)).toBe(true);
    expect(await recordRateLimitHit("checkinStationPinFailures", id)).toEqual({ count: 50, max: 50 });
    expect(await hasRateLimitRoom("checkinStationPinFailures", id)).toBe(false);
    expect(await hasRateLimitRoom("checkinStationPinFailures", `${id}:other`)).toBe(true);
  });
});
