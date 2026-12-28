import { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, OutboxStatus, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Outbox fairness and recipient checks (docs/DECISIONS.md, 2027-01-03 and
 * 2026-12-28): account mail and other mail alternate while both wait,
 * delivery takes turns between owners and between one owner's
 * organisations, a guest's own sign-up
 * confirmation waits behind the organisation's other transactional mail, a
 * flooded event's guest confirmations are spread over later hours, queued
 * mail never goes to an address the registration no longer has, and a claim
 * lost to another worker never uses the send budget.
 */

const mocks = vi.hoisted(() => ({ approval: vi.fn(), confirmation: vi.fn(), broadcast: vi.fn(), alert: vi.fn(), reset: vi.fn() }));
// Only the SMTP hand-off is replaced; queue selection, claims and the send budget are real.
vi.mock("@/lib/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email")>()),
  sendApprovalNotification: mocks.approval,
  sendRSVPConfirmation: mocks.confirmation,
  sendEventBroadcast: mocks.broadcast,
}));
vi.mock("@/lib/email/passwordReset", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email/passwordReset")>()),
  sendPasswordResetEmail: mocks.reset,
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
import { clearOutboxQueue } from "../helpers/queues";

const suffix = randomUUID().replaceAll("-", "").slice(0, 10);
const orgIds: string[] = [];
const userIds: string[] = [];
let floodOrgId = "";
let victimOrgId = "";
let eventId = "";

async function createOwner(label: string) {
  const user = await prisma.user.create({ data: { email: `owner-${label}-${suffix}@example.test`, name: "Owner" } });
  userIds.push(user.id);
  return user.id;
}

/** An organisation with its own new owner, unless `ownerId` names an existing account. */
async function createOrgWithEvent(label: string, startDateTime = new Date("2035-01-01T10:00:00Z"), ownerId?: string) {
  const org = await prisma.organisation.create({
    data: { name: `Outbox ${label}`, slug: `outbox-${label}-${suffix}`, memberships: { create: { userId: ownerId ?? (await createOwner(label)), role: "OWNER" } } },
  });
  orgIds.push(org.id);
  const event = await prisma.event.create({
    data: { organisationId: org.id, title: `Event ${label}`, slug: `outbox-${label}-${suffix}`, startDateTime, endDateTime: new Date(startDateTime.getTime() + 2 * 3_600_000), timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, page: { create: { isPublished: true } } },
  });
  return { orgId: org.id, orgSlug: org.slug, eventId: event.id, eventSlug: event.slug };
}

/** `count` organiser notices of one organisation, oldest first, all older than `base`. */
async function queueNotices(organisationId: string, count: number, label: string, base = Date.now() - 10 * 60_000) {
  await prisma.outboxMessage.createMany({
    data: Array.from({ length: count }, (_, i) => ({
      kind: "rsvp-status", organisationId, createdAt: new Date(base + i),
      payload: { to: `${label}-${i}-${suffix}@example.test`, eventTitle: "Event", approved: false },
    })),
  });
}

/** `count` password reset emails, oldest first. Sent ones are deleted (they carry a link), so what is left tells how many went. */
async function queueResets(count: number, base = Date.now() - 10 * 60_000) {
  await prisma.outboxMessage.createMany({
    data: Array.from({ length: count }, (_, i) => ({
      kind: "password-reset", createdAt: new Date(base + i),
      payload: { to: `reset-${i}-${suffix}@example.test`, resetUrl: `https://events.example.test/reset-password/${suffix}${i}`, expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
    })),
  });
}

const sentFor = (organisationId: string) => prisma.outboxMessage.count({ where: { organisationId, status: OutboxStatus.SENT } });
const resetsWaiting = () => prisma.outboxMessage.count({ where: { kind: "password-reset", status: OutboxStatus.PENDING } });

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
  await clearOutboxQueue();
  resetLocalSendBudget();
  vi.clearAllMocks();
});

afterAll(async () => {
  await prisma.outboxMessage.deleteMany({ where: { organisationId: { in: orgIds } } });
  await prisma.deliveryTurn.deleteMany({ where: { organisationId: { in: orgIds } } });
  await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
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

describe("outbox share between account mail and other mail", () => {
  it("gives account mail half of a batch, not all of it, while other mail waits", async () => {
    await queueResets(40);
    await queueNotices(victimOrgId, 30, "share-victim");
    const before = await sentFor(victimOrgId);
    await expect(deliverOutboxBatchWithCount(20)).resolves.toMatchObject({ sent: 20, due: 20 });
    await expect(resetsWaiting()).resolves.toBe(30);
    await expect(sentFor(victimOrgId)).resolves.toBe(before + 10);
    expect(mocks.reset).toHaveBeenCalledTimes(10);
  });

  it("alternates across passes that each send a single email", async () => {
    await queueResets(10);
    await queueNotices(victimOrgId, 10, "single-victim");
    const before = await sentFor(victimOrgId);
    for (let pass = 0; pass < 6; pass += 1) {
      let allowed = 1;
      await deliverOutboxBatchWithCount(20, { reserve: async () => allowed-- > 0 });
    }
    await expect(resetsWaiting()).resolves.toBe(7);
    await expect(sentFor(victimOrgId)).resolves.toBe(before + 3);
    // Account mail went first.
    expect(mocks.reset.mock.invocationCallOrder[0]!).toBeLessThan(mocks.approval.mock.invocationCallOrder[0]!);
  });

  it("sends a password reset with the first or second email of a batch despite a backlog of other mail", async () => {
    await queueNotices(victimOrgId, 60, "backlog-victim");
    await deliverOutboxBatchWithCount(20);
    await queueResets(1, Date.now());
    let allowed = 2;
    await deliverOutboxBatchWithCount(20, { reserve: async () => allowed-- > 0 });
    await expect(resetsWaiting()).resolves.toBe(0);
  });

  it("lets either class use the whole batch when the other has nothing due", async () => {
    await queueResets(30);
    await expect(deliverOutboxBatchWithCount(20)).resolves.toMatchObject({ sent: 20 });
    await expect(resetsWaiting()).resolves.toBe(10);
    await clearOutboxQueue();
    await queueNotices(victimOrgId, 30, "alone-victim");
    const before = await sentFor(victimOrgId);
    await deliverOutboxBatchWithCount(20);
    await expect(sentFor(victimOrgId)).resolves.toBe(before + 20);
  });
});

describe("outbox share between owners", () => {
  it("gives many organisations of one owner the share of one organisation", async () => {
    const ownerId = await createOwner("many-orgs");
    const owned: string[] = [];
    for (let i = 0; i < 12; i += 1) owned.push((await createOrgWithEvent(`owned-${i}`, undefined, ownerId)).orgId);
    // The owner's mail is older than the other organisation's.
    for (const [i, organisationId] of owned.entries()) await queueNotices(organisationId, 5, `owned-${i}`, Date.now() - 30 * 60_000 + i * 10);
    const other = await createOrgWithEvent("one-org");
    await queueNotices(other.orgId, 30, "one-org");
    await deliverOutboxBatchWithCount(20);
    await expect(sentFor(other.orgId)).resolves.toBe(10);
    // Inside the owner's share, the organisations take turns: ten of the twelve got one email each.
    const served = await prisma.outboxMessage.groupBy({ by: ["organisationId"], where: { organisationId: { in: owned }, status: OutboxStatus.SENT }, _count: true });
    expect(served.length).toBe(10);
    expect(served.every((row) => row._count === 1)).toBe(true);
    // The next batch reaches the two organisations still waiting before any goes twice.
    await deliverOutboxBatchWithCount(4);
    const after = await prisma.outboxMessage.groupBy({ by: ["organisationId"], where: { organisationId: { in: owned }, status: OutboxStatus.SENT }, _count: true });
    expect(after.length).toBe(12);
  });

  it("counts the first owner, so adding a second owner does not split the share", async () => {
    const ownerId = await createOwner("first-owner");
    const a = await createOrgWithEvent("co-a", undefined, ownerId);
    const b = await createOrgWithEvent("co-b", undefined, ownerId);
    const secondOwnerId = await createOwner("second-owner");
    await prisma.membership.create({ data: { organisationId: b.orgId, userId: secondOwnerId, role: "OWNER", createdAt: new Date(Date.now() + 60_000) } });
    await queueNotices(a.orgId, 20, "co-a", Date.now() - 30 * 60_000);
    await queueNotices(b.orgId, 20, "co-b", Date.now() - 30 * 60_000);
    const other = await createOrgWithEvent("co-other");
    await queueNotices(other.orgId, 20, "co-other");
    await deliverOutboxBatchWithCount(20);
    await expect(sentFor(other.orgId)).resolves.toBe(10);
    await expect(sentFor(a.orgId)).resolves.toBe(5);
    await expect(sentFor(b.orgId)).resolves.toBe(5);

    // The second owner's own organisation is not counted as served because the shared one was:
    // never served and oldest, it goes ahead of other never-served owners.
    await clearOutboxQueue();
    const own = await createOrgWithEvent("co-second-own", undefined, secondOwnerId);
    await queueNotices(own.orgId, 1, "co-second-own", Date.now() - 30 * 60_000);
    for (let i = 0; i < 4; i += 1) await queueNotices((await createOrgWithEvent(`co-new-${i}`)).orgId, 1, `co-new-${i}`);
    await deliverOutboxBatchWithCount(2);
    await expect(sentFor(own.orgId)).resolves.toBe(1);
  });

  it("ranks an owner by the last time any of their organisations was served, also one with nothing due now", async () => {
    const ownerId = await createOwner("moved");
    const a = await createOrgWithEvent("moved-a", undefined, ownerId);
    const b = await createOrgWithEvent("moved-b", undefined, ownerId);
    // A is served and has nothing left.
    await queueNotices(a.orgId, 1, "moved-a");
    await deliverOutboxBatchWithCount(5);
    await expect(sentFor(a.orgId)).resolves.toBe(1);
    // The owner's mail is now only in B, which was never served, and is the oldest waiting.
    await queueNotices(b.orgId, 1, "moved-b", Date.now() - 30 * 60_000);
    const fresh: string[] = [];
    for (let i = 0; i < 6; i += 1) fresh.push((await createOrgWithEvent(`moved-new-${i}`)).orgId);
    for (const [i, organisationId] of fresh.entries()) await queueNotices(organisationId, 1, `moved-new-${i}`);
    // Fewer sends than waiting owners: the owner already served waits behind those never served.
    await deliverOutboxBatchWithCount(3);
    await expect(sentFor(b.orgId)).resolves.toBe(0);
    await expect(prisma.outboxMessage.count({ where: { organisationId: { in: fresh }, status: OutboxStatus.SENT } })).resolves.toBe(3);
    await deliverOutboxBatchWithCount(4);
    await expect(sentFor(b.orgId)).resolves.toBe(1);
  });

  it("sends a single organisation's mail in its usual order: organiser notices, guest confirmations, then bulk", async () => {
    const solo = await createOrgWithEvent("solo");
    const base = Date.now() - 20 * 60_000;
    const broadcast = await prisma.eventBroadcast.create({ data: { eventId: solo.eventId, statuses: [RsvpStatus.CONFIRMED], subject: "Hi", body: "<p>Hello</p>", recipientCount: 5 } });
    await prisma.outboxMessage.createMany({
      data: Array.from({ length: 5 }, (_, i) => ({ kind: "event-broadcast", organisationId: solo.orgId, createdAt: new Date(base + i), payload: { to: `solo-bulk-${i}-${suffix}@example.test`, broadcastId: broadcast.id, rsvpId: `missing-${i}` } })),
    });
    await prisma.outboxMessage.createMany({
      data: Array.from({ length: 5 }, (_, i) => ({ kind: "registration-sign-in", organisationId: solo.orgId, createdAt: new Date(base + 100 + i), payload: { to: `solo-guest-${i}-${suffix}@example.test`, eventTitle: "Event", eventPath: `/${solo.orgSlug}/${solo.eventSlug}` } })),
    });
    await queueNotices(solo.orgId, 25, "solo", base + 200);
    await expect(deliverOutboxBatchWithCount(20, { reserve: async () => true })).resolves.toMatchObject({ due: 20 });
    // The whole batch is the organisation's 20 oldest notices; nothing else was touched.
    const left = await prisma.outboxMessage.findMany({ where: { organisationId: solo.orgId, status: OutboxStatus.PENDING }, orderBy: { createdAt: "asc" }, select: { kind: true, payload: true } });
    expect(left.map((row) => row.kind)).toEqual([...Array<string>(5).fill("event-broadcast"), ...Array<string>(5).fill("registration-sign-in"), ...Array<string>(5).fill("rsvp-status")]);
    expect((left.at(-5)!.payload as { to: string }).to).toBe(`solo-20-${suffix}@example.test`);
  });

  it("keeps mail of organisations that no longer exist to one share", async () => {
    const gone = Array.from({ length: 8 }, (_, i) => `gone-${i}-${suffix}`);
    orgIds.push(...gone);
    for (const [i, organisationId] of gone.entries()) await queueNotices(organisationId, 5, `gone-${i}`, Date.now() - 30 * 60_000 + i * 10);
    const other = await createOrgWithEvent("still-here");
    await queueNotices(other.orgId, 30, "still-here");
    await deliverOutboxBatchWithCount(20);
    await expect(sentFor(other.orgId)).resolves.toBe(10);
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
