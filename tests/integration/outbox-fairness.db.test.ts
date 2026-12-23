import { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, OutboxStatus, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Outbox fairness and recipient checks (docs/DECISIONS.md, 2027-01-03):
 * delivery takes turns between organisations, a guest's own sign-up
 * confirmation waits behind the organisation's other transactional mail, a
 * flooded event's guest confirmations are spread over later hours, queued
 * mail never goes to an address the registration no longer has, and a claim
 * lost to another worker never uses the send budget.
 */

const mocks = vi.hoisted(() => ({ approval: vi.fn(), confirmation: vi.fn(), broadcast: vi.fn(), alert: vi.fn() }));
// Only the SMTP hand-off is replaced; queue selection, claims and the send budget are real.
vi.mock("@/lib/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email")>()),
  sendApprovalNotification: mocks.approval,
  sendRSVPConfirmation: mocks.confirmation,
  sendEventBroadcast: mocks.broadcast,
}));
vi.mock("@/lib/email/transporter", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email/transporter")>()),
  withPooledEmailTransport: async <T,>(fn: () => Promise<T>) => fn(),
}));
vi.mock("@/lib/opsAlerts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/opsAlerts")>()),
  reportOpsAlert: mocks.alert,
}));

import { prisma } from "@/lib/db";
import { drainOutbox } from "@/lib/outboxWorker";
import { resetLocalSendBudget } from "@/lib/email/sendRate";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { submitRsvpCore } from "@/lib/rsvpCore";
import { GUEST_CONFIRMATIONS_PER_EVENT_PER_HOUR, GUEST_CONFIRMATION_LATEST_BEFORE_START_MS, deliverOutboxBatchWithCount, enqueueEventBroadcastRecipients, enqueueRsvpConfirmation, enqueueRsvpStatusNotification } from "@/lib/outbox";
import { enqueueFeedbackCertificateMail } from "@/lib/feedbackCertificateMail";

const suffix = randomUUID().replaceAll("-", "").slice(0, 10);
const orgIds: string[] = [];
let floodOrgId = "";
let victimOrgId = "";
let eventId = "";

async function createOrgWithEvent(label: string, startDateTime = new Date("2035-01-01T10:00:00Z")) {
  const org = await prisma.organisation.create({ data: { name: `Outbox ${label}`, slug: `outbox-${label}-${suffix}` } });
  orgIds.push(org.id);
  const event = await prisma.event.create({
    data: { organisationId: org.id, title: `Event ${label}`, slug: `outbox-${label}-${suffix}`, startDateTime, endDateTime: new Date(startDateTime.getTime() + 2 * 3_600_000), timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, page: { create: { isPublished: true } } },
  });
  return { orgId: org.id, orgSlug: org.slug, eventId: event.id, eventSlug: event.slug };
}

/** `count` guests' own sign-ups (or organiser adds) registered on an event just now. */
async function bulkGuests(forEvent: string, count: number, guestSelfSignUp: boolean, label = "bulk") {
  await prisma.rSVP.createMany({
    data: Array.from({ length: count }, (_, i) => ({
      eventId: forEvent, guestEmail: `${label}-${i}-${suffix}@example.test`, guestName: "Bulk", attendeeKey: `guest:${label}-${i}-${suffix}@example.test`, status: RsvpStatus.CONFIRMED, guestSelfSignUp,
    })),
  });
}

async function guestRsvp(forEvent: string, label: string) {
  const email = `${label}-${suffix}@example.test`;
  return prisma.rSVP.create({
    data: { eventId: forEvent, guestEmail: email, guestName: "Guest Person", attendeeKey: `guest:${email}`, status: RsvpStatus.CONFIRMED },
    select: { id: true, checkInToken: true, guestEmail: true },
  });
}

beforeAll(async () => {
  await prisma.instanceSetting.deleteMany({ where: { id: INSTANCE_SETTINGS_ID } });
  floodOrgId = (await createOrgWithEvent("flood")).orgId;
  const victim = await createOrgWithEvent("victim");
  victimOrgId = victim.orgId;
  eventId = victim.eventId;
});

beforeEach(async () => {
  // Only this file's rows are due: the queue order is what is tested.
  await prisma.outboxMessage.deleteMany({ where: { status: { in: [OutboxStatus.PENDING, OutboxStatus.PROCESSING] } } });
  resetLocalSendBudget();
  vi.clearAllMocks();
});

afterAll(async () => {
  await prisma.outboxMessage.deleteMany({ where: { organisationId: { in: orgIds } } });
  await prisma.deliveryTurn.deleteMany({ where: { organisationId: { in: orgIds } } });
  await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
  await prisma.$disconnect();
});

describe("outbox fairness between organisations", () => {
  it("sends another organisation's transactional email in the next pass despite one organisation's backlog", async () => {
    const base = Date.now() - 10 * 60_000;
    await prisma.outboxMessage.createMany({
      data: Array.from({ length: 60 }, (_, i) => ({
        kind: "rsvp-status",
        payload: { to: `flood-${i}-${suffix}@example.test`, eventTitle: "Open event", approved: false },
        organisationId: floodOrgId,
        createdAt: new Date(base + i),
      })),
    });
    const victim = await prisma.outboxMessage.create({
      data: { kind: "rsvp-status", payload: { to: `victim-${suffix}@example.test`, eventTitle: "Another organisation's event", approved: false }, organisationId: victimOrgId },
    });
    const result = await drainOutbox({ perMinute: 20, counter: null, sleep: async () => undefined, budgetMs: 40_000 });
    expect(result).toEqual({ sent: 20, failed: 0 });
    await expect(prisma.outboxMessage.findUniqueOrThrow({ where: { id: victim.id } })).resolves.toMatchObject({ status: OutboxStatus.SENT });
  });

  it("records the organisation from the registration when queueing", async () => {
    const rsvp = await guestRsvp(eventId, "scope");
    const row = await enqueueRsvpConfirmation(prisma, { to: rsvp.guestEmail!, eventTitle: "Event", status: RsvpStatus.CONFIRMED, checkInToken: rsvp.checkInToken });
    expect(row.organisationId).toBe(victimOrgId);
    const broadcast = await prisma.eventBroadcast.create({ data: { eventId, statuses: [RsvpStatus.CONFIRMED], subject: "Hi", body: "<p>Hello</p>", recipientCount: 1 } });
    await enqueueEventBroadcastRecipients(prisma, [{ to: rsvp.guestEmail!, broadcastId: broadcast.id, rsvpId: rsvp.id }]);
    await expect(prisma.outboxMessage.findFirstOrThrow({ where: { kind: "event-broadcast", payload: { path: ["broadcastId"], equals: broadcast.id } } })).resolves.toMatchObject({ organisationId: victimOrgId });
  });

  it("sends an organiser's notice before an older guest sign-up confirmation of the same organisation", async () => {
    const guest = await guestRsvp(eventId, "guest-tier");
    const confirmation = await enqueueRsvpConfirmation(prisma, { to: guest.guestEmail!, eventTitle: "Event", status: RsvpStatus.CONFIRMED, checkInToken: guest.checkInToken, guestInitiated: true });
    await prisma.outboxMessage.update({ where: { id: confirmation.id }, data: { createdAt: new Date(Date.now() - 60_000) } });
    const approved = await guestRsvp(eventId, "approved");
    const notice = await enqueueRsvpStatusNotification(prisma, { to: approved.guestEmail!, eventTitle: "Event", approved: true, checkInToken: approved.checkInToken });
    await deliverOutboxBatchWithCount(1);
    await expect(prisma.outboxMessage.findUnique({ where: { id: notice.id } })).resolves.toBeNull();
    await expect(prisma.outboxMessage.findUniqueOrThrow({ where: { id: confirmation.id } })).resolves.toMatchObject({ status: OutboxStatus.PENDING });
    expect(mocks.confirmation).toHaveBeenCalledTimes(1);
    expect(mocks.confirmation.mock.calls[0]![0]).toMatchObject({ to: approved.guestEmail });
  });

  it("sends an organiser's notice before an older certificate link of the same organisation", async () => {
    const guest = await guestRsvp(eventId, "cert-tier");
    const link = await enqueueFeedbackCertificateMail(prisma, { to: guest.guestEmail!, responseId: "resp-cert-tier", rsvpId: guest.id });
    expect(link.organisationId).toBe(victimOrgId);
    await prisma.outboxMessage.update({ where: { id: link.id }, data: { createdAt: new Date(Date.now() - 60_000) } });
    const approved = await guestRsvp(eventId, "approved-cert");
    const notice = await enqueueRsvpStatusNotification(prisma, { to: approved.guestEmail!, eventTitle: "Event", approved: true, checkInToken: approved.checkInToken });
    await deliverOutboxBatchWithCount(1);
    await expect(prisma.outboxMessage.findUnique({ where: { id: notice.id } })).resolves.toBeNull();
    await expect(prisma.outboxMessage.findUniqueOrThrow({ where: { id: link.id } })).resolves.toMatchObject({ status: OutboxStatus.PENDING });
    await prisma.outboxMessage.delete({ where: { id: link.id } });
  });

  it("spreads a flooded event's guest confirmations at the hourly pace, counting only guests' own sign-ups", async () => {
    const flooded = await createOrgWithEvent("flooded");
    // Organiser adds and imports never count towards the guest pace.
    await bulkGuests(flooded.eventId, GUEST_CONFIRMATIONS_PER_EVENT_PER_HOUR + 50, false, "added");
    const first = await guestRsvp(flooded.eventId, "first-guest");
    const before = Date.now();
    const notDeferred = await enqueueRsvpConfirmation(prisma, { to: first.guestEmail!, eventTitle: "Event", status: RsvpStatus.CONFIRMED, checkInToken: first.checkInToken, guestInitiated: true });
    expect(notDeferred.availableAt.getTime()).toBeLessThan(before + 5_000);
    expect(mocks.alert).not.toHaveBeenCalled();

    await bulkGuests(flooded.eventId, GUEST_CONFIRMATIONS_PER_EVENT_PER_HOUR + 29, true);
    const extra = await guestRsvp(flooded.eventId, "over-cap");
    // The 30th guest over the line waits 30/300 of an hour (6 minutes), not a whole hour.
    const deferred = await enqueueRsvpConfirmation(prisma, { to: extra.guestEmail!, eventTitle: "Event", status: RsvpStatus.CONFIRMED, checkInToken: extra.checkInToken, guestInitiated: true });
    expect(deferred.availableAt.getTime()).toBeGreaterThanOrEqual(before + 5 * 60_000);
    expect(deferred.availableAt.getTime()).toBeLessThan(Date.now() + 7 * 60_000);
    expect(mocks.alert).toHaveBeenCalledWith(expect.objectContaining({ level: "warning", source: "email" }));
    // An organiser-added or account registration is never deferred.
    const organiser = await enqueueRsvpConfirmation(prisma, { to: extra.guestEmail!, eventTitle: "Event", status: RsvpStatus.CONFIRMED, checkInToken: extra.checkInToken });
    expect(organiser.availableAt.getTime()).toBeLessThan(before + 60_000);
  });

  it("never holds a guest confirmation past shortly before the event starts", async () => {
    const start = new Date(Date.now() + 2 * 3_600_000);
    const soon = await createOrgWithEvent("soon", start);
    // 600 over the line would mean two hours of waiting.
    await bulkGuests(soon.eventId, GUEST_CONFIRMATIONS_PER_EVENT_PER_HOUR + 600, true);
    const late = await guestRsvp(soon.eventId, "late");
    const row = await enqueueRsvpConfirmation(prisma, { to: late.guestEmail!, eventTitle: "Event", status: RsvpStatus.CONFIRMED, checkInToken: late.checkInToken, guestInitiated: true });
    expect(row.availableAt.getTime()).toBeLessThanOrEqual(start.getTime() - GUEST_CONFIRMATION_LATEST_BEFORE_START_MS);
    expect(row.availableAt.getTime()).toBeGreaterThan(Date.now() + 60 * 60_000);
  });

  it("marks a guest's own sign-up and tells the form when its email is spread out", async () => {
    const busy = await createOrgWithEvent("busy");
    await bulkGuests(busy.eventId, GUEST_CONFIRMATIONS_PER_EVENT_PER_HOUR + 20, true);
    const email = `form-guest-${suffix}@example.test`;
    const result = await submitRsvpCore({ orgSlug: busy.orgSlug, eventSlug: busy.eventSlug, guestEmail: email, name: "Form Guest", answers: {} }, { userId: null });
    expect(result).toMatchObject({ ok: true, data: { emailDelayed: true } });
    await expect(prisma.rSVP.findFirstOrThrow({ where: { eventId: busy.eventId, guestEmail: email } })).resolves.toMatchObject({ guestSelfSignUp: true });
    const quiet = await createOrgWithEvent("quiet");
    const calm = await submitRsvpCore({ orgSlug: quiet.orgSlug, eventSlug: quiet.eventSlug, guestEmail: email, name: "Form Guest", answers: {} }, { userId: null });
    expect(calm.ok && calm.data?.emailDelayed).toBeFalsy();
  });

  it("reaches every organisation within a few batches when more organisations than one batch have mail due", async () => {
    // 25 organisations with older backlogs, then one more with a single notice.
    const busy: string[] = [];
    for (let i = 0; i < 25; i += 1) busy.push((await createOrgWithEvent(`many-${i}`)).orgId);
    const base = Date.now() - 30 * 60_000;
    await prisma.outboxMessage.createMany({
      data: busy.flatMap((organisationId, i) => Array.from({ length: 4 }, (_, n) => ({
        kind: "rsvp-status", organisationId, createdAt: new Date(base + i * 10 + n),
        payload: { to: `many-${i}-${n}-${suffix}@example.test`, eventTitle: "Busy event", approved: false },
      }))),
    });
    const late = await createOrgWithEvent("late-org");
    const notice = await prisma.outboxMessage.create({ data: { kind: "rsvp-status", organisationId: late.orgId, payload: { to: `late-${suffix}@example.test`, eventTitle: "Event", approved: false } } });
    await deliverOutboxBatchWithCount(20);
    await deliverOutboxBatchWithCount(20);
    await expect(prisma.outboxMessage.findUniqueOrThrow({ where: { id: notice.id } })).resolves.toMatchObject({ status: OutboxStatus.SENT });
    // Two batches of 20 reached 26 organisations: each at most once before anyone went twice.
    const served = await prisma.outboxMessage.groupBy({ by: ["organisationId"], where: { organisationId: { in: busy }, status: OutboxStatus.SENT }, _count: true });
    expect(served.length).toBe(25);
  });
});

describe("queued mail and a corrected address", () => {
  it("drops a queued broadcast and ticket confirmation after the organiser corrects the guest's email", async () => {
    const rsvp = await guestRsvp(eventId, "typo");
    const broadcast = await prisma.eventBroadcast.create({ data: { eventId, statuses: [RsvpStatus.CONFIRMED], subject: "Doors open", body: "<p>See you {{ticketLink}}</p>", recipientCount: 1 } });
    await enqueueEventBroadcastRecipients(prisma, [{ to: rsvp.guestEmail!, broadcastId: broadcast.id, rsvpId: rsvp.id }]);
    await enqueueRsvpConfirmation(prisma, { to: rsvp.guestEmail!, eventTitle: "Event", status: RsvpStatus.CONFIRMED, checkInToken: rsvp.checkInToken });
    await prisma.rSVP.update({ where: { id: rsvp.id }, data: { guestEmail: `corrected-${suffix}@example.test`, attendeeKey: `guest:corrected-${suffix}@example.test` } });

    const result = await deliverOutboxBatchWithCount(10);
    expect(result).toMatchObject({ sent: 0, due: 2 });
    expect(mocks.broadcast).not.toHaveBeenCalled();
    expect(mocks.confirmation).not.toHaveBeenCalled();
    await expect(prisma.outboxMessage.count({ where: { organisationId: victimOrgId, status: { not: OutboxStatus.SENT } } })).resolves.toBe(0);
  });

  it("still sends to the address the registration has, whatever its case", async () => {
    const rsvp = await guestRsvp(eventId, "case");
    await enqueueRsvpConfirmation(prisma, { to: rsvp.guestEmail!.toUpperCase(), eventTitle: "Event", status: RsvpStatus.CONFIRMED, checkInToken: rsvp.checkInToken });
    await expect(deliverOutboxBatchWithCount(10)).resolves.toMatchObject({ sent: 1 });
    expect(mocks.confirmation).toHaveBeenCalledTimes(1);
  });
});

describe("send budget and claims", () => {
  it("uses no send budget for a message another worker claimed first", async () => {
    const message = await prisma.outboxMessage.create({ data: { kind: "rsvp-status", payload: { to: `race-${suffix}@example.test`, eventTitle: "Event", approved: false }, organisationId: victimOrgId } });
    let reserved = 0;
    const reserve = async () => {
      reserved += 1;
      await new Promise((resolve) => setTimeout(resolve, 200));
      return true;
    };
    const results = await Promise.all([deliverOutboxBatchWithCount(5, { reserve }), deliverOutboxBatchWithCount(5, { reserve })]);
    expect(results.reduce((sum, result) => sum + result.sent, 0)).toBe(1);
    expect(reserved).toBe(1);
    await expect(prisma.outboxMessage.findUniqueOrThrow({ where: { id: message.id } })).resolves.toMatchObject({ status: OutboxStatus.SENT, attempts: 1 });
  });

  it("hands a claimed message back unchanged when the minute's allowance is spent", async () => {
    const message = await prisma.outboxMessage.create({ data: { kind: "rsvp-status", payload: { to: `budget-${suffix}@example.test`, eventTitle: "Event", approved: false }, organisationId: victimOrgId, attempts: 2 } });
    await expect(deliverOutboxBatchWithCount(5, { reserve: async () => false })).resolves.toMatchObject({ sent: 0, failed: 0, stopped: "budget" });
    await expect(prisma.outboxMessage.findUniqueOrThrow({ where: { id: message.id } })).resolves.toMatchObject({ status: OutboxStatus.PENDING, attempts: 2, lockedAt: null });
    expect(mocks.approval).not.toHaveBeenCalled();
  });
});
