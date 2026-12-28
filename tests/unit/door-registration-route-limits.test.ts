import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * POST /api/door-registration with the real limiter (its in-process store)
 * and only the registration itself replaced: the route must hand the door key
 * to the limiter, count every attempt per address (telling the operators
 * once when an address goes over), and count the mailbox only when a ticket
 * email was queued.
 */
const mocks = vi.hoisted(() => ({ registerAtDoor: vi.fn(), reportOpsAlert: vi.fn(), ip: { value: "203.0.113.1" } }));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/opsAlerts", () => ({ reportOpsAlert: mocks.reportOpsAlert, sanitizeAlertPath: (path: string) => path }));
vi.mock("@/lib/core/standaloneWalkIns", async () => {
  const { z } = await import("@/lib/zod");
  return {
    DOOR_ENDED: "ended",
    DOOR_FULL: "full",
    DOOR_LINK_UNKNOWN: "unknown link",
    doorRegistrationInputSchema: z.object({ orgSlug: z.string(), eventSlug: z.string(), key: z.string().trim().max(64), name: z.string().min(1), email: z.string().trim().toLowerCase().email().optional(), answers: z.record(z.string(), z.unknown()) }).strict(),
    registerAtDoor: mocks.registerAtDoor,
  };
});
vi.mock("@/lib/rateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rateLimit")>()),
  getClientIpFromHeaders: () => mocks.ip.value,
}));

import { POST } from "@/app/api/door-registration/route";
import { mailboxKey } from "@/lib/mailboxKey";
import { DOOR_REGISTRATION_LIMIT_MESSAGE, REGISTRATION_MAILBOX_RETRY_SECONDS, rateLimitSubject, recordRateLimitHit } from "@/lib/rateLimit";

beforeAll(() => { vi.stubEnv("REDIS_URL", ""); });
afterAll(() => { vi.unstubAllEnvs(); });

const run = () => randomUUID().replaceAll("-", "").slice(0, 12);
const freshDoorKey = () => `${run()}${run()}${run()}${run()}`.slice(0, 43);
const doorSubject = (key: string) => `door:${createHash("sha256").update(key, "utf8").digest("hex").slice(0, 32)}`;
const countOf = async (bucket: Parameters<typeof recordRateLimitHit>[0], id: string) => (await recordRateLimitHit(bucket, id))!.count - 1;

function post(body: Record<string, unknown>) {
  const text = JSON.stringify({ orgSlug: "org", eventSlug: "event", name: "Ray Door", answers: {}, ...body });
  return POST(new Request("http://localhost:3000/api/door-registration", {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)), "sec-fetch-site": "same-origin", origin: "http://localhost:3000" },
    body: text,
  }));
}

beforeEach(() => {
  mocks.ip.value = `203.0.113.7-${run()}`;
  mocks.registerAtDoor.mockReset();
  mocks.reportOpsAlert.mockReset();
  mocks.registerAtDoor.mockResolvedValue({ state: "registered", ticketToken: "ticket", rsvpId: "rsvp_1" });
});

/** What the registration answers, and whether it reports a queued ticket email. */
function doorAnswers(outcome: unknown, queuedEmail = false) {
  mocks.registerAtDoor.mockImplementation(async (_input: unknown, _now: unknown, report?: { queuedEmail: boolean }) => {
    if (report) report.queuedEmail = queuedEmail;
    return outcome;
  });
}

describe("POST /api/door-registration limits", () => {
  it("refuses with 429, the door message and Retry-After once the link's hour is full, before the lookup", async () => {
    const key = freshDoorKey();
    expect((await post({ key })).status).toBe(200);
    await recordRateLimitHit("doorRegistrationKeyHourly", doorSubject(key), 1200);
    // The route trims the key as the lookup does.
    for (const sent of [key, ` ${key} `]) {
      mocks.registerAtDoor.mockClear();
      const refused = await post({ key: sent });
      expect(refused.status).toBe(429);
      expect(await refused.json()).toEqual({ ok: false, error: DOOR_REGISTRATION_LIMIT_MESSAGE });
      expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(refused.headers.get("cache-control")).toBe("no-store");
      expect(mocks.registerAtDoor).not.toHaveBeenCalled();
    }
    // Another link from the same address still works.
    expect((await post({ key: freshDoorKey() })).status).toBe(200);
  });

  it("counts a malformed key and an invalid form per address, never against a link, and alerts once without the address", async () => {
    const key = freshDoorKey();
    await recordRateLimitHit("doorRegistrationIpHourly", `ip:${mocks.ip.value}`, 598);
    doorAnswers({ state: "unknown" });
    expect((await post({ key: "not-a-key" })).status).toBe(404);
    expect((await post({ key, name: "" })).status).toBe(400);
    expect(mocks.reportOpsAlert).not.toHaveBeenCalled();
    const refused = await post({ key: "not-a-key" });
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ ok: false, error: DOOR_REGISTRATION_LIMIT_MESSAGE });
    expect((await post({ key })).status).toBe(429);
    expect((await post({ key })).status).toBe(429);
    expect(await countOf("doorRegistrationKeyHourly", doorSubject(key))).toBe(0);
    // One alert for the window, however many refusals follow, with no address, key or guest data in it.
    expect(mocks.reportOpsAlert).toHaveBeenCalledTimes(1);
    const alert = mocks.reportOpsAlert.mock.calls[0]![0];
    expect(alert).toMatchObject({ level: "warning", source: "registration", context: { window: "hour" } });
    expect(JSON.stringify(alert)).not.toContain(mocks.ip.value);
    expect(JSON.stringify(alert)).not.toContain(key);
  });

  it("counts the mailbox only when a ticket email was queued: a repeated address costs it nothing more", async () => {
    const key = freshDoorKey();
    const email = `door-${run()}@example.org`;
    const subject = rateLimitSubject(mailboxKey(email));
    for (const outcome of [{ state: "unknown" }, { state: "full" }, { state: "ended" }, { state: "invalid", error: "Answer the question." }]) {
      doorAnswers(outcome);
      expect((await post({ key, email })).status).toBeGreaterThanOrEqual(400);
    }
    expect(await countOf("rsvpEmailHourly", subject)).toBe(0);
    // A new registration: one email queued.
    doorAnswers({ state: "emailed" }, true);
    const emailed = await post({ key, email: email.replace("@", "+tag@") });
    const answer = await emailed.json();
    expect(answer).toEqual({ ok: true, data: { ticketToken: null, emailed: true } });
    // The same address again, four times: nothing new is made and nothing is sent, with the same answer.
    doorAnswers({ state: "emailed" }, false);
    for (let repeat = 0; repeat < 4; repeat += 1) expect(await (await post({ key, email })).json()).toEqual(answer);
    // One from the read above, one from the single email queued.
    expect(await countOf("rsvpEmailHourly", subject)).toBe(2);
    expect(await countOf("rsvpEmailDaily", subject)).toBe(1);
  });

  it("tells a door guest whose mailbox is over its limit what works at the door, not to sign in", async () => {
    const key = freshDoorKey();
    const email = `busy-${run()}@example.org`;
    await recordRateLimitHit("rsvpEmailHourly", rateLimitSubject(mailboxKey(email)), 60);
    const refused = await post({ key, email });
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe(String(REGISTRATION_MAILBOX_RETRY_SECONDS));
    const { error } = await refused.json();
    expect(error).toBe("Too many registrations for this email for now. Leave the email empty to get your ticket on screen, or ask at the registration desk.");
    expect(error).not.toMatch(/sign in/i);
    expect(mocks.registerAtDoor).not.toHaveBeenCalled();
    // Without the email the same guest registers.
    expect((await post({ key })).status).toBe(200);
  });
});
