import { afterEach, describe, expect, it, vi } from "vitest";
import { getClientIpFromHeaders, hasRateLimitRoom, notePageLimitRefusal, rateLimitAddress, recordRateLimitHit, releaseRateLimitHit } from "@/lib/rateLimit";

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

describe("page limit refusal notice", () => {
  it("warns at most once per five minutes per process, summing refusals, without any address", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const start = 1_000_000_000_000;
      expect(notePageLimitRefusal("invalid", start)).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toMatch(/refused 1 request\(s\).*shared "unknown"\/"invalid".*TRUSTED_PROXY_HOPS/);

      for (let i = 0; i < 500; i += 1) expect(notePageLimitRefusal(i % 2 ? "unknown" : "203.0.113.9", start + 1_000 + i)).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);

      expect(notePageLimitRefusal("198.51.100.7", start + 5 * 60_000)).toBe(true);
      expect(warn).toHaveBeenCalledTimes(2);
      const line = String(warn.mock.calls[1]![0]);
      expect(line).toMatch(/refused 501 request\(s\).*250 came from the shared/);
      expect(line).not.toMatch(/203\.0\.113\.9|198\.51\.100\.7/);

      expect(notePageLimitRefusal("198.51.100.7", start + 10 * 60_000)).toBe(true);
      expect(String(warn.mock.calls[2]![0])).toMatch(/refused 1 request\(s\).*large NAT/);
    } finally {
      warn.mockRestore();
    }
  });
});
