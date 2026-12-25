import { randomUUID } from "node:crypto";
import { EmailSuppressionReason, EventPrivacyType, EventStatus, OutboxStatus, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Bounce and complaint handling on real PostgreSQL (docs/EMAIL_BOUNCES.md):
 * the outbox worker classifying SMTP refusals, the hard, soft and complaint
 * rules, suppressions at delivery (essential mail still attempted), the
 * broadcast's bounced count, one row per scope under concurrency, the
 * CHECKs, the daily counts and alerts, the organiser's marker, and clean-up.
 */

process.env.REDIS_URL = "";
process.env.MFA_ENCRYPTION_KEY ||= Buffer.alloc(32, 21).toString("base64");
process.env.NEXT_PUBLIC_BASE_URL ||= "https://events.example.test";

const mocks = vi.hoisted(() => ({ broadcast: vi.fn(), rsvp: vi.fn(), alert: vi.fn() }));
// Only the SMTP hand-off is replaced; claims, suppressions and counts are real.
vi.mock("@/lib/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email")>()),
  sendEventBroadcast: mocks.broadcast,
  sendRSVPConfirmation: mocks.rsvp,
}));
vi.mock("@/lib/opsAlerts", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/opsAlerts")>()), reportOpsAlert: mocks.alert }));

import { prisma } from "@/lib/db";
import { emailKey } from "@/lib/email/emailKey";
import { deliveryPreference } from "@/lib/email/preferences";
import { bouncingAddresses, isSuppressed, lookupAddress } from "@/lib/email/suppressions";
import { addManualSuppression, recordComplaint, recordHardBounce, recordSoftBounce, removeSuppression } from "@/lib/core/emailSuppressions";
import { addDeliveryCounts, checkEmailRateAlerts } from "@/lib/email/deliveryStats";
import { deliverOutboxBatchWithCount, enqueueEventBroadcastRecipients, enqueueRsvpConfirmation, requeueFailedOutboxMessages } from "@/lib/outbox";
import { listAttendeesPage } from "@/lib/eventDashboard/attendees";
import { purgeExpiredBounceRecords } from "@/lib/retention";
import { buildAccountDataExport, loadAccountExportSource } from "@/lib/accountDataExport";
import { clearOutboxQueue } from "../helpers/queues";

const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const address = (label: string) => `${label}-${suffix}@example.test`;
const usedKeys = new Set<string>();
const keyOf = (email: string) => {
  const key = emailKey(email);
  usedKeys.add(key);
  return key;
};
let orgA = "";
let orgB = "";
let eventA = "";
let eventB = "";
/** Fixed days far from today, so other suites' counts for today never mix in. */
const ALERT_DAY = new Date("2031-05-05T12:00:00.000Z");
const PURGE_NOW = new Date("2031-09-01T00:00:00.000Z");

/** A single-recipient refusal as Nodemailer throws it. */
function refusal(response: string) {
  return Object.assign(new Error(`Can't send mail - all recipients were rejected: ${response}`), { code: "EENVELOPE", response, responseCode: Number(response.slice(0, 3)), command: "RCPT TO" });
}

async function createEvent(organisationId: string, slug: string) {
  return (await prisma.event.create({
    data: { organisationId, title: `Event ${slug}`, slug: `${slug}-${suffix}`, startDateTime: new Date("2035-01-01T10:00:00Z"), endDateTime: new Date("2035-01-01T12:00:00Z"), timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, page: { create: { isPublished: true } } },
  })).id;
}

async function guest(eventId: string, label: string) {
  const email = address(label);
  keyOf(email);
  return prisma.rSVP.create({ data: { eventId, guestEmail: email, guestName: label, attendeeKey: `guest:${email}`, status: RsvpStatus.CONFIRMED }, select: { id: true, guestEmail: true, checkInToken: true } });
}

async function drain() {
  for (let pass = 0; pass < 20; pass += 1) {
    if ((await deliverOutboxBatchWithCount(20)).due === 0) return;
  }
  throw new Error("queue did not drain");
}

async function newBroadcast(eventId: string, recipients: Array<{ id: string; guestEmail: string | null }>) {
  const broadcast = await prisma.eventBroadcast.create({ data: { eventId, statuses: [RsvpStatus.CONFIRMED], subject: "Doors", body: "<p>Hi</p>", recipientCount: recipients.length, deliveredCount: 0, failedCount: 0, skippedCount: 0 } });
  await enqueueEventBroadcastRecipients(prisma, recipients.map((rsvp) => ({ to: rsvp.guestEmail!, broadcastId: broadcast.id, rsvpId: rsvp.id })));
  return broadcast.id;
}

const countsOf = (id: string) => prisma.eventBroadcast.findUniqueOrThrow({ where: { id }, select: { deliveredCount: true, failedCount: true, skippedCount: true, bouncedCount: true } });

beforeAll(async () => {
  orgA = (await prisma.organisation.create({ data: { name: `Bounces A ${suffix}`, slug: `bounces-a-${suffix}` } })).id;
  orgB = (await prisma.organisation.create({ data: { name: `Bounces B ${suffix}`, slug: `bounces-b-${suffix}` } })).id;
  eventA = await createEvent(orgA, "a");
  eventB = await createEvent(orgB, "b");
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.broadcast.mockResolvedValue(undefined);
  mocks.rsvp.mockResolvedValue(undefined);
});

afterAll(async () => {
  const keys = [...usedKeys];
  await prisma.emailSuppression.deleteMany({ where: { emailKey: { in: keys } } });
  await prisma.emailSoftBounce.deleteMany({ where: { emailKey: { in: keys } } });
  await prisma.emailDeliveryDay.deleteMany({ where: { day: { gte: new Date("2031-01-01T00:00:00Z"), lt: new Date("2032-01-01T00:00:00Z") } } });
  await prisma.outboxMessage.deleteMany({ where: { organisationId: { in: [orgA, orgB] } } });
  await prisma.organisation.deleteMany({ where: { id: { in: [orgA, orgB] } } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `-${suffix}@example.test` } } });
  await prisma.$disconnect();
});

describe("hard bounces at send time", () => {
  it("finishes the recipient as bounced, suppresses the address and keeps the rest of the broadcast going", async () => {
    await clearOutboxQueue();
    const dead = await guest(eventA, "dead");
    const alive = await guest(eventA, "alive");
    mocks.broadcast.mockImplementation(async (input: { to: string }) => {
      if (input.to === dead.guestEmail) throw refusal("550 5.1.1 The email account that you tried to reach does not exist");
    });
    const broadcastId = await newBroadcast(eventA, [dead, alive]);

    await drain();

    expect(await countsOf(broadcastId)).toEqual({ deliveredCount: 1, failedCount: 0, skippedCount: 0, bouncedCount: 1 });
    // Attempted once: a hard bounce is never retried.
    expect(mocks.broadcast.mock.calls.filter(([input]) => (input as { to: string }).to === dead.guestEmail)).toHaveLength(1);
    const failed = await prisma.outboxMessage.findFirstOrThrow({ where: { organisationId: orgA, status: OutboxStatus.FAILED, payload: { path: ["to"], equals: dead.guestEmail! } }, select: { lastError: true } });
    expect(failed.lastError).toBe("Hard bounce (5.1.1)");
    const rows = await prisma.emailSuppression.findMany({ where: { emailKey: keyOf(dead.guestEmail!) }, select: { reason: true, source: true, organisationId: true, expiresAt: true } });
    expect(rows).toEqual([{ reason: EmailSuppressionReason.HARD_BOUNCE, source: "SMTP", organisationId: null, expiresAt: null }]);
    expect(mocks.alert).not.toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringMatching(/delivery failed/) }));

    // The next broadcast skips the address, in this organisation and every other.
    const nextA = await newBroadcast(eventA, [dead]);
    const deadInB = await prisma.rSVP.create({ data: { eventId: eventB, guestEmail: dead.guestEmail, guestName: "dead", attendeeKey: `guest:${dead.guestEmail}`, status: RsvpStatus.CONFIRMED }, select: { id: true, guestEmail: true } });
    const nextB = await newBroadcast(eventB, [deadInB]);
    mocks.broadcast.mockClear();
    await drain();
    expect(mocks.broadcast).not.toHaveBeenCalled();
    expect(await countsOf(nextA)).toMatchObject({ skippedCount: 1, bouncedCount: 0 });
    expect(await countsOf(nextB)).toMatchObject({ skippedCount: 1, bouncedCount: 0 });

    // Essential mail the person needs is still attempted: they may have fixed their mailbox.
    await enqueueRsvpConfirmation(prisma, { to: dead.guestEmail!, eventTitle: "Event a", status: RsvpStatus.CONFIRMED, checkInToken: dead.checkInToken });
    await drain();
    expect(mocks.rsvp).toHaveBeenCalledTimes(1);
  });

  it("is not requeued by the super-admin retry, unlike an ordinary failure", async () => {
    await clearOutboxQueue();
    const dead = await guest(eventA, "retry-dead");
    mocks.broadcast.mockRejectedValue(refusal("550 5.1.1 unknown user"));
    const broadcastId = await newBroadcast(eventA, [dead]);
    await drain();
    const ordinary = await prisma.outboxMessage.create({ data: { kind: "event-broadcast", organisationId: orgA, status: OutboxStatus.FAILED, lastError: "Error (EENVELOPE)", payload: { to: address("ordinary"), broadcastId, rsvpId: dead.id } } });

    const requeued = await requeueFailedOutboxMessages(new Date(Date.now() - 60_000));

    expect(requeued).toBe(1);
    expect(await prisma.outboxMessage.findUniqueOrThrow({ where: { id: ordinary.id }, select: { status: true } })).toEqual({ status: OutboxStatus.PENDING });
    expect(await prisma.outboxMessage.count({ where: { organisationId: orgA, status: OutboxStatus.FAILED, lastError: "Hard bounce (5.1.1)", payload: { path: ["broadcastId"], equals: broadcastId } } })).toBe(1);
    expect(await countsOf(broadcastId)).toMatchObject({ bouncedCount: 1, failedCount: 0 });
    await clearOutboxQueue();
  });

  it("treats a policy refusal as an ordinary failure: retried, nothing suppressed", async () => {
    await clearOutboxQueue();
    const blocked = await guest(eventA, "policy");
    mocks.broadcast.mockRejectedValue(refusal("550 5.7.1 Message rejected as spam"));
    const broadcastId = await newBroadcast(eventA, [blocked]);
    await deliverOutboxBatchWithCount(20);
    expect(await prisma.emailSuppression.count({ where: { emailKey: keyOf(blocked.guestEmail!) } })).toBe(0);
    expect(await prisma.outboxMessage.findFirstOrThrow({ where: { payload: { path: ["broadcastId"], equals: broadcastId } }, select: { status: true, attempts: true } })).toEqual({ status: OutboxStatus.PENDING, attempts: 1 });
    await clearOutboxQueue();
  });
});

describe("soft bounces", () => {
  it("counts each message once and suppresses the address for seven days on the third", async () => {
    await clearOutboxQueue();
    const full = await guest(eventA, "full");
    mocks.broadcast.mockRejectedValue(refusal("452 4.2.2 The recipient's inbox is out of storage space"));
    const first = await newBroadcast(eventA, [full]);
    await deliverOutboxBatchWithCount(20);
    // A retry of the same message is not a second soft bounce.
    await prisma.outboxMessage.updateMany({ where: { payload: { path: ["broadcastId"], equals: first } }, data: { availableAt: new Date(Date.now() - 1000) } });
    await deliverOutboxBatchWithCount(20);
    expect(await prisma.emailSoftBounce.count({ where: { emailKey: keyOf(full.guestEmail!) } })).toBe(1);
    expect(await isSuppressed(prisma, { emailKey: keyOf(full.guestEmail!), organisationId: orgA })).toBe(false);

    await newBroadcast(eventA, [full]);
    await newBroadcast(eventA, [full]);
    await deliverOutboxBatchWithCount(20);
    expect(await prisma.emailSoftBounce.count({ where: { emailKey: keyOf(full.guestEmail!) } })).toBe(3);
    const row = await prisma.emailSuppression.findFirstOrThrow({ where: { emailKey: keyOf(full.guestEmail!) }, select: { reason: true, expiresAt: true, organisationId: true } });
    expect(row.reason).toBe(EmailSuppressionReason.SOFT_BOUNCE);
    expect(row.organisationId).toBeNull();
    expect(Math.abs(row.expiresAt!.getTime() - (Date.now() + 7 * 86_400_000))).toBeLessThan(60_000);
    expect(await isSuppressed(prisma, { emailKey: keyOf(full.guestEmail!), organisationId: orgB })).toBe(true);
    // Soft bounces are retried, so the messages wait in the queue, never bounced on their broadcast.
    expect(await countsOf(first)).toMatchObject({ bouncedCount: 0, failedCount: 0 });
    await clearOutboxQueue();
  });

  it("only counts soft bounces within seven days, and ends the suppression on time", async () => {
    const email = address("window");
    const key = keyOf(email);
    const day = 86_400_000;
    const start = new Date("2031-05-01T00:00:00Z");
    await recordSoftBounce({ emailKey: key, source: "SMTP", organisationId: orgA, at: start });
    await recordSoftBounce({ emailKey: key, source: "SMTP", organisationId: orgA, at: new Date(start.getTime() + 8 * day) });
    await recordSoftBounce({ emailKey: key, source: "SMTP", organisationId: orgA, at: new Date(start.getTime() + 9 * day) });
    expect(await prisma.emailSuppression.count({ where: { emailKey: key } })).toBe(0);
    const third = new Date(start.getTime() + 10 * day);
    await expect(recordSoftBounce({ emailKey: key, source: "SMTP", organisationId: orgA, at: third })).resolves.toEqual({ counted: true, suppressed: true });
    const ends = new Date(third.getTime() + 7 * day);
    expect(await prisma.emailSuppression.findFirstOrThrow({ where: { emailKey: key }, select: { expiresAt: true } })).toEqual({ expiresAt: ends });
    expect(await isSuppressed(prisma, { emailKey: key, organisationId: null }, new Date(ends.getTime() - 1))).toBe(true);
    expect(await isSuppressed(prisma, { emailKey: key, organisationId: null }, ends)).toBe(false);
    // A later soft bounce while suppressed pushes the end back, never forward.
    await recordSoftBounce({ emailKey: key, source: "SMTP", organisationId: orgA, at: new Date(third.getTime() + day) });
    expect(await prisma.emailSuppression.findFirstOrThrow({ where: { emailKey: key }, select: { expiresAt: true } })).toEqual({ expiresAt: new Date(ends.getTime() + day) });
  });

  it("suppresses exactly once when soft bounces for one address arrive at the same time", async () => {
    const key = keyOf(address("soft-race"));
    const results = await Promise.all(Array.from({ length: 6 }, (_, index) => recordSoftBounce({ emailKey: key, source: "SMTP", organisationId: orgA, outboxMessageId: `race-${suffix}-${index}` })));
    expect(results.every((result) => result.counted)).toBe(true);
    // Serialised per address: from the third on, each one sees the earlier ones.
    expect(results.filter((result) => result.suppressed)).toHaveLength(4);
    expect(await prisma.emailSuppression.count({ where: { emailKey: key } })).toBe(1);
    // The same message twice (a retry racing itself) counts once.
    const twice = await Promise.all([recordSoftBounce({ emailKey: key, source: "SMTP", organisationId: orgA, outboxMessageId: `race-${suffix}-0` }), recordSoftBounce({ emailKey: key, source: "SMTP", organisationId: orgA, outboxMessageId: `race-${suffix}-0` })]);
    expect(twice).toEqual([{ counted: false, suppressed: false }, { counted: false, suppressed: false }]);
  });
});

describe("complaints and the rules at delivery", () => {
  it("stops a complained-about organisation's non-essential mail only, and never essential mail", async () => {
    const email = address("complaint");
    const key = keyOf(email);
    await expect(recordComplaint({ emailKey: key, organisationId: orgA, source: "PROVIDER_WEBHOOK" })).resolves.toEqual({ recorded: true });
    await recordComplaint({ emailKey: key, organisationId: orgA, source: "PROVIDER_WEBHOOK" });
    expect(await prisma.emailSuppression.findMany({ where: { emailKey: key }, select: { reason: true, organisationId: true } })).toEqual([{ reason: EmailSuppressionReason.COMPLAINT, organisationId: orgA }]);

    expect(await deliveryPreference({ kind: "event-broadcast", to: email, organisationId: orgA, eventId: eventA })).toEqual({ optedOut: true, suppressed: true, unsubscribe: null });
    expect(await deliveryPreference({ kind: "event-invite", to: email.toUpperCase(), organisationId: orgA, eventId: eventA })).toMatchObject({ optedOut: true, suppressed: true });
    expect(await deliveryPreference({ kind: "event-broadcast", to: email, organisationId: orgB, eventId: eventB })).toMatchObject({ optedOut: false });
    expect(await deliveryPreference({ kind: "rsvp-confirmation", to: email, organisationId: orgA })).toEqual({ optedOut: false, unsubscribe: null });
    // A complaint is not a bounce: no organiser marker.
    expect(await bouncingAddresses(prisma, [email])).toEqual(new Set());
  });

  it("records nothing for a deleted organisation", async () => {
    const gone = (await prisma.organisation.create({ data: { name: `Gone ${suffix}`, slug: `gone-${suffix}` } })).id;
    await prisma.organisation.delete({ where: { id: gone } });
    await expect(recordComplaint({ emailKey: keyOf(address("gone")), organisationId: gone, source: "BOUNCE_MAILBOX" })).resolves.toEqual({ recorded: false });
  });

  it("applies manual suppressions instance-wide, and keeps one row per scope under concurrency", async () => {
    const email = address("manual");
    const key = keyOf(email);
    const results = await Promise.all(Array.from({ length: 8 }, () => addManualSuppression(key)));
    expect(results.filter((result) => result.created)).toHaveLength(1);
    await Promise.all(Array.from({ length: 8 }, () => recordHardBounce(prisma, { emailKey: key, source: "SMTP" })));
    expect(await prisma.emailSuppression.count({ where: { emailKey: key } })).toBe(2);
    expect(await deliveryPreference({ kind: "attendance-check", to: email, organisationId: orgB, eventId: eventB })).toMatchObject({ optedOut: true, suppressed: true });
  });

  it("refuses rows the application never writes", async () => {
    const key = keyOf(address("check"));
    const insert = (reason: string, organisationId: string | null, expiresAt: Date | null, emailKeyValue = key) =>
      prisma.$executeRaw`INSERT INTO "EmailSuppression" ("id", "emailKey", "reason", "source", "organisationId", "expiresAt") VALUES (${randomUUID()}, ${emailKeyValue}, ${reason}::"EmailSuppressionReason", 'SMTP'::"EmailSuppressionSource", ${organisationId}, ${expiresAt})`;
    await expect(insert("HARD_BOUNCE", null, null, "plain@example.test")).rejects.toThrow(/EmailSuppression_email_key_shape/);
    await expect(insert("COMPLAINT", null, null)).rejects.toThrow(/EmailSuppression_complaint_organisation/);
    await expect(insert("HARD_BOUNCE", orgA, null)).rejects.toThrow(/EmailSuppression_complaint_organisation/);
    await expect(insert("SOFT_BOUNCE", null, null)).rejects.toThrow(/EmailSuppression_soft_bounce_expiry/);
    await expect(insert("HARD_BOUNCE", null, new Date())).rejects.toThrow(/EmailSuppression_soft_bounce_expiry/);
    await expect(prisma.$executeRaw`UPDATE "EventBroadcast" SET "bouncedCount" = -1 WHERE "eventId" = ${eventA}`).rejects.toThrow(/EventBroadcast_bounced_count_shape/);
    await expect(prisma.$executeRaw`INSERT INTO "InstanceSetting" ("id", "bounceAlertBasisPoints", "updatedAt") VALUES (${`check-${suffix}`}, 0, now())`).rejects.toThrow(/InstanceSetting_email_alert_thresholds/);
    await expect(prisma.$executeRaw`INSERT INTO "InstanceSetting" ("id", "complaintAlertBasisPoints", "updatedAt") VALUES (${`check-${suffix}`}, 10001, now())`).rejects.toThrow(/InstanceSetting_email_alert_thresholds/);
  });

  it("goes with its organisation for complaints, and stays for instance-wide reasons", async () => {
    const temp = (await prisma.organisation.create({ data: { name: `Temp ${suffix}`, slug: `temp-${suffix}` } })).id;
    const key = keyOf(address("cascade"));
    await recordComplaint({ emailKey: key, organisationId: temp, source: "BOUNCE_MAILBOX" });
    await recordHardBounce(prisma, { emailKey: key, source: "BOUNCE_MAILBOX" });
    await prisma.organisation.delete({ where: { id: temp } });
    expect(await prisma.emailSuppression.findMany({ where: { emailKey: key }, select: { reason: true } })).toEqual([{ reason: EmailSuppressionReason.HARD_BOUNCE }]);
  });
});

describe("super-admin lookup and removal", () => {
  it("shows everything recorded for one address, and removing a bounce resumes mail and forgets its soft bounces", async () => {
    const email = address("lookup");
    const key = keyOf(email);
    await recordHardBounce(prisma, { emailKey: key, source: "SMTP" });
    await recordComplaint({ emailKey: key, organisationId: orgB, source: "PROVIDER_WEBHOOK" });
    await recordSoftBounce({ emailKey: key, source: "SMTP", organisationId: orgA, outboxMessageId: `lookup-${suffix}` });

    const found = await lookupAddress(prisma, ` ${email.toUpperCase()} `);
    expect(found.recentSoftBounces).toBe(1);
    expect(found.suppressions.map((row) => [row.reason, row.organisation?.id ?? null, row.active]).sort()).toEqual([["COMPLAINT", orgB, true], ["HARD_BOUNCE", null, true]]);

    const hard = found.suppressions.find((row) => row.reason === "HARD_BOUNCE")!;
    await expect(removeSuppression(hard.id)).resolves.toEqual({ reason: "HARD_BOUNCE" });
    await expect(removeSuppression(hard.id)).resolves.toBeNull();
    expect(await prisma.emailSoftBounce.count({ where: { emailKey: key } })).toBe(0);
    expect(await deliveryPreference({ kind: "event-broadcast", to: email, organisationId: orgA, eventId: eventA })).toMatchObject({ optedOut: false });
    // The complaint about the other organisation stays.
    expect(await isSuppressed(prisma, { emailKey: key, organisationId: orgB })).toBe(true);
  });
});

describe("the organiser's marker", () => {
  it("marks guests whose address bounces, in that event's list only, and never says why", async () => {
    const dead = await guest(eventA, "marker-dead");
    const fine = await guest(eventA, "marker-fine");
    const complained = await guest(eventA, "marker-complained");
    await recordHardBounce(prisma, { emailKey: keyOf(dead.guestEmail!.toUpperCase()), source: "SMTP" });
    await recordComplaint({ emailKey: keyOf(complained.guestEmail!), organisationId: orgA, source: "PROVIDER_WEBHOOK" });

    const page = await listAttendeesPage({ kind: "event", eventId: eventA, organisationId: orgA }, {}, { origin: "https://events.example.test", teamMode: false });
    const byId = new Map(page.rows.map((row) => [row.id, row]));
    expect(byId.get(dead.id)?.emailBouncing).toBe(true);
    expect(byId.get(fine.id)?.emailBouncing).toBe(false);
    expect(byId.get(complained.id)?.emailBouncing).toBe(false);
    expect(JSON.stringify(page.rows)).not.toMatch(/HARD_BOUNCE|5\.1\.1|emailKey/);

    // Another organisation's list never shows this event's guests.
    const other = await listAttendeesPage({ kind: "event", eventId: eventA, organisationId: orgB }, {}, { origin: "https://events.example.test", teamMode: false });
    expect(other.rows).toEqual([]);
  });
});

describe("daily counts and alerts", () => {
  it("raises each alert once a day per scope, only above the threshold and the minimum volume", async () => {
    await addDeliveryCounts(prisma, { organisationId: orgA, counts: { sent: 200, hardBounces: 11 }, at: ALERT_DAY });
    await addDeliveryCounts(prisma, { organisationId: orgB, counts: { sent: 50, hardBounces: 10 }, at: ALERT_DAY });
    await addDeliveryCounts(prisma, { organisationId: orgB, counts: { sent: 1000, complaints: 3 }, at: new Date("2031-05-06T08:00:00Z") });

    const first = await Promise.all([checkEmailRateAlerts(ALERT_DAY), checkEmailRateAlerts(ALERT_DAY)]);
    // orgA: 11 of 200 = 5.5% > 5%. The instance: 21 of 250 = 8.4%. orgB sent fewer than 100.
    expect(first[0] + first[1]).toBe(2);
    const titles = mocks.alert.mock.calls.map(([alert]) => (alert as { title: string }).title).sort();
    expect(titles).toEqual([`Email bounce rate above 5% today for organisation /bounces-a-${suffix}`, "Email bounce rate above 5% today for the whole instance"].sort());
    for (const [alert] of mocks.alert.mock.calls) expect(JSON.stringify(alert)).not.toContain("@");
    await expect(checkEmailRateAlerts(ALERT_DAY)).resolves.toBe(0);

    // 3 complaints in 1,000 is exactly 0.3%: not above it. One more is.
    mocks.alert.mockClear();
    const nextDay = new Date("2031-05-06T09:00:00Z");
    await expect(checkEmailRateAlerts(nextDay)).resolves.toBe(0);
    await addDeliveryCounts(prisma, { organisationId: orgB, counts: { complaints: 1 }, at: nextDay });
    await expect(checkEmailRateAlerts(nextDay)).resolves.toBe(2);
    expect(mocks.alert).toHaveBeenCalledWith(expect.objectContaining({ level: "error", source: "email", title: `Email complaint rate above 0.3% today for organisation /bounces-b-${suffix}`, context: expect.objectContaining({ sent: 1000, complaints: 4, rate: "0.4%", threshold: "0.3%" }) }));
  });

  it("counts a soft bounce and a complaint for the instance and the organisation", async () => {
    const at = new Date("2031-05-06T10:00:00Z");
    const day = new Date("2031-05-06T00:00:00Z");
    const before = await prisma.emailDeliveryDay.findFirst({ where: { day, organisationId: orgA }, select: { softBounces: true } });
    await recordSoftBounce({ emailKey: keyOf(address("count")), source: "SMTP", organisationId: orgA, at });
    const after = await prisma.emailDeliveryDay.findFirstOrThrow({ where: { day, organisationId: orgA }, select: { softBounces: true } });
    expect(after.softBounces).toBe((before?.softBounces ?? 0) + 1);
    expect(await prisma.emailDeliveryDay.count({ where: { day, organisationId: null } })).toBe(1);
  });
});

describe("personal data", () => {
  it("puts the verified address's suppressions in the personal export, never the key", async () => {
    const email = address("export");
    const user = await prisma.user.create({ data: { email, name: "Export", emailVerified: new Date() } });
    await recordComplaint({ emailKey: keyOf(email), organisationId: orgA, source: "PROVIDER_WEBHOOK" });
    const data = buildAccountDataExport((await loadAccountExportSource(user.id))!);
    expect(data.emailSuppressions).toEqual([{ reason: "COMPLAINT", organisation: `Bounces A ${suffix}`, since: expect.any(String), until: null }]);
    expect(JSON.stringify(data)).not.toContain(keyOf(email));
  });
});

describe("clean-up", () => {
  it("removes soft bounces after seven days, ended soft-bounce suppressions and old daily counts, and keeps the rest", async () => {
    const key = keyOf(address("purge"));
    const old = new Date(PURGE_NOW.getTime() - 8 * 86_400_000);
    await recordSoftBounce({ emailKey: key, source: "SMTP", organisationId: orgA, at: old });
    await recordSoftBounce({ emailKey: key, source: "SMTP", organisationId: orgA, at: new Date(old.getTime() + 1000) });
    await recordSoftBounce({ emailKey: key, source: "SMTP", organisationId: orgA, at: new Date(old.getTime() + 2000) });
    await recordHardBounce(prisma, { emailKey: key, source: "SMTP" });
    const recent = await prisma.emailSoftBounce.create({ data: { emailKey: key, occurredAt: new Date(PURGE_NOW.getTime() - 86_400_000) } });

    await purgeExpiredBounceRecords(PURGE_NOW);

    expect(await prisma.emailSoftBounce.findMany({ where: { emailKey: key }, select: { id: true } })).toEqual([{ id: recent.id }]);
    expect(await prisma.emailSuppression.findMany({ where: { emailKey: key }, select: { reason: true } })).toEqual([{ reason: EmailSuppressionReason.HARD_BOUNCE }]);
    // Counts older than 90 days are gone (2031-05-05 is 119 days before), the rest kept.
    expect(await prisma.emailDeliveryDay.count({ where: { day: new Date("2031-05-05T00:00:00Z") } })).toBe(0);
  });
});
