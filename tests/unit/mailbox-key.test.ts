import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { looksLikeEmailAddress, mailboxKey } from "@/lib/mailboxKey";
import { REGISTRATION_DAILY_LIMIT_MESSAGE, checkRateLimitById, checkRegistrationRateLimit, rateLimitSubject, registrationRateLimit } from "@/lib/rateLimit";

// The limiter's in-process store, not Redis: the daily cap below takes 1,000
// limiter calls, which on a busy machine took over 5 s as Redis round trips.
beforeAll(() => { vi.stubEnv("REDIS_URL", ""); });
afterAll(() => { vi.unstubAllEnvs(); });

describe("mailbox key for sign-up rate limits", () => {
  it("treats +tags and Gmail dots as the same mailbox", () => {
    expect(mailboxKey("a+1@x.example")).toBe(mailboxKey("a@x.example"));
    expect(rateLimitSubject(mailboxKey("A+news@X.example "))).toBe(rateLimitSubject(mailboxKey("a@x.example")));
    expect(mailboxKey("First.Last+promo@GoogleMail.com")).toBe("firstlast@gmail.com");
    expect(mailboxKey("first.last@gmail.com")).toBe(mailboxKey("firstlast@gmail.com"));
  });

  it("keeps dots elsewhere and leaves values that are not one address alone", () => {
    expect(mailboxKey("first.last@example.org")).toBe("first.last@example.org");
    expect(mailboxKey("+tag@example.org")).toBe("+tag@example.org");
    expect(mailboxKey("Token_ABC")).toBe("token_abc");
    expect(mailboxKey("a@b@c")).toBe("a@b@c");
    expect(looksLikeEmailAddress("person@example.org")).toBe(true);
    expect(looksLikeEmailAddress("cm1abcdefghijklmnop")).toBe(false);
  });

  it("limits sign-ups to one inbox however the address is tagged", async () => {
    const run = randomUUID().replaceAll("-", "").slice(0, 12);
    const ip = `198.51.100.${Math.floor(Math.random() * 200) + 1}-${run}`;
    const results: boolean[] = [];
    for (let i = 0; i < 11; i += 1) results.push(await checkRegistrationRateLimit(ip, `victim-${run}+${i}@example.org`));
    expect(results.slice(0, 10).every(Boolean)).toBe(true);
    expect(results[10]).toBe(false);
  });
});

describe("daily guest sign-up cap per address", () => {
  it("says the limit lasts the day and when to retry", async () => {
    const ip = `203.0.113.${Math.floor(Math.random() * 200) + 1}-${randomUUID().slice(0, 8)}`;
    for (let i = 0; i < 1000; i += 1) await checkRateLimitById("rsvpIpDaily", `ip:${ip}`);
    const limit = await registrationRateLimit(ip, `walk-in-${randomUUID().slice(0, 8)}@example.org`);
    expect(limit).toMatchObject({ ok: false, window: "day", message: REGISTRATION_DAILY_LIMIT_MESSAGE });
    if (!limit.ok) {
      expect(limit.retryAfterSeconds).toBeGreaterThan(60);
      expect(limit.retryAfterSeconds).toBeLessThanOrEqual(24 * 60 * 60);
    }
    // A signed-in registration (no email typed) is not a guest sign-up.
    await expect(registrationRateLimit(ip, null)).resolves.toEqual({ ok: true });
  });
});
