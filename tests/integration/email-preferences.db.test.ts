import { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, MembershipRole, Prisma, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Email preferences on real PostgreSQL (docs/EMAIL_PREFERENCES.md): one row
 * per scope under concurrency (including the organisation-wide scope, whose
 * NULL event id needs its own partial unique index), the CHECKs, cascades,
 * tenant boundaries of the one-click route, and enforcement by the outbox
 * worker at delivery time.
 */

// The rate limiter counts in this process (a shared Redis would outlive the run).
process.env.REDIS_URL = "";
// Email keys and links need these; CI sets both, a local run may not.
process.env.MFA_ENCRYPTION_KEY ||= Buffer.alloc(32, 21).toString("base64");
process.env.NEXT_PUBLIC_BASE_URL ||= "https://events.example.test";

const mocks = vi.hoisted(() => ({ broadcast: vi.fn(), rsvp: vi.fn() }));
// Only the SMTP hand-off is replaced; claims, preferences and counts are real.
vi.mock("@/lib/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email")>()),
  sendEventBroadcast: mocks.broadcast,
  sendRSVPConfirmation: mocks.rsvp,
}));
vi.mock("@/lib/opsAlerts", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/opsAlerts")>()), reportOpsAlert: vi.fn() }));
// Organiser sends (broadcasts, attendance questions) run for real, without
// rate limits, cache revalidation or the background delivery loop.
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: () => undefined }));

import { prisma } from "@/lib/db";
import { POST } from "@/app/api/email/unsubscribe/route";
import { optOutOfEmail, resubscribeToEmail, unsubscribeWithToken } from "@/lib/core/emailPreferences";
import { emailKey } from "@/lib/email/emailKey";
import { deliveryPreference, isOptedOut, optedOutAddresses } from "@/lib/email/preferences";
import { createUnsubscribeToken, readUnsubscribeToken, type UnsubscribeScope } from "@/lib/email/unsubscribeToken";
import { deliverOutboxBatchWithCount, enqueueEventBroadcastRecipients, enqueueRsvpConfirmation } from "@/lib/outbox";
import { buildAccountDataExport, loadAccountExportSource } from "@/lib/accountDataExport";
import { clearOutboxQueue } from "../helpers/queues";
import { sendEventBroadcastForUser } from "@/lib/core/broadcasts";
import { previewAttendanceCheckSendForUser, remindAttendanceChecksForUser, sendAttendanceChecksForUser } from "@/lib/core/attendanceCheck";

const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const address = (label: string) => `${label}-${suffix}@example.test`;
let orgA = "";
let orgB = "";
let eventA1 = "";
let eventA2 = "";
let eventB1 = "";

async function createEvent(organisationId: string, slug: string) {
  return (await prisma.event.create({
    data: { organisationId, title: `Event ${slug}`, slug: `${slug}-${suffix}`, startDateTime: new Date("2035-01-01T10:00:00Z"), endDateTime: new Date("2035-01-01T12:00:00Z"), timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, page: { create: { isPublished: true } } },
  })).id;
}

const scope = (email: string, overrides: Partial<UnsubscribeScope> = {}): UnsubscribeScope => ({ emailKey: emailKey(email), organisationId: orgA, eventId: eventA1, category: "event_messages", ...overrides });

function postToken(token: string) {
  return POST(new Request(`https://events.example.test/api/email/unsubscribe?token=${encodeURIComponent(token)}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "198.51.100.4" },
    body: "List-Unsubscribe=One-Click",
  }));
}

async function rowsFor(email: string) {
  return prisma.emailPreference.findMany({ where: { emailKey: emailKey(email) }, select: { organisationId: true, eventId: true, category: true } });
}

async function drain() {
  for (let pass = 0; pass < 20; pass += 1) {
    if ((await deliverOutboxBatchWithCount(20)).due === 0) return;
  }
  throw new Error("queue did not drain");
}

beforeAll(async () => {
  orgA = (await prisma.organisation.create({ data: { name: `Prefs A ${suffix}`, slug: `prefs-a-${suffix}` } })).id;
  orgB = (await prisma.organisation.create({ data: { name: `Prefs B ${suffix}`, slug: `prefs-b-${suffix}` } })).id;
  eventA1 = await createEvent(orgA, "a1");
  eventA2 = await createEvent(orgA, "a2");
  eventB1 = await createEvent(orgB, "b1");
});

beforeEach(async () => {
  await prisma.emailPreference.deleteMany({ where: { organisationId: { in: [orgA, orgB] } } });
  vi.clearAllMocks();
  mocks.broadcast.mockResolvedValue(undefined);
  mocks.rsvp.mockResolvedValue(undefined);
});

afterAll(async () => {
  await prisma.outboxMessage.deleteMany({ where: { organisationId: { in: [orgA, orgB] } } });
  await prisma.organisation.deleteMany({ where: { id: { in: [orgA, orgB] } } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `-${suffix}@example.test` } } });
  await prisma.$disconnect();
});

describe("storing opt-outs", () => {
  it("keeps one row per scope, also when the same opt-out arrives many times at once", async () => {
    const email = address("race");
    await Promise.all(Array.from({ length: 12 }, () => optOutOfEmail(scope(email))));
    await Promise.all(Array.from({ length: 12 }, () => optOutOfEmail(scope(email, { eventId: null }))));
    await optOutOfEmail(scope(email));
    expect(await rowsFor(email)).toHaveLength(2);
    expect(await rowsFor(email)).toEqual(expect.arrayContaining([
      { organisationId: orgA, eventId: eventA1, category: "event_messages" },
      { organisationId: orgA, eventId: null, category: "event_messages" },
    ]));
  });

  it("refuses rows the application never writes", async () => {
    const key = emailKey(address("check"));
    const insert = (category: string, eventId: string | null, emailKeyValue = key) =>
      prisma.$executeRaw`INSERT INTO "EmailPreference" ("id", "emailKey", "organisationId", "eventId", "category") VALUES (${randomUUID()}, ${emailKeyValue}, ${orgA}, ${eventId}, ${category})`;
    await expect(insert("essential", null)).rejects.toThrow(/EmailPreference_known_category/);
    await expect(insert("org_announcements", eventA1)).rejects.toThrow(/EmailPreference_announcements_organisation_wide/);
    await expect(insert("event_messages", null, "guest@example.test")).rejects.toThrow(/EmailPreference_email_key_shape/);
    await insert("event_messages", null);
    await expect(insert("event_messages", null)).rejects.toThrow(/unique|23505/i);
  });

  it("records nothing for an event of another organisation", async () => {
    const email = address("cross");
    await optOutOfEmail(scope(email, { eventId: eventB1 }));
    expect(await rowsFor(email)).toEqual([]);
  });

  it("goes with the event or organisation it is about", async () => {
    const email = address("cascade");
    const temporary = await createEvent(orgB, "temporary");
    await optOutOfEmail(scope(email, { organisationId: orgB, eventId: temporary }));
    await optOutOfEmail(scope(email, { organisationId: orgB, eventId: null }));
    await prisma.event.delete({ where: { id: temporary } });
    expect(await rowsFor(email)).toEqual([{ organisationId: orgB, eventId: null, category: "event_messages" }]);
  });

  it("resubscribes exactly the scope asked for", async () => {
    const email = address("resub");
    await optOutOfEmail(scope(email));
    await optOutOfEmail(scope(email, { eventId: null }));
    await resubscribeToEmail(scope(email));
    expect(await rowsFor(email)).toEqual([{ organisationId: orgA, eventId: null, category: "event_messages" }]);
    await resubscribeToEmail(scope(email, { eventId: null }));
    expect(await rowsFor(email)).toEqual([]);
  });
});

describe("reading opt-outs", () => {
  it("applies an organisation-wide opt-out to every event of that organisation only", async () => {
    const email = address("orgwide");
    await optOutOfEmail(scope(email, { eventId: null }));
    expect(await isOptedOut(prisma, scope(email))).toBe(true);
    expect(await isOptedOut(prisma, scope(email, { eventId: eventA2 }))).toBe(true);
    expect(await isOptedOut(prisma, scope(email, { organisationId: orgB, eventId: eventB1 }))).toBe(false);
    expect(await isOptedOut(prisma, scope(email, { category: "org_announcements", eventId: null }))).toBe(false);
  });

  it("applies an event opt-out to that event only", async () => {
    const email = address("oneevent");
    await optOutOfEmail(scope(email));
    expect(await isOptedOut(prisma, scope(email))).toBe(true);
    expect(await isOptedOut(prisma, scope(email, { eventId: eventA2 }))).toBe(false);
    expect(await isOptedOut(prisma, scope(email, { eventId: null }))).toBe(false);
  });

  it("finds opted-out guests among addresses however they are typed", async () => {
    const out = address("listed-out");
    await optOutOfEmail(scope(out));
    const found = await optedOutAddresses(prisma, { organisationId: orgA, eventId: eventA1, category: "event_messages", addresses: [out.toUpperCase(), address("listed-in")] });
    expect([...found]).toEqual([out]);
    expect((await optedOutAddresses(prisma, { organisationId: orgA, eventId: eventA2, category: "event_messages", addresses: [out] })).size).toBe(0);
  });

  it("decides delivery per kind: essential mail is never checked", async () => {
    const email = address("delivery");
    await optOutOfEmail(scope(email, { eventId: null }));
    expect(await deliveryPreference({ kind: "event-broadcast", to: email, organisationId: orgA, eventId: eventA1 })).toEqual({ optedOut: true, unsubscribe: null });
    expect(await deliveryPreference({ kind: "rsvp-confirmation", to: email, organisationId: orgA, eventId: eventA1 })).toEqual({ optedOut: false, unsubscribe: null });
    const other = await deliveryPreference({ kind: "attendance-check", to: email, organisationId: orgB, eventId: eventB1 });
    expect(other.optedOut).toBe(false);
    expect(other.unsubscribe?.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
  });
});

describe("POST /api/email/unsubscribe on real data", () => {
  it("opts the token's recipient out of the token's event, idempotently, with one answer", async () => {
    const email = address("oneclick");
    const token = createUnsubscribeToken(scope(email));
    const first = await postToken(token);
    const again = await postToken(token);
    expect(first.status).toBe(200);
    expect(await first.text()).toBe(await again.text());
    expect(await rowsFor(email)).toEqual([{ organisationId: orgA, eventId: eventA1, category: "event_messages" }]);
  });

  it("answers the same for a valid token whose event is gone, and records nothing", async () => {
    const email = address("gone");
    const temporary = await createEvent(orgA, "gone");
    const token = createUnsubscribeToken(scope(email, { eventId: temporary }));
    await prisma.event.delete({ where: { id: temporary } });
    const response = await postToken(token);
    expect(response.status).toBe(200);
    expect(await rowsFor(email)).toEqual([]);
  });

  it("never crosses organisations: a scope naming another organisation's event records nothing", async () => {
    const email = address("tenant");
    expect((await postToken(createUnsubscribeToken(scope(email, { eventId: eventB1 })))).status).toBe(200);
    expect(await rowsFor(email)).toEqual([]);
  });

  it("refuses an altered token or one from another instance, and changes nothing", async () => {
    const email = address("forged");
    const token = createUnsubscribeToken(scope(email));
    const altered = token.slice(0, -2) + (token.endsWith("AA") ? "BB" : "AA");
    expect((await postToken(altered)).status).toBe(400);
    const original = process.env.MFA_ENCRYPTION_KEY;
    process.env.MFA_ENCRYPTION_KEY = Buffer.alloc(32, 99).toString("base64");
    const foreign = createUnsubscribeToken({ ...scope(email), emailKey: emailKey(email) });
    process.env.MFA_ENCRYPTION_KEY = original;
    expect(readUnsubscribeToken(foreign)).toBeNull();
    expect((await postToken(foreign)).status).toBe(400);
    expect(await unsubscribeWithToken("u1.not-a-real-token-at-all-but-long-enough-xxxxxxxx")).toEqual({ ok: false });
    expect(await rowsFor(email)).toEqual([]);
  });
});

describe("enforcement in the outbox worker", () => {
  async function guest(eventId: string, label: string) {
    const email = address(label);
    return prisma.rSVP.create({ data: { eventId, guestEmail: email, guestName: label, attendeeKey: `guest:${email}`, status: RsvpStatus.CONFIRMED }, select: { id: true, guestEmail: true, checkInToken: true } });
  }

  it("drops opted-out recipients of a queued broadcast at delivery and counts them as skipped", async () => {
    await clearOutboxQueue();
    const eventOut = await guest(eventA1, "bc-event-out");
    const orgOut = await guest(eventA1, "bc-org-out");
    const stays = await guest(eventA1, "bc-stays");
    const broadcast = await prisma.eventBroadcast.create({ data: { eventId: eventA1, statuses: [RsvpStatus.CONFIRMED], subject: "Doors", body: "<p>Hi</p>", recipientCount: 3, deliveredCount: 0, failedCount: 0, skippedCount: 0 } });
    await enqueueEventBroadcastRecipients(prisma, [eventOut, orgOut, stays].map((rsvp) => ({ to: rsvp.guestEmail!, broadcastId: broadcast.id, rsvpId: rsvp.id })));
    // Opted out after the broadcast was queued: enforcement is at delivery.
    expect((await postToken(createUnsubscribeToken(scope(eventOut.guestEmail!)))).status).toBe(200);
    await optOutOfEmail(scope(orgOut.guestEmail!.toUpperCase(), { eventId: null }));

    await drain();

    expect(mocks.broadcast).toHaveBeenCalledTimes(1);
    const sent = mocks.broadcast.mock.calls[0]![0] as { to: string; unsubscribe: { oneClickUrl: string; headers: Record<string, string> } };
    expect(sent.to).toBe(stays.guestEmail);
    const token = new URL(sent.unsubscribe.oneClickUrl).searchParams.get("token");
    expect(readUnsubscribeToken(token)).toMatchObject({ emailKey: emailKey(stays.guestEmail!), organisationId: orgA, eventId: eventA1, category: "event_messages" });
    expect(sent.unsubscribe.headers["List-Unsubscribe"]).toBe(`<${sent.unsubscribe.oneClickUrl}>`);
    expect(await prisma.eventBroadcast.findUniqueOrThrow({ where: { id: broadcast.id }, select: { deliveredCount: true, skippedCount: true, failedCount: true } })).toEqual({ deliveredCount: 1, skippedCount: 2, failedCount: 0 });
  });

  it("still sends essential mail to someone who opted out", async () => {
    await clearOutboxQueue();
    const rsvp = await guest(eventA2, "essential");
    await optOutOfEmail(scope(rsvp.guestEmail!, { eventId: null }));
    await enqueueRsvpConfirmation(prisma, { to: rsvp.guestEmail!, eventTitle: "Event a2", status: RsvpStatus.CONFIRMED, checkInToken: rsvp.checkInToken });
    await drain();
    expect(mocks.rsvp).toHaveBeenCalledTimes(1);
    expect(mocks.rsvp.mock.calls[0]![0]).not.toHaveProperty("unsubscribe");
  });
});

describe("organiser sends and opt-outs", () => {
  let ownerId = "";
  let orgSlug = "";

  beforeAll(async () => {
    ownerId = (await prisma.user.create({ data: { email: address("owner"), name: "Owner", emailVerified: new Date() } })).id;
    await prisma.membership.create({ data: { userId: ownerId, organisationId: orgA, role: MembershipRole.OWNER } });
    orgSlug = (await prisma.organisation.findUniqueOrThrow({ where: { id: orgA }, select: { slug: true } })).slug;
  });

  async function guestOf(eventId: string, label: string) {
    const email = address(label);
    return prisma.rSVP.create({ data: { eventId, guestEmail: email, guestName: label, attendeeKey: `guest:${email}`, status: RsvpStatus.CONFIRMED }, select: { id: true, guestEmail: true } });
  }

  it("delivers a broadcast marked as an essential notice to everyone, without unsubscribe links, and audits the mark", async () => {
    await clearOutboxQueue();
    const eventId = await createEvent(orgA, "notice");
    const optedOut = await guestOf(eventId, "notice-out");
    const stays = await guestOf(eventId, "notice-stays");
    await optOutOfEmail(scope(optedOut.guestEmail!, { eventId: null }));
    const input = { organisationSlug: orgSlug, eventId, statuses: [RsvpStatus.CONFIRMED], attendance: "ANY", subject: "Cancelled", body: "<p>The event is cancelled.</p>", design: "classic", idempotencyKey: `notice${suffix}` };

    const sent = await sendEventBroadcastForUser(ownerId, { ...input, essentialNotice: true });
    expect(sent).toMatchObject({ ok: true, data: { recipientCount: 2 } });
    const broadcastId = sent.ok ? sent.data!.broadcastId : "";
    expect(await prisma.eventBroadcast.findUniqueOrThrow({ where: { id: broadcastId }, select: { essentialNotice: true } })).toEqual({ essentialNotice: true });
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "EVENT_BROADCAST_QUEUED", targetId: broadcastId }, select: { metadata: true } });
    expect(audit.metadata).toMatchObject({ essentialNotice: true, recipientCount: 2 });
    // The same press of Send without the mark is a different message.
    await expect(sendEventBroadcastForUser(ownerId, input)).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/different message/) });

    await drain();
    expect(mocks.broadcast.mock.calls.map(([params]) => (params as { to: string }).to).sort()).toEqual([optedOut.guestEmail, stays.guestEmail].sort());
    for (const [params] of mocks.broadcast.mock.calls) expect((params as { unsubscribe: unknown }).unsubscribe).toBeNull();
    expect(await prisma.eventBroadcast.findUniqueOrThrow({ where: { id: broadcastId }, select: { deliveredCount: true, skippedCount: true } })).toEqual({ deliveredCount: 2, skippedCount: 0 });
  });

  it("keeps an unmarked broadcast an event message", async () => {
    await clearOutboxQueue();
    const eventId = await createEvent(orgA, "plain");
    const optedOut = await guestOf(eventId, "plain-out");
    await guestOf(eventId, "plain-stays");
    await optOutOfEmail(scope(optedOut.guestEmail!, { eventId }));
    const sent = await sendEventBroadcastForUser(ownerId, { organisationSlug: orgSlug, eventId, statuses: [RsvpStatus.CONFIRMED], attendance: "ANY", subject: "Doors", body: "<p>Doors at 9.</p>", design: "classic" });
    const broadcastId = sent.ok ? sent.data!.broadcastId : "";
    expect(await prisma.eventBroadcast.findUniqueOrThrow({ where: { id: broadcastId }, select: { essentialNotice: true } })).toEqual({ essentialNotice: false });
    await drain();
    expect(mocks.broadcast).toHaveBeenCalledTimes(1);
    expect(await prisma.eventBroadcast.findUniqueOrThrow({ where: { id: broadcastId }, select: { deliveredCount: true, skippedCount: true } })).toEqual({ deliveredCount: 1, skippedCount: 1 });
  });

  it("does not ask or remind guests who opted out of the event, and says how many were left out", async () => {
    await clearOutboxQueue();
    const eventId = await createEvent(orgA, "attend");
    const optedOut = await guestOf(eventId, "attend-out");
    const asked = await guestOf(eventId, "attend-asked");
    await optOutOfEmail(scope(optedOut.guestEmail!.toUpperCase(), { eventId }));
    const ref = { organisationSlug: orgSlug, eventId };

    await expect(previewAttendanceCheckSendForUser(ownerId, ref)).resolves.toMatchObject({ ok: true, data: { count: 1, unsubscribed: 1 } });
    await expect(sendAttendanceChecksForUser(ownerId, ref)).resolves.toEqual({ ok: true, data: { queued: 1, skipped: 1 } });
    expect(await prisma.attendanceCheck.findMany({ where: { eventId }, select: { rsvpId: true } })).toEqual([{ rsvpId: asked.id }]);
    // Nobody left to ask but the guest who opted out.
    await expect(sendAttendanceChecksForUser(ownerId, ref)).resolves.toEqual({ ok: false, error: "Everyone left to ask has unsubscribed from this event's emails." });

    // The asked guest opts out of the whole organisation, then is due a reminder.
    await optOutOfEmail(scope(asked.guestEmail!, { eventId: null }));
    await prisma.attendanceCheck.updateMany({ where: { eventId }, data: { sentAt: new Date(Date.now() - 2 * 86_400_000) } });
    const queuedBefore = await prisma.outboxMessage.count({ where: { kind: "attendance-check", organisationId: orgA } });
    await expect(remindAttendanceChecksForUser(ownerId, ref)).resolves.toEqual({ ok: false, error: "Everyone due a reminder has unsubscribed from this event's emails." });
    expect(await prisma.outboxMessage.count({ where: { kind: "attendance-check", organisationId: orgA } })).toBe(queuedBefore);
  });
});

describe("the personal data export", () => {
  it("lists the opt-outs of the account's verified address, and nothing for an unverified one", async () => {
    const verified = await prisma.user.create({ data: { email: address("export-verified"), emailVerified: new Date() } });
    const unverified = await prisma.user.create({ data: { email: address("export-unverified"), emailVerified: null } });
    await optOutOfEmail(scope(verified.email!));
    await optOutOfEmail(scope(unverified.email!, { eventId: null }));

    const exported = buildAccountDataExport((await loadAccountExportSource(verified.id))!);
    expect(exported.emailPreferences).toEqual([{ organisation: `Prefs A ${suffix}`, event: "Event a1", category: "event_messages", optedOutAt: expect.any(String) }]);
    expect(JSON.stringify(exported)).not.toContain(emailKey(verified.email!));
    expect(buildAccountDataExport((await loadAccountExportSource(unverified.id))!).emailPreferences).toEqual([]);
  });
});

// Keep the Prisma error type referenced so a schema rename is caught here too.
void Prisma.PrismaClientKnownRequestError;
