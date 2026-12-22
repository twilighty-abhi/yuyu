import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The real limiter with its in-process store; only the request headers are faked.
const edge = vi.hoisted(() => ({ ip: "198.51.100.1" }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-real-ip": edge.ip }) }));

type SignInLimit = typeof import("@/lib/actionRateLimit").checkSignInRateLimit;
let checkSignInRateLimit: SignInLimit;

const MINUTE = 60_000;
const owner = "owner@example.test";
const allowed = { limited: false, accountLimitTripped: false };
const refused = { limited: true, accountLimitTripped: false };

async function attempts(count: number, email: string, ip: string) {
  edge.ip = ip;
  const results = [];
  for (let i = 0; i < count; i += 1) results.push(await checkSignInRateLimit(email));
  return results;
}

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-09T10:00:00Z"));
  vi.stubEnv("REDIS_URL", "");
  vi.stubEnv("TRUSTED_PROXY_IP_HEADER", "x-real-ip");
  ({ checkSignInRateLimit } = await import("@/lib/actionRateLimit"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("password sign-in limit", () => {
  it("does not let one client address close an account to its owner", async () => {
    // Somebody else keeps guessing at the owner's account from one address for 25 minutes.
    for (let minute = 0; minute < 25; minute += 1) {
      await attempts(12, owner, "203.0.113.66");
      vi.advanceTimersByTime(MINUTE);
    }
    expect(await attempts(1, owner, "203.0.113.66")).toEqual([refused]);
    // The owner, at their own address, is not affected.
    expect(await attempts(1, " Owner@Example.test ", "198.51.100.7")).toEqual([allowed]);
  });

  it("allows one client address ten attempts at one account per ten minutes", async () => {
    expect(await attempts(10, owner, "203.0.113.5")).toEqual(Array(10).fill(allowed));
    // The per-minute address limit has reset here; the (account, address) limit has not.
    vi.advanceTimersByTime(MINUTE + 1);
    expect(await attempts(2, owner, "203.0.113.5")).toEqual([refused, refused]);
    // Other accounts from the same address are unaffected.
    expect(await attempts(1, "someone-else@example.test", "203.0.113.5")).toEqual([allowed]);
    vi.advanceTimersByTime(9 * MINUTE);
    expect(await attempts(1, owner, "203.0.113.5")).toEqual([allowed]);
  });

  it("keeps the unchanged ten a minute per client address across accounts", async () => {
    edge.ip = "203.0.113.9";
    const results = [];
    for (let i = 0; i < 11; i += 1) results.push(await checkSignInRateLimit(`person-${i}@example.test`));
    expect(results).toEqual([...Array(10).fill(allowed), refused]);
  });

  it("bounds guesses at one account across addresses and reports the trip once", async () => {
    // One noisy address: 10 attempts count, the 40 refused ones must not.
    const noisy = await attempts(50, owner, "203.0.113.1");
    expect(noisy.filter((result) => !result.limited)).toHaveLength(10);
    // 59 more addresses with 10 attempts each bring the account to exactly 600.
    for (let address = 2; address <= 60; address += 1) {
      expect(await attempts(10, owner, `203.0.113.${address}`)).toEqual(Array(10).fill(allowed));
    }
    // The next request from a fresh address is the one that trips the account limit.
    expect(await attempts(3, owner, "198.51.100.200")).toEqual([
      { limited: true, accountLimitTripped: true },
      refused,
      refused,
    ]);
    // Until the hour ends nobody gets in, the owner's own address included...
    vi.advanceTimersByTime(30 * MINUTE);
    expect(await attempts(1, owner, "198.51.100.7")).toEqual([refused]);
    // ...and other accounts are untouched.
    expect(await attempts(1, "someone-else@example.test", "198.51.100.7")).toEqual([allowed]);
    vi.advanceTimersByTime(30 * MINUTE + 1);
    expect(await attempts(1, owner, "198.51.100.7")).toEqual([allowed]);
  });

  it("lets a known browser past the account-wide limit, but not past its own limits", async () => {
    for (let address = 1; address <= 60; address += 1) await attempts(10, owner, `203.0.113.${address}`);
    expect(await attempts(1, owner, "198.51.100.7")).toEqual([{ limited: true, accountLimitTripped: true }]);
    edge.ip = "198.51.100.8";
    const known = [];
    for (let i = 0; i < 11; i += 1) known.push(await checkSignInRateLimit(owner, { knownDevice: true }));
    expect(known).toEqual([...Array(10).fill(allowed), refused]);
  });

  it("counts an IPv6 client per /48 against one account", async () => {
    const results = [];
    for (let subnet = 0; subnet < 11; subnet += 1) results.push(...(await attempts(1, owner, `2001:db8:1:${subnet.toString(16)}::1`)));
    expect(results).toEqual([...Array(10).fill(allowed), refused]);
    // Another /48 is a different client.
    expect(await attempts(1, owner, "2001:db8:2::1")).toEqual([allowed]);
  });
});
