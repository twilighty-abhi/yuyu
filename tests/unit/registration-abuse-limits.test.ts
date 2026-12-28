import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mailboxKey } from "@/lib/mailboxKey";
import {
  DOOR_REGISTRATION_LIMIT_MESSAGE,
  REGISTRATION_DAILY_LIMIT_MESSAGE,
  REGISTRATION_MINUTE_LIMIT_MESSAGE,
  checkPassManageLinkRateLimit,
  rateLimitSubject,
  recordRateLimitHit,
  registrationRateLimit,
  type Bucket,
} from "@/lib/rateLimit";

// The limiter's in-process store, not Redis (as tests/unit/mailbox-key.test.ts).
beforeAll(() => { vi.stubEnv("REDIS_URL", ""); });
afterAll(() => { vi.unstubAllEnvs(); });

const run = () => randomUUID().replaceAll("-", "").slice(0, 12);
const freshIp = () => `203.0.113.${Math.floor(Math.random() * 200) + 1}-${run()}`;
const freshDoorKey = () => `${run()}${run()}${run()}${run()}`.slice(0, 43);
const mailbox = (address: string) => rateLimitSubject(mailboxKey(address));
const doorSubject = (key: string) => `door:${createHash("sha256").update(key, "utf8").digest("hex").slice(0, 32)}`;
/** Use up all but `left` of a bucket in one step. */
async function fill(bucket: Bucket, id: string, max: number, left = 0) {
  const hit = await recordRateLimitHit(bucket, id, max - left);
  expect(hit).toEqual({ count: max - left, max });
}
const minuteRefusal = { ok: false, window: "minute", message: REGISTRATION_MINUTE_LIMIT_MESSAGE, retryAfterSeconds: 60 };

describe("guest sign-ups per mailbox per hour and per day", () => {
  it("allows 30 an hour to one inbox, however the address is tagged, and answers the 31st like the per-minute limit", async () => {
    const id = run();
    await fill("rsvpEmailHourly", mailbox(`family-${id}@example.org`), 30, 2);
    await expect(registrationRateLimit(freshIp(), `family-${id}+kid1@example.org`)).resolves.toEqual({ ok: true });
    await expect(registrationRateLimit(freshIp(), `Family-${id}+kid2@Example.org`)).resolves.toEqual({ ok: true });
    await expect(registrationRateLimit(freshIp(), `family-${id}+kid3@example.org`)).resolves.toEqual(minuteRefusal);
    await expect(registrationRateLimit(freshIp(), `family-${id}@example.org`)).resolves.toEqual(minuteRefusal);
    // Another inbox is not affected.
    await expect(registrationRateLimit(freshIp(), `other-${id}@example.org`)).resolves.toEqual({ ok: true });
  });

  it("allows 60 a day to one inbox and answers the 61st the same way", async () => {
    const id = run();
    await fill("rsvpEmailDaily", mailbox(`teacher-${id}@example.org`), 60, 1);
    await expect(registrationRateLimit(freshIp(), `teacher-${id}+a@example.org`)).resolves.toEqual({ ok: true });
    await expect(registrationRateLimit(freshIp(), `teacher-${id}+b@example.org`)).resolves.toEqual(minuteRefusal);
  });

  it("a request the hourly cap refused is not counted against the day", async () => {
    const id = run();
    const subject = mailbox(`hour-${id}@example.org`);
    await fill("rsvpEmailHourly", subject, 30);
    await expect(registrationRateLimit(freshIp(), `hour-${id}@example.org`)).resolves.toEqual(minuteRefusal);
    expect(await recordRateLimitHit("rsvpEmailDaily", subject)).toEqual({ count: 1, max: 60 });
  });

  it("leaves subjects that are not an email (a manage token, a signed-in sign-up) on the per-minute limit only", async () => {
    const token = `Token_${run()}`;
    await fill("rsvpEmailHourly", rateLimitSubject(mailboxKey(token)), 30);
    await fill("rsvpEmailDaily", rateLimitSubject(mailboxKey(token)), 60);
    await expect(registrationRateLimit(freshIp(), token)).resolves.toEqual({ ok: true });
    await expect(registrationRateLimit(freshIp(), null)).resolves.toEqual({ ok: true });
  });
});

describe("door registration limits", () => {
  it("caps one door link at 600 an hour from every address together, with or without an email", async () => {
    const key = freshDoorKey();
    await fill("doorRegistrationKeyHourly", doorSubject(key), 600, 2);
    await expect(registrationRateLimit(freshIp(), null, 1, { doorKey: key })).resolves.toEqual({ ok: true });
    await expect(registrationRateLimit(freshIp(), `guest-${run()}@example.org`, 1, { doorKey: key })).resolves.toEqual({ ok: true });
    const refused = await registrationRateLimit(freshIp(), null, 1, { doorKey: key });
    expect(refused).toMatchObject({ ok: false, window: "hour", message: DOOR_REGISTRATION_LIMIT_MESSAGE });
    if (!refused.ok) {
      expect(refused.retryAfterSeconds).toBeGreaterThan(0);
      expect(refused.retryAfterSeconds).toBeLessThanOrEqual(60 * 60);
    }
    expect(await registrationRateLimit(freshIp(), `guest-${run()}@example.org`, 1, { doorKey: key })).toMatchObject({ ok: false, window: "hour" });
    // Another link (a replaced one, another event) has its own count, and the public form is untouched.
    await expect(registrationRateLimit(freshIp(), null, 1, { doorKey: freshDoorKey() })).resolves.toEqual({ ok: true });
    await expect(registrationRateLimit(freshIp(), null)).resolves.toEqual({ ok: true });
  });

  it("caps one door link at 3,000 a day", async () => {
    const key = freshDoorKey();
    await fill("doorRegistrationKeyDaily", doorSubject(key), 3000, 1);
    await expect(registrationRateLimit(freshIp(), null, 1, { doorKey: key })).resolves.toEqual({ ok: true });
    const refused = await registrationRateLimit(freshIp(), null, 1, { doorKey: key });
    expect(refused).toMatchObject({ ok: false, window: "day", message: DOOR_REGISTRATION_LIMIT_MESSAGE });
    if (!refused.ok) expect(refused.retryAfterSeconds).toBeGreaterThan(60 * 60);
  });

  it("counts door registrations without an email against the address's daily cap, above one link's cap", async () => {
    const ip = freshIp();
    await fill("doorRegistrationIpDaily", `ip:${ip}`, 4000, 1);
    await expect(registrationRateLimit(ip, null, 1, { doorKey: freshDoorKey() })).resolves.toEqual({ ok: true });
    expect(await registrationRateLimit(ip, null, 1, { doorKey: freshDoorKey() })).toMatchObject({ ok: false, window: "day", message: DOOR_REGISTRATION_LIMIT_MESSAGE });
    // A key that is not key-shaped (null here) still counts against the address.
    expect(await registrationRateLimit(ip, null, 1, { doorKey: null })).toMatchObject({ ok: false, window: "day" });
    // Sign-ups on the public form from the same network keep their own limits.
    await expect(registrationRateLimit(ip, `guest-${run()}@example.org`)).resolves.toEqual({ ok: true });
  });

  it("keeps the daily guest sign-up cap per address for door registrations with an email", async () => {
    const ip = freshIp();
    await fill("rsvpIpDaily", `ip:${ip}`, 1000);
    expect(await registrationRateLimit(ip, `guest-${run()}@example.org`, 1, { doorKey: freshDoorKey() })).toMatchObject({ ok: false, window: "day", message: REGISTRATION_DAILY_LIMIT_MESSAGE });
    await expect(registrationRateLimit(ip, null, 1, { doorKey: freshDoorKey() })).resolves.toEqual({ ok: true });
  });

  it("a busy door stays open: 300 guests in an hour through one link on one venue address", async () => {
    const ip = freshIp();
    const key = freshDoorKey();
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    try {
      for (let minute = 0; minute < 6; minute += 1) {
        for (let guest = 0; guest < 50; guest += 1) {
          expect((await registrationRateLimit(ip, guest % 2 ? `g-${run()}@example.org` : null, 1, { doorKey: key })).ok).toBe(true);
        }
        vi.advanceTimersByTime(10 * 60_000);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("manage-link emails per mailbox", () => {
  it("shares the five an hour between tagged spellings of one inbox", async () => {
    const id = run();
    for (let index = 0; index < 5; index += 1) expect(await checkPassManageLinkRateLimit(freshIp(), `pass-${id}+${index}@example.org`)).toBe(true);
    expect(await checkPassManageLinkRateLimit(freshIp(), `pass-${id}@example.org`)).toBe(false);
    expect(await checkPassManageLinkRateLimit(freshIp(), `other-${id}@example.org`)).toBe(true);
  });
});
