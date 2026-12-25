import crypto, { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { EmailSuppressionReason, EventPrivacyType, EventStatus, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Provider webhooks on real PostgreSQL (docs/EMAIL_BOUNCES.md, "Provider
 * webhooks"): the outbox stamps each message with its signed reference, a
 * verified report through POST /api/email-events/:provider records the
 * bounce or complaint against the right organisation and broadcast, repeats
 * and concurrent repeats count once, a reference never moves another
 * organisation's broadcast, a send-time bounce and a later report count once,
 * settings and their CHECKs, and clean-up.
 */

process.env.REDIS_URL = "";
process.env.MFA_ENCRYPTION_KEY ||= Buffer.alloc(32, 22).toString("base64");
process.env.NEXT_PUBLIC_BASE_URL ||= "https://events.example.test";

const mocks = vi.hoisted(() => ({ broadcast: vi.fn(), references: new Map<string, string>() }));
// Only the SMTP hand-off is replaced. It records the reference headers the
// transport's compile step would add for the message being sent now.
vi.mock("@/lib/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email")>()),
  sendEventBroadcast: mocks.broadcast,
}));

import { prisma } from "@/lib/db";
import { emailKey } from "@/lib/email/emailKey";
import { referenceHeadersFor, signMessageReference } from "@/lib/email/messageReference";
import { deliverOutboxBatchWithCount, enqueueEventBroadcastRecipients } from "@/lib/outbox";
import { claimProviderToken, recordDeliveryFeedback, recordReportedFeedback } from "@/lib/core/emailProviderEvents";
import { recordSoftBounce } from "@/lib/core/emailSuppressions";
import { removeProviderWebhook, saveProviderWebhook } from "@/lib/core/emailProviderWebhooks";
import { loadProviderWebhook, providerWebhookStatuses } from "@/lib/email/providerWebhookSettings";
import { purgeExpiredBounceRecords } from "@/lib/retention";
import { utcDay } from "@/lib/email/deliveryRates";
import { loadFeatureAdoption } from "@/lib/featureAdoption";
import { POST } from "@/app/api/email-events/[provider]/route";
import { clearOutboxQueue } from "../helpers/queues";

const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const address = (label: string) => `${label}-${suffix}@example.test`;
const usedKeys = new Set<string>();
const keyOf = (email: string) => {
  const key = emailKey(email);
  usedKeys.add(key);
  return key;
};
const SECRET = `postmark-secret-${suffix}-0123456789`;
let orgA = "";
let orgB = "";
let eventA = "";
let eventB = "";

async function createEvent(organisationId: string, slug: string) {
  return (await prisma.event.create({
    data: { organisationId, title: `Event ${slug}`, slug: `${slug}-${suffix}`, startDateTime: new Date("2035-01-01T10:00:00Z"), endDateTime: new Date("2035-01-01T12:00:00Z"), timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, page: { create: { isPublished: true } } },
  })).id;
}

async function guest(eventId: string, label: string) {
  const email = address(label);
  keyOf(email);
  return prisma.rSVP.create({ data: { eventId, guestEmail: email, guestName: label, attendeeKey: `guest:${email}`, status: RsvpStatus.CONFIRMED }, select: { id: true, guestEmail: true } });
}

async function drain() {
  for (let pass = 0; pass < 20; pass += 1) {
    if ((await deliverOutboxBatchWithCount(20)).due === 0) return;
  }
  throw new Error("queue did not drain");
}

/** Sends a broadcast to the guests through the real outbox; returns it and each recipient's reference. */
async function sentBroadcast(eventId: string, recipients: Array<{ id: string; guestEmail: string | null }>) {
  const broadcast = await prisma.eventBroadcast.create({ data: { eventId, statuses: [RsvpStatus.CONFIRMED], subject: "Doors", body: "<p>Hi</p>", recipientCount: recipients.length, deliveredCount: 0, failedCount: 0, skippedCount: 0 } });
  await enqueueEventBroadcastRecipients(prisma, recipients.map((rsvp) => ({ to: rsvp.guestEmail!, broadcastId: broadcast.id, rsvpId: rsvp.id })));
  await drain();
  return broadcast.id;
}

const countsOf = (id: string) => prisma.eventBroadcast.findUniqueOrThrow({ where: { id }, select: { deliveredCount: true, bouncedCount: true } });

async function today(organisationId: string) {
  const row = await prisma.emailDeliveryDay.findFirst({ where: { organisationId, day: new Date(`${utcDay(new Date())}T00:00:00Z`) }, select: { hardBounces: true, softBounces: true, complaints: true } });
  return row ?? { hardBounces: 0, softBounces: 0, complaints: 0 };
}

function postmark(body: Record<string, unknown>, password = SECRET, provider = "postmark") {
  const request = new Request(`https://events.example.test/api/email-events/${provider}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Basic ${Buffer.from(`postmark:${password}`).toString("base64")}` },
    body: JSON.stringify(body),
  });
  return POST(request, { params: Promise.resolve({ provider }) } as never);
}

/** A Postmark report carrying a reference split over its two metadata fields, as the outbox sent it. */
function report(type: string, email: string, reference: string | null) {
  const metadata = reference ? { "yuyu-ref-a": reference.slice(0, 80), ...(reference.length > 80 ? { "yuyu-ref-b": reference.slice(80) } : {}) } : {};
  return type === "SpamComplaint" ? { RecordType: "SpamComplaint", Type: "SpamComplaint", Email: email, Metadata: metadata } : { RecordType: "Bounce", Type: type, Email: email, Metadata: metadata };
}

beforeAll(async () => {
  orgA = (await prisma.organisation.create({ data: { name: `Provider A ${suffix}`, slug: `provider-a-${suffix}` } })).id;
  orgB = (await prisma.organisation.create({ data: { name: `Provider B ${suffix}`, slug: `provider-b-${suffix}` } })).id;
  eventA = await createEvent(orgA, "pa");
  eventB = await createEvent(orgB, "pb");
  await prisma.emailProviderWebhook.deleteMany({});
  expect(await saveProviderWebhook("POSTMARK", SECRET)).toEqual({ ok: true });
});

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.references.clear();
  mocks.broadcast.mockImplementation(async (input: { to: string; messageId?: string }) => {
    const headers = referenceHeadersFor({ messageId: input.messageId, to: input.to });
    if (headers?.["X-Yuyu-Ref"]) mocks.references.set(input.to, headers["X-Yuyu-Ref"]);
  });
  await clearOutboxQueue();
});

afterAll(async () => {
  const keys = [...usedKeys];
  await prisma.emailSuppression.deleteMany({ where: { emailKey: { in: keys } } });
  await prisma.emailSoftBounce.deleteMany({ where: { emailKey: { in: keys } } });
  await prisma.emailProviderWebhook.deleteMany({});
  await prisma.verificationToken.deleteMany({ where: { token: { startsWith: "email-provider-token:" } } });
  await prisma.outboxMessage.deleteMany({ where: { organisationId: { in: [orgA, orgB] } } });
  await prisma.emailDeliveryDay.deleteMany({ where: { organisationId: { in: [orgA, orgB] } } });
  await prisma.organisation.deleteMany({ where: { id: { in: [orgA, orgB] } } });
  await prisma.$disconnect();
});

describe("a late hard bounce from a provider", () => {
  it("is matched to its organisation and broadcast through the outbox's reference, once however often it is reported", async () => {
    const dead = await guest(eventA, "dead");
    const alive = await guest(eventA, "alive");
    const broadcastId = await sentBroadcast(eventA, [dead, alive]);
    expect(await countsOf(broadcastId)).toEqual({ deliveredCount: 2, bouncedCount: 0 });
    // The outbox named the organisation and broadcast in each recipient's reference.
    const reference = mocks.references.get(dead.guestEmail!)!;
    expect(reference.split(".").slice(1, 3)).toEqual([orgA, broadcastId]);
    expect(mocks.references.get(alive.guestEmail!)).not.toBe(reference);
    const before = await today(orgA);

    const response = await postmark(report("HardBounce", dead.guestEmail!, reference));
    expect(response.status).toBe(200);

    expect(await countsOf(broadcastId)).toEqual({ deliveredCount: 1, bouncedCount: 1 });
    expect((await today(orgA)).hardBounces).toBe(before.hardBounces + 1);
    expect(await prisma.emailSuppression.findMany({ where: { emailKey: keyOf(dead.guestEmail!) }, select: { reason: true, source: true, organisationId: true } })).toEqual([{ reason: EmailSuppressionReason.HARD_BOUNCE, source: "PROVIDER_WEBHOOK", organisationId: null }]);

    // The provider retries, and five copies arrive at once: nothing moves again.
    expect((await postmark(report("HardBounce", dead.guestEmail!, reference))).status).toBe(200);
    const statuses = await Promise.all(Array.from({ length: 5 }, () => postmark(report("HardBounce", dead.guestEmail!, reference)).then((r) => r.status)));
    expect(statuses).toEqual([200, 200, 200, 200, 200]);
    expect(await countsOf(broadcastId)).toEqual({ deliveredCount: 1, bouncedCount: 1 });
    expect((await today(orgA)).hardBounces).toBe(before.hardBounces + 1);
    expect(await prisma.emailSuppression.count({ where: { emailKey: keyOf(dead.guestEmail!) } })).toBe(1);
  });

  it("suppresses the address but counts nothing when the reference is missing or made for another address", async () => {
    const first = await guest(eventA, "first");
    const second = await guest(eventA, "second");
    const broadcastId = await sentBroadcast(eventA, [first, second]);
    const before = await today(orgA);

    // The first recipient's reference reported with the second address.
    expect((await postmark(report("HardBounce", second.guestEmail!, mocks.references.get(first.guestEmail!)!))).status).toBe(200);
    expect((await postmark(report("HardBounce", first.guestEmail!, null))).status).toBe(200);

    expect(await countsOf(broadcastId)).toEqual({ deliveredCount: 2, bouncedCount: 0 });
    expect((await today(orgA)).hardBounces).toBe(before.hardBounces);
    expect(await prisma.emailSuppression.count({ where: { emailKey: { in: [keyOf(first.guestEmail!), keyOf(second.guestEmail!)] }, reason: EmailSuppressionReason.HARD_BOUNCE } })).toBe(2);
  });

  it("never moves another organisation's broadcast, even with a validly signed reference naming it", async () => {
    const other = await guest(eventB, "other");
    const broadcastB = await sentBroadcast(eventB, [other]);
    const target = address("cross");
    const forged = signMessageReference({ outboxMessageId: `cross${suffix}`, organisationId: orgA, broadcastId: broadcastB }, target)!;

    await recordDeliveryFeedback({ kind: "hard", emailKey: keyOf(target), reference: { outboxMessageId: `cross${suffix}`, organisationId: orgA, broadcastId: broadcastB }, source: "PROVIDER_WEBHOOK" });
    expect((await postmark(report("HardBounce", target, forged))).status).toBe(200);

    expect(await countsOf(broadcastB)).toEqual({ deliveredCount: 1, bouncedCount: 0 });
  });

  it("counts once when the mail server already refused the message at send time", async () => {
    const refused = await guest(eventA, "refused");
    mocks.broadcast.mockImplementation(async (input: { to: string; messageId?: string }) => {
      const headers = referenceHeadersFor({ messageId: input.messageId, to: input.to });
      if (headers?.["X-Yuyu-Ref"]) mocks.references.set(input.to, headers["X-Yuyu-Ref"]);
      throw Object.assign(new Error("rejected"), { code: "EENVELOPE", response: "550 5.1.1 no such user", responseCode: 550, command: "RCPT TO" });
    });
    const broadcastId = await sentBroadcast(eventA, [refused]);
    expect(await countsOf(broadcastId)).toEqual({ deliveredCount: 0, bouncedCount: 1 });
    const before = await today(orgA);

    expect((await postmark(report("HardBounce", refused.guestEmail!, mocks.references.get(refused.guestEmail!)!))).status).toBe(200);

    expect(await countsOf(broadcastId)).toEqual({ deliveredCount: 0, bouncedCount: 1 });
    expect((await today(orgA)).hardBounces).toBe(before.hardBounces);
  });
});

describe("soft bounces and complaints from a provider", () => {
  it("counts a soft bounce once per message, also when the mail server counted it first", async () => {
    const full = await guest(eventA, "full");
    await sentBroadcast(eventA, [full]);
    const reference = mocks.references.get(full.guestEmail!)!;
    const outboxMessageId = reference.split(".")[0]!;
    const before = await today(orgA);

    expect((await postmark(report("SoftBounce", full.guestEmail!, reference))).status).toBe(200);
    expect((await postmark(report("SoftBounce", full.guestEmail!, reference))).status).toBe(200);
    expect(await recordSoftBounce({ emailKey: keyOf(full.guestEmail!), source: "SMTP", organisationId: orgA, outboxMessageId })).toEqual({ counted: false, suppressed: false });

    expect(await prisma.emailSoftBounce.count({ where: { emailKey: keyOf(full.guestEmail!) } })).toBe(1);
    expect((await today(orgA)).softBounces).toBe(before.softBounces + 1);
    // Without a reference it cannot be counted once, so it is not recorded.
    expect((await postmark(report("SoftBounce", full.guestEmail!, null))).status).toBe(200);
    expect(await prisma.emailSoftBounce.count({ where: { emailKey: keyOf(full.guestEmail!) } })).toBe(1);
  });

  it("records a complaint against the message's organisation only, once", async () => {
    const annoyed = await guest(eventA, "annoyed");
    await sentBroadcast(eventA, [annoyed]);
    const reference = mocks.references.get(annoyed.guestEmail!)!;
    const before = await today(orgA);
    const beforeB = await today(orgB);

    expect((await postmark(report("SpamComplaint", annoyed.guestEmail!, reference))).status).toBe(200);
    expect((await postmark(report("SpamComplaint", annoyed.guestEmail!, reference))).status).toBe(200);

    expect(await prisma.emailSuppression.findMany({ where: { emailKey: keyOf(annoyed.guestEmail!) }, select: { reason: true, organisationId: true, source: true } })).toEqual([{ reason: EmailSuppressionReason.COMPLAINT, organisationId: orgA, source: "PROVIDER_WEBHOOK" }]);
    expect((await today(orgA)).complaints).toBe(before.complaints + 1);
    expect((await today(orgB)).complaints).toBe(beforeB.complaints);
    // The Adoption page counts organisations with complaints.
    const adoption = await loadFeatureAdoption();
    expect(adoption.features.find((row) => row.key === "emailComplaints")).toMatchObject({ organisations: expect.any(Number), recent: expect.any(Number) });
    expect(adoption.features.find((row) => row.key === "emailComplaints")!.organisations).toBeGreaterThanOrEqual(1);
  });

  it("does not record a complaint it cannot match to an organisation", async () => {
    const stranger = address("stranger");
    expect((await postmark(report("SpamComplaint", stranger, null))).status).toBe(200);
    const accountMail = signMessageReference({ outboxMessageId: `account${suffix}`, organisationId: null, broadcastId: null }, stranger)!;
    expect((await postmark(report("SpamComplaint", stranger, accountMail))).status).toBe(200);
    expect(await prisma.emailSuppression.count({ where: { emailKey: keyOf(stranger) } })).toBe(0);
  });

  it("ignores a complaint for an organisation deleted since", async () => {
    const gone = (await prisma.organisation.create({ data: { name: `Gone ${suffix}`, slug: `gone-${suffix}` } })).id;
    await prisma.organisation.delete({ where: { id: gone } });
    const target = address("gone");
    const summary = await recordReportedFeedback([{ kind: "complaint", recipient: target, reference: signMessageReference({ outboxMessageId: `gone${suffix}`, organisationId: gone, broadcastId: null }, target) }], "PROVIDER_WEBHOOK");
    expect(summary).toEqual({ recorded: 0, duplicate: 0, ignored: 1 });
    expect(await prisma.emailSuppression.count({ where: { emailKey: keyOf(target) } })).toBe(0);
  });
});

describe("settings and the route", () => {
  it("answers 404 for providers not turned on, 401 for a wrong secret, and 404 again once turned off", async () => {
    expect((await postmark(report("HardBounce", address("x"), null), SECRET, "mailgun")).status).toBe(404);
    expect((await postmark(report("HardBounce", address("x"), null), SECRET, "unknown")).status).toBe(404);
    expect((await postmark(report("HardBounce", address("y"), null), `${SECRET}-wrong`)).status).toBe(401);
    expect(await prisma.emailSuppression.count({ where: { emailKey: keyOf(address("y")) } })).toBe(0);

    expect(await removeProviderWebhook("POSTMARK")).toBe(true);
    expect((await postmark(report("HardBounce", address("z"), null))).status).toBe(404);
    expect(await saveProviderWebhook("POSTMARK", SECRET)).toEqual({ ok: true });
    expect((await postmark(report("HardBounce", address("z"), null))).status).toBe(200);
  });

  it("keeps secrets encrypted and never puts them in the page's status", async () => {
    const row = await prisma.emailProviderWebhook.findUniqueOrThrow({ where: { provider: "POSTMARK" } });
    expect(row.secretEncrypted).not.toContain(SECRET);
    expect(row.publicValue).toBeNull();
    expect(await loadProviderWebhook("POSTMARK")).toEqual({ provider: "POSTMARK", secret: SECRET });
    const statuses = await providerWebhookStatuses();
    expect(JSON.stringify(statuses)).not.toContain(SECRET);
    expect(JSON.stringify(statuses)).not.toContain(row.secretEncrypted!);
    expect(statuses.find((status) => status.provider === "POSTMARK")).toMatchObject({ enabled: true, secretUnreadable: false, publicValue: null });
    expect(statuses.find((status) => status.provider === "SES")).toMatchObject({ enabled: false });

    // The release check decrypts it with this key, printing no value.
    const run = spawnSync(process.execPath, ["scripts/check-instance-secrets.mjs"], { encoding: "utf8", env: process.env });
    expect(`${run.stdout}${run.stderr}`).toMatch(/Stored secrets decrypt|cannot decrypt: (?!.*postmark webhook secret)/);
    expect(`${run.stdout}${run.stderr}`).not.toContain(SECRET);
    expect(`${run.stdout}${run.stderr}`).not.toMatch(/postmark webhook secret/);
  });

  it("refuses rows the application never writes", async () => {
    await expect(prisma.emailProviderWebhook.create({ data: { provider: "SES", secretEncrypted: "v1.a.b.c" } })).rejects.toThrow();
    await expect(prisma.emailProviderWebhook.create({ data: { provider: "MAILGUN", publicValue: "plain" } })).rejects.toThrow();
    await expect(prisma.emailProviderWebhook.create({ data: { provider: "BREVO" } })).rejects.toThrow();
    await expect(prisma.$executeRaw`INSERT INTO "EmailFeedbackReceipt" ("outboxMessageId", "reason") VALUES ('cmsg', 'SOFT_BOUNCE')`).rejects.toThrow();
    await expect(prisma.$executeRaw`INSERT INTO "EmailFeedbackReceipt" ("outboxMessageId", "reason") VALUES ('a b', 'COMPLAINT')`).rejects.toThrow();
  });

  it("removes receipts after 30 days and keeps newer ones", async () => {
    const now = new Date("2031-09-01T00:00:00.000Z");
    await prisma.emailFeedbackReceipt.createMany({ data: [
      { outboxMessageId: `old${suffix}`, reason: "HARD_BOUNCE", receivedAt: new Date(now.getTime() - 31 * 86_400_000) },
      { outboxMessageId: `new${suffix}`, reason: "COMPLAINT", receivedAt: new Date(now.getTime() - 29 * 86_400_000) },
    ] });
    await purgeExpiredBounceRecords(now);
    expect(await prisma.emailFeedbackReceipt.findMany({ where: { outboxMessageId: { in: [`old${suffix}`, `new${suffix}`] } }, select: { outboxMessageId: true } })).toEqual([{ outboxMessageId: `new${suffix}` }]);
    await prisma.emailFeedbackReceipt.deleteMany({ where: { outboxMessageId: `new${suffix}` } });
  });
});

describe("Mailgun's one-time tokens", () => {
  const MAILGUN_KEY = `mailgun-key-${suffix}`;

  function mailgun(eventData: Record<string, unknown>, token: string, timestamp = Math.floor(Date.now() / 1000)) {
    const signature = { timestamp: String(timestamp), token, signature: crypto.createHmac("sha256", MAILGUN_KEY).update(`${timestamp}${token}`).digest("hex") };
    return { signature, "event-data": eventData };
  }

  function post(body: unknown) {
    const request = new Request("https://events.example.test/api/email-events/mailgun", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return POST(request, { params: Promise.resolve({ provider: "mailgun" }) } as never);
  }

  it("refuses a seen signature carrying another event, also from another worker at the same moment, and lets a retry through", async () => {
    expect(await saveProviderWebhook("MAILGUN", MAILGUN_KEY)).toEqual({ ok: true });
    try {
      const token = `token-${suffix}-${"a".repeat(20)}`;
      const genuine = mailgun({ event: "failed", severity: "permanent", reason: "bounce", recipient: address("mg-real"), "delivery-status": { "enhanced-code": "5.1.1" } }, token);
      expect((await post(genuine)).status).toBe(200);
      expect(await prisma.emailSuppression.count({ where: { emailKey: keyOf(address("mg-real")), reason: EmailSuppressionReason.HARD_BOUNCE } })).toBe(1);
      expect((await post(genuine)).status).toBe(200);

      const forged = { signature: genuine.signature, "event-data": { event: "failed", severity: "permanent", reason: "bounce", recipient: address("mg-forged") } };
      expect((await post(forged)).status).toBe(401);
      expect(await prisma.emailSuppression.count({ where: { emailKey: keyOf(address("mg-forged")) } })).toBe(0);

      // Two different events racing with one fresh token: exactly one is accepted.
      const raced = `token-${suffix}-${"b".repeat(20)}`;
      const first = mailgun({ event: "complained", recipient: address("mg-one") }, raced);
      const second = { signature: first.signature, "event-data": { event: "complained", recipient: address("mg-two") } };
      const statuses = (await Promise.all([post(first), post(second)])).map((response) => response.status).sort();
      expect(statuses).toEqual([200, 401]);

      // Only keyed digests are stored, never the token or the event.
      const rows = await prisma.verificationToken.findMany({ where: { token: { startsWith: "email-provider-token:" } } });
      expect(rows.length).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(rows)).not.toContain(token);
      expect(JSON.stringify(rows)).not.toContain(suffix);
    } finally {
      await removeProviderWebhook("MAILGUN");
    }
  });

  it("keeps a claim until the signature would be refused, as an expiring token row retention removes", async () => {
    const now = new Date();
    const claim = { provider: "MAILGUN" as const, token: `token-${suffix}-${"c".repeat(20)}`, payloadDigest: "d".repeat(64), expires: new Date(now.getTime() + 60_000) };
    expect(await claimProviderToken(claim)).toBe(true);
    expect(await claimProviderToken(claim)).toBe(true);
    expect(await claimProviderToken({ ...claim, payloadDigest: "e".repeat(64) })).toBe(false);
    // Another provider's token of the same value is a different claim.
    expect(await claimProviderToken({ ...claim, provider: "SENDGRID", payloadDigest: "e".repeat(64) })).toBe(true);
    // Retention deletes every expired VerificationToken (lib/retention.ts); once
    // this claim's row is gone the token could be claimed again, but by then
    // its signature is refused as stale.
    const rows = await prisma.verificationToken.findMany({ where: { token: { startsWith: "email-provider-token:" }, expires: claim.expires } });
    expect(rows).toHaveLength(2);
    await prisma.verificationToken.deleteMany({ where: { token: { startsWith: "email-provider-token:" }, expires: { lt: new Date(now.getTime() + 120_000) } } });
    expect(await claimProviderToken({ ...claim, payloadDigest: "e".repeat(64), expires: new Date(now.getTime() + 180_000) })).toBe(true);
  });
});
