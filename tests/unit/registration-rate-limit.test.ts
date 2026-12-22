import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkRegistrationRateLimit } from "@/lib/rateLimit";

// The in-memory store stands in for Redis outside production (lib/rateLimit.ts).
const originalRedis = process.env.REDIS_URL;
beforeAll(() => { delete process.env.REDIS_URL; });
afterAll(() => { if (originalRedis !== undefined) process.env.REDIS_URL = originalRedis; });

let sequence = 0;
const uniqueIp = () => `198.51.100.${++sequence}`;

describe("public sign-up limits (rsvpIp / rsvpEmail)", () => {
  it("lets 50 different people register from one address within a minute", async () => {
    const ip = uniqueIp();
    const results = await Promise.all(Array.from({ length: 50 }, (_, index) => checkRegistrationRateLimit(ip, `person-${index}-${ip}@example.test`)));
    expect(results.every(Boolean)).toBe(true);
  });

  it("still caps one address at 100 sign-ups a minute", async () => {
    const ip = uniqueIp();
    for (let index = 0; index < 100; index += 1) {
      expect(await checkRegistrationRateLimit(ip, `cap-${index}-${ip}@example.test`)).toBe(true);
    }
    expect(await checkRegistrationRateLimit(ip, `cap-extra-${ip}@example.test`)).toBe(false);
    expect(await checkRegistrationRateLimit(ip, null)).toBe(false);
  });

  it("keeps 10 a minute per email, from any address and in any letter case", async () => {
    const email = `repeat-${uniqueIp()}@example.test`;
    for (let index = 0; index < 10; index += 1) {
      expect(await checkRegistrationRateLimit(uniqueIp(), index % 2 ? email.toUpperCase() : ` ${email} `)).toBe(true);
    }
    expect(await checkRegistrationRateLimit(uniqueIp(), email)).toBe(false);
  });

  it("checks only the address when there is no email", async () => {
    expect(await checkRegistrationRateLimit(uniqueIp(), undefined)).toBe(true);
    expect(await checkRegistrationRateLimit(uniqueIp(), "   ")).toBe(true);
  });
});
