import { afterEach, describe, expect, it, vi } from "vitest";
import { getClientIpFromHeaders, hasRateLimitRoom, rateLimitAddress, recordRateLimitHit, releaseRateLimitHit } from "@/lib/rateLimit";

afterEach(() => { vi.unstubAllEnvs(); });

describe("rate-limit client address", () => {
  it("keeps IPv4 addresses unchanged", () => {
    expect(rateLimitAddress("203.0.113.9")).toBe("203.0.113.9");
    expect(rateLimitAddress("unknown")).toBe("unknown");
  });

  it("groups IPv6 addresses by their /64 so one network cannot rotate past per-IP limits", () => {
    const key = rateLimitAddress("2001:db8:1:2:3:4:5:6");
    expect(key).toBe("2001:db8:1:2::/64");
    expect(rateLimitAddress("2001:db8:1:2::1")).toBe(key);
    expect(rateLimitAddress("2001:DB8:1:2:ffff:ffff:ffff:ffff")).toBe(key);
    expect(rateLimitAddress("[2001:db8:1:2::9]")).toBe(key);
    expect(rateLimitAddress("2001:db8:1:2::9%eth0")).toBe(key);
    expect(rateLimitAddress("2001:db8:1:3::1")).not.toBe(key);
    expect(rateLimitAddress("::1")).toBe("0:0:0:0::/64");
  });

  it("treats IPv4-mapped IPv6 as the IPv4 address", () => {
    expect(rateLimitAddress("::ffff:192.0.2.1")).toBe("192.0.2.1");
    expect(rateLimitAddress("::ffff:c000:201")).toBe("192.0.2.1");
  });

  it("leaves values it cannot parse unchanged", () => {
    expect(rateLimitAddress("1:2:3:4:5:6:7:8:9")).toBe("1:2:3:4:5:6:7:8:9");
    expect(rateLimitAddress("garbage:zz")).toBe("garbage:zz");
    expect(rateLimitAddress("1::2::3")).toBe("1::2::3");
  });

  it("applies the grouping to the trusted proxy header", () => {
    vi.stubEnv("TRUSTED_PROXY_IP_HEADER", "x-forwarded-for");
    expect(getClientIpFromHeaders(new Headers({ "x-forwarded-for": "2001:db8:aa:bb:1:2:3:4, 10.0.0.1" }))).toBe("2001:db8:aa:bb::/64");
    expect(getClientIpFromHeaders(new Headers({ "x-forwarded-for": "198.51.100.7, 10.0.0.1" }))).toBe("198.51.100.7");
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

  it("records weighted hits and gives back a reserved one, never below zero", async () => {
    const id = `ip:${Math.random()}`;
    expect(await recordRateLimitHit("groupBookingPlacesIp", id, 40)).toEqual({ count: 40, max: 600 });
    expect(await recordRateLimitHit("groupBookingPlacesIp", id, 2.7)).toEqual({ count: 42, max: 600 });
    const pin = `event:${Math.random()}`;
    expect(await recordRateLimitHit("checkinStationPinFailures", pin)).toEqual({ count: 1, max: 50 });
    await releaseRateLimitHit("checkinStationPinFailures", pin);
    await releaseRateLimitHit("checkinStationPinFailures", pin);
    expect(await recordRateLimitHit("checkinStationPinFailures", pin)).toEqual({ count: 1, max: 50 });
  });
});
