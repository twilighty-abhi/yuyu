import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkPassManageLinkRateLimit, checkRateLimitById } from "@/lib/rateLimit";
import { existingBookingMessage } from "@/components/group-passes/existingBookingMessage";

// The in-memory store stands in for Redis outside production (lib/rateLimit.ts).
const originalRedis = process.env.REDIS_URL;
beforeAll(() => { delete process.env.REDIS_URL; });
afterAll(() => { if (originalRedis !== undefined) process.env.REDIS_URL = originalRedis; });

let sequence = 0;
const uniqueIp = () => `203.0.113.${++sequence}`;

describe("event-group manage-link limits (passManageLinkIp / passManageLinkEmail)", () => {
  it("lets many families on one venue network ask for their links", async () => {
    const ip = uniqueIp();
    for (let index = 0; index < 100; index += 1) {
      expect(await checkPassManageLinkRateLimit(ip, `family-${index}-${ip}@example.test`)).toBe(true);
    }
    expect(await checkPassManageLinkRateLimit(ip, `family-extra-${ip}@example.test`)).toBe(false);
  });

  it("keeps 5 an hour per email, from any address and in any letter case", async () => {
    const email = `lost-${uniqueIp()}@example.test`;
    for (let index = 0; index < 5; index += 1) {
      expect(await checkPassManageLinkRateLimit(uniqueIp(), index % 2 ? email.toUpperCase() : ` ${email} `)).toBe(true);
    }
    expect(await checkPassManageLinkRateLimit(uniqueIp(), email)).toBe(false);
  });

  it("is not shared with password resets", async () => {
    const ip = uniqueIp();
    // Six families on one network: more than the password-reset budget of 5 an hour.
    for (let index = 0; index < 6; index += 1) {
      expect(await checkPassManageLinkRateLimit(ip, `shared-${index}-${ip}@example.test`)).toBe(true);
    }
    // ...and the same network can still reset an account password.
    expect(await checkRateLimitById("passwordReset", `ip:${ip}`)).toBe(true);
  });
});

describe("repeat registration reply", () => {
  it("says a link was emailed only when one was", () => {
    expect(existingBookingMessage(true)).toContain("We've emailed a link");
    expect(existingBookingMessage(false)).not.toContain("We've emailed");
    expect(existingBookingMessage(false)).toContain("No new link was sent");
  });
});
