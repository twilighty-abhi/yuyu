import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mailboxKey } from "@/lib/mailboxKey";
import {
  DOOR_REGISTRATION_LIMIT_MESSAGE,
  REGISTRATION_DAILY_LIMIT_MESSAGE,
  REGISTRATION_MAILBOX_LIMIT_MESSAGE,
  REGISTRATION_MAILBOX_RETRY_SECONDS,
  REGISTRATION_MINUTE_LIMIT_MESSAGE,
  checkPassManageLinkRateLimit,
  rateLimitSubject,
  recordDoorRegistration,
  recordGuestConfirmation,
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
  expect(await recordRateLimitHit(bucket, id, max - left)).toEqual({ count: max - left, max });
}
/** The bucket's count so far (reads it by adding one). */
async function countOf(bucket: Bucket, id: string) {
  return (await recordRateLimitHit(bucket, id))!.count - 1;
}
const mailboxRefusal = { ok: false, window: "mailbox", message: REGISTRATION_MAILBOX_LIMIT_MESSAGE, retryAfterSeconds: REGISTRATION_MAILBOX_RETRY_SECONDS };

describe("confirmations per mailbox per hour and per day", () => {
  it("counts only confirmations that were queued: 60 an hour, however the address is tagged", async () => {
    const id = run();
    const subject = mailbox(`family-${id}@example.org`);
    // Requests alone (a form that then fails validation, an unpublished event) cost the mailbox nothing.
    for (let index = 0; index < 5; index += 1) await expect(registrationRateLimit(freshIp(), `family-${id}+kid${index}@example.org`)).resolves.toEqual({ ok: true });
    expect(await countOf("rsvpEmailHourly", subject)).toBe(0);
    expect(await countOf("rsvpEmailDaily", subject)).toBe(0);
    // countOf added one to each; 58 more accepted sign-ups, then one, fill the hour.
    await recordRateLimitHit("rsvpEmailHourly", subject, 58);
    await expect(registrationRateLimit(freshIp(), `Family-${id}+late@Example.org`)).resolves.toEqual({ ok: true });
    await recordGuestConfirmation(` Family-${id}+late@Example.org `);
    await expect(registrationRateLimit(freshIp(), `family-${id}+next@example.org`)).resolves.toEqual(mailboxRefusal);
    await expect(registrationRateLimit(freshIp(), `family-${id}@example.org`)).resolves.toEqual(mailboxRefusal);
    // Another inbox is not affected.
    await expect(registrationRateLimit(freshIp(), `other-${id}@example.org`)).resolves.toEqual({ ok: true });
  });

  it("allows 120 a day to one inbox", async () => {
    const id = run();
    await fill("rsvpEmailDaily", mailbox(`teacher-${id}@example.org`), 120, 1);
    await expect(registrationRateLimit(freshIp(), `teacher-${id}+a@example.org`)).resolves.toEqual({ ok: true });
    await recordGuestConfirmation(`teacher-${id}+a@example.org`);
    await expect(registrationRateLimit(freshIp(), `teacher-${id}+b@example.org`)).resolves.toEqual(mailboxRefusal);
  });

  it("answers the per-minute, hourly and daily mailbox limits identically", async () => {
    const id = run();
    const minute = `minute-${id}@example.org`;
    await fill("rsvpEmail", mailbox(minute), 10);
    const hour = `hour-${id}@example.org`;
    await fill("rsvpEmailHourly", mailbox(hour), 60);
    const day = `day-${id}@example.org`;
    await fill("rsvpEmailDaily", mailbox(day), 120);
    const answers = [await registrationRateLimit(freshIp(), minute), await registrationRateLimit(freshIp(), hour), await registrationRateLimit(freshIp(), day)];
    for (const answer of answers) expect(answer).toEqual(mailboxRefusal);
    expect(REGISTRATION_MAILBOX_LIMIT_MESSAGE).toContain("sign in to register");
    expect(REGISTRATION_MAILBOX_LIMIT_MESSAGE).not.toMatch(/shortly|minute|hour|today/i);
  });

  it("leaves subjects that are not an email (a manage token, a signed-in sign-up) on the per-minute limit only", async () => {
    const token = `Token_${run()}`;
    await fill("rsvpEmailHourly", rateLimitSubject(mailboxKey(token)), 60);
    await fill("rsvpEmailDaily", rateLimitSubject(mailboxKey(token)), 120);
    await expect(registrationRateLimit(freshIp(), token)).resolves.toEqual({ ok: true });
    await expect(registrationRateLimit(freshIp(), null)).resolves.toEqual({ ok: true });
    await recordGuestConfirmation(token);
    await recordGuestConfirmation(null);
    expect(await countOf("rsvpEmailHourly", rateLimitSubject(mailboxKey(token)))).toBe(60);
    // A token over its per-minute limit keeps the short-wait answer.
    await fill("rsvpEmail", rateLimitSubject(mailboxKey(`T2_${token}`)), 10);
    expect(await registrationRateLimit(freshIp(), `T2_${token}`)).toMatchObject({ ok: false, window: "minute", message: REGISTRATION_MINUTE_LIMIT_MESSAGE, retryAfterSeconds: 60 });
  });
});

describe("order: the requester's own caps before the shared ones", () => {
  it("an address over its daily sign-up cap leaves the mailbox's counts unchanged", async () => {
    const ip = freshIp();
    const email = `target-${run()}@example.org`;
    await fill("rsvpIpDaily", `ip:${ip}`, 1000);
    for (let index = 0; index < 3; index += 1) {
      expect(await registrationRateLimit(ip, email)).toMatchObject({ ok: false, window: "day", message: REGISTRATION_DAILY_LIMIT_MESSAGE });
    }
    expect(await countOf("rsvpEmailHourly", mailbox(email))).toBe(0);
    expect(await countOf("rsvpEmailDaily", mailbox(email))).toBe(0);
    // Nor the mailbox's per-minute count: the address's own caps run before it.
    expect(await countOf("rsvpEmail", mailbox(email))).toBe(0);
  });

  it("an address over its door caps leaves the door link's and the mailbox's counts unchanged", async () => {
    const key = freshDoorKey();
    const email = `door-${run()}@example.org`;
    for (const bucket of ["doorRegistrationIpHourly", "doorRegistrationIpDaily"] as const) {
      const ip = freshIp();
      await fill(bucket, `ip:${ip}`, bucket === "doorRegistrationIpHourly" ? 600 : 3000);
      for (let index = 0; index < 3; index += 1) {
        expect(await registrationRateLimit(ip, index ? email : null, 1, { doorKey: key })).toMatchObject({ ok: false, message: DOOR_REGISTRATION_LIMIT_MESSAGE });
      }
    }
    expect(await countOf("doorRegistrationKeyHourly", doorSubject(key))).toBe(0);
    expect(await countOf("doorRegistrationKeyDaily", doorSubject(key))).toBe(0);
    expect(await countOf("rsvpEmailHourly", mailbox(email))).toBe(0);
    expect(await countOf("rsvpEmailDaily", mailbox(email))).toBe(0);
    expect(await countOf("rsvpEmail", mailbox(email))).toBe(0);
  });

  it("an address over its per-minute limit does not count against the mailbox's minute", async () => {
    const ip = freshIp();
    const email = `minute-${run()}@example.org`;
    await fill("rsvpIp", `ip:${ip}`, 100);
    expect(await registrationRateLimit(ip, email)).toMatchObject({ ok: false, window: "minute" });
    expect(await countOf("rsvpEmail", mailbox(email))).toBe(0);
  });
});

describe("door registration limits", () => {
  it("attempts that register nobody never spend the door link's budget", async () => {
    const key = freshDoorKey();
    for (let index = 0; index < 50; index += 1) expect((await registrationRateLimit(freshIp(), index % 2 ? `g-${run()}@example.org` : null, 1, { doorKey: key })).ok).toBe(true);
    expect(await countOf("doorRegistrationKeyHourly", doorSubject(key))).toBe(0);
    expect(await countOf("doorRegistrationKeyDaily", doorSubject(key))).toBe(0);
  });

  it("caps one door link at 1,200 registrations an hour from every address together, with or without an email", async () => {
    const key = freshDoorKey();
    await fill("doorRegistrationKeyHourly", doorSubject(key), 1200, 2);
    await expect(registrationRateLimit(freshIp(), null, 1, { doorKey: key })).resolves.toEqual({ ok: true });
    expect(await recordDoorRegistration(key)).toEqual({ reached: null });
    await expect(registrationRateLimit(freshIp(), `guest-${run()}@example.org`, 1, { doorKey: key })).resolves.toEqual({ ok: true });
    // The registration that fills the window says so, once.
    expect(await recordDoorRegistration(key)).toEqual({ reached: "hour" });
    const refused = await registrationRateLimit(freshIp(), null, 1, { doorKey: key });
    expect(refused).toMatchObject({ ok: false, window: "hour", message: DOOR_REGISTRATION_LIMIT_MESSAGE });
    if (!refused.ok) {
      expect(refused.retryAfterSeconds).toBeGreaterThan(0);
      expect(refused.retryAfterSeconds).toBeLessThanOrEqual(60 * 60);
    }
    expect(await registrationRateLimit(freshIp(), `guest-${run()}@example.org`, 1, { doorKey: key })).toMatchObject({ ok: false, window: "hour" });
    // A registration that raced past the check does not announce it again.
    expect(await recordDoorRegistration(key)).toEqual({ reached: null });
    // Another link (a replaced one, another event) has its own count, and the public form is untouched.
    await expect(registrationRateLimit(freshIp(), null, 1, { doorKey: freshDoorKey() })).resolves.toEqual({ ok: true });
    await expect(registrationRateLimit(freshIp(), null)).resolves.toEqual({ ok: true });
  });

  it("caps one door link at 6,000 registrations a day", async () => {
    const key = freshDoorKey();
    await fill("doorRegistrationKeyDaily", doorSubject(key), 6000, 1);
    await expect(registrationRateLimit(freshIp(), null, 1, { doorKey: key })).resolves.toEqual({ ok: true });
    expect(await recordDoorRegistration(key)).toEqual({ reached: "day" });
    const refused = await registrationRateLimit(freshIp(), null, 1, { doorKey: key });
    expect(refused).toMatchObject({ ok: false, window: "day", message: DOOR_REGISTRATION_LIMIT_MESSAGE });
    if (!refused.ok) expect(refused.retryAfterSeconds).toBeGreaterThan(60 * 60);
  });

  it("counts every door attempt per address, with or without an email or a key-shaped key, at half of one link's caps", async () => {
    const hourly = freshIp();
    await fill("doorRegistrationIpHourly", `ip:${hourly}`, 600, 2);
    await expect(registrationRateLimit(hourly, null, 1, { doorKey: freshDoorKey() })).resolves.toEqual({ ok: true });
    // A key that is not key-shaped (null here) still counts against the address.
    await expect(registrationRateLimit(hourly, null, 1, { doorKey: null })).resolves.toEqual({ ok: true });
    // The first refusal in the window is marked, once, so the operators can be told.
    const first = await registrationRateLimit(hourly, null, 1, { doorKey: freshDoorKey() });
    expect(first).toMatchObject({ ok: false, window: "hour", message: DOOR_REGISTRATION_LIMIT_MESSAGE, firstOver: true });
    const second = await registrationRateLimit(hourly, null, 1, { doorKey: null });
    expect(second).toMatchObject({ ok: false, window: "hour" });
    expect(second).not.toHaveProperty("firstOver");
    const daily = freshIp();
    await fill("doorRegistrationIpDaily", `ip:${daily}`, 3000, 1);
    await expect(registrationRateLimit(daily, `guest-${run()}@example.org`, 1, { doorKey: freshDoorKey() })).resolves.toEqual({ ok: true });
    expect(await registrationRateLimit(daily, null, 1, { doorKey: freshDoorKey() })).toMatchObject({ ok: false, window: "day", message: DOOR_REGISTRATION_LIMIT_MESSAGE, firstOver: true });
    expect(await registrationRateLimit(daily, null, 1, { doorKey: freshDoorKey() })).not.toHaveProperty("firstOver");
    // Sign-ups on the public form from the same network keep their own limits.
    await expect(registrationRateLimit(daily, `guest-${run()}@example.org`)).resolves.toEqual({ ok: true });
  });

  it("one address cannot fill a link's hour even across the edge of its own window", async () => {
    const ip = freshIp();
    const key = freshDoorKey();
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    try {
      /** Up to `count` registrations from the address, at most 100 a minute; returns how many were let through. */
      const burst = async (count: number) => {
        let made = 0;
        for (let sent = 0; sent < count; sent += 1) {
          if (sent > 0 && sent % 100 === 0) vi.advanceTimersByTime(61_000);
          if ((await registrationRateLimit(ip, null, 1, { doorKey: key })).ok) { made += 1; await recordDoorRegistration(key); }
        }
        return made;
      };
      // The address's hourly window starts 45 minutes before the link's.
      await registrationRateLimit(ip, null, 1, { doorKey: null });
      vi.advanceTimersByTime(45 * 60_000);
      // The end of the address's window: what is left of its 600.
      expect(await burst(700)).toBe(599);
      // Its next window starts while the link's first window is still running.
      vi.advanceTimersByTime(9 * 60_000);
      expect(await burst(700)).toBe(600);
      // 1,199 in one window of the link: it still has room for another guest.
      expect(await countOf("doorRegistrationKeyHourly", doorSubject(key))).toBe(1199);
    } finally {
      vi.useRealTimers();
    }
  });

  it("door registrations are not bound by, and do not count against, the web form's daily cap per address", async () => {
    const ip = freshIp();
    await fill("rsvpIpDaily", `ip:${ip}`, 1000);
    await expect(registrationRateLimit(ip, `guest-${run()}@example.org`, 1, { doorKey: freshDoorKey() })).resolves.toEqual({ ok: true });
    await expect(registrationRateLimit(ip, null, 1, { doorKey: freshDoorKey() })).resolves.toEqual({ ok: true });
    const other = freshIp();
    await registrationRateLimit(other, `guest-${run()}@example.org`, 1, { doorKey: freshDoorKey() });
    expect(await countOf("rsvpIpDaily", `ip:${other}`)).toBe(0);
  });

  it("a busy door stays open: 500 guests in an hour through one link on one venue address", async () => {
    const ip = freshIp();
    const key = freshDoorKey();
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    try {
      for (let slot = 0; slot < 10; slot += 1) {
        for (let guest = 0; guest < 50; guest += 1) {
          const email = guest % 2 ? `g-${run()}@example.org` : null;
          expect((await registrationRateLimit(ip, email, 1, { doorKey: key })).ok).toBe(true);
          await recordDoorRegistration(key);
          await recordGuestConfirmation(email);
        }
        vi.advanceTimersByTime(5 * 60_000);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("production without Redis", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.stubEnv("REDIS_URL", ""); });

  it("refuses a door registration and a guest sign-up, and records nothing", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ALLOW_INSECURE_PRODUCTION_TESTS", "");
    vi.stubEnv("REDIS_URL", "");
    const key = freshDoorKey();
    expect((await registrationRateLimit(freshIp(), null, 1, { doorKey: key })).ok).toBe(false);
    expect((await registrationRateLimit(freshIp(), `guest-${run()}@example.org`)).ok).toBe(false);
    expect(await recordDoorRegistration(key)).toEqual({ reached: null });
    await expect(recordGuestConfirmation(`guest-${run()}@example.org`)).resolves.toBeUndefined();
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
