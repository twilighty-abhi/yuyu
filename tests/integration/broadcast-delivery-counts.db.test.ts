import { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, MembershipRole, OutboxStatus, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Per-broadcast delivery counts on real PostgreSQL (docs/FEATURES.md,
 * "Emails"): every queued recipient ends up in exactly one of delivered,
 * failed or skipped, counted in the transaction that finishes its outbox row,
 * whatever the number of concurrent workers, retries, lost claims or
 * super-admin requeues. Also the Emails tab loader that joins the counts with
 * the visits from the broadcast's tagged links.
 */

const mocks = vi.hoisted(() => ({ broadcast: vi.fn(), alert: vi.fn() }));
// Only the SMTP hand-off is replaced; claims, finishes and counts are real.
vi.mock("@/lib/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email")>()),
  sendEventBroadcast: mocks.broadcast,
}));
vi.mock("@/lib/opsAlerts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/opsAlerts")>()),
  reportOpsAlert: mocks.alert,
}));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: () => undefined }));

import { prisma } from "@/lib/db";
import { deliverOutboxBatchWithCount, enqueueEventBroadcastRecipients, requeueFailedOutboxMessages } from "@/lib/outbox";
import { sendEventBroadcastForUser } from "@/lib/core/broadcasts";
import { loadBroadcastReach } from "@/lib/eventDashboard/emailReach";
import { broadcastCampaign } from "@/lib/broadcastLinks";
import { clearOutboxQueue } from "../helpers/queues";

const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const orgSlug = `bcast-counts-${suffix}`;
let organisationId = "";
let ownerId = "";
let eventId = "";

const SMTP_REJECTED = Object.assign(new Error("550 mailbox unavailable"), { code: "EENVELOPE", responseCode: 550 });

async function guests(count: number, label: string) {
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    const email = `${label}-${i}-${suffix}@example.test`;
    rows.push(await prisma.rSVP.create({ data: { eventId, guestEmail: email, guestName: `Guest ${i}`, attendeeKey: `guest:${email}`, status: RsvpStatus.CONFIRMED }, select: { id: true, guestEmail: true } }));
  }
  return rows;
}

/** A tracked broadcast (counts start at 0) queued for these registrations. */
async function queueBroadcast(recipients: { id: string; guestEmail: string | null }[], tracked = true) {
  const broadcast = await prisma.eventBroadcast.create({
    data: {
      eventId,
      statuses: [RsvpStatus.CONFIRMED],
      subject: "Doors open",
      body: '<p><a href="{{eventUrl}}">Event</a> {{ticketLink}}</p>',
      recipientCount: recipients.length,
      ...(tracked ? { deliveredCount: 0, failedCount: 0, skippedCount: 0 } : {}),
    },
  });
  await enqueueEventBroadcastRecipients(prisma, recipients.map((rsvp) => ({ to: rsvp.guestEmail!, broadcastId: broadcast.id, rsvpId: rsvp.id })));
  return broadcast.id;
}

async function counts(broadcastId: string) {
  return prisma.eventBroadcast.findUniqueOrThrow({ where: { id: broadcastId }, select: { recipientCount: true, deliveredCount: true, failedCount: true, skippedCount: true } });
}

/** Messages of one broadcast still in the outbox, by status. */
async function rows(broadcastId: string) {
  return prisma.outboxMessage.findMany({ where: { kind: "event-broadcast", payload: { path: ["broadcastId"], equals: broadcastId } }, select: { id: true, status: true, attempts: true } });
}

/** Runs passes until nothing is due. */
async function drain(workers = 1) {
  for (let pass = 0; pass < 50; pass += 1) {
    const results = await Promise.all(Array.from({ length: workers }, () => deliverOutboxBatchWithCount(7)));
    if (results.every((result) => result.due === 0)) return;
  }
  throw new Error("queue did not drain");
}

function messageIdOf(call: unknown[]): string {
  const id = /<yuyu-(.+)@outbox\.invalid>/.exec((call[0] as { messageId: string }).messageId)?.[1];
  if (!id) throw new Error("no message id");
  return id;
}

beforeAll(async () => {
  const owner = await prisma.user.create({ data: { email: `bcast-counts-owner-${suffix}@example.test`, name: "Owner", emailVerified: new Date() } });
  ownerId = owner.id;
  const org = await prisma.organisation.create({ data: { name: `Broadcast counts ${suffix}`, slug: orgSlug } });
  organisationId = org.id;
  await prisma.membership.create({ data: { userId: ownerId, organisationId, role: MembershipRole.OWNER } });
  eventId = (await prisma.event.create({
    data: { organisationId, title: "Counts", slug: `bcast-counts-${suffix}`, startDateTime: new Date("2035-01-01T10:00:00Z"), endDateTime: new Date("2035-01-01T12:00:00Z"), timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, page: { create: { isPublished: true } } },
  })).id;
});

beforeEach(async () => {
  await clearOutboxQueue();
  vi.clearAllMocks();
  mocks.broadcast.mockResolvedValue(undefined);
});

afterAll(async () => {
  if (organisationId) await prisma.outboxMessage.deleteMany({ where: { organisationId } });
  await prisma.organisation.deleteMany({ where: { id: organisationId } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `-${suffix}@example.test` } } });
  await prisma.$disconnect();
});

describe("broadcast delivery counts", () => {
  it("starts a new broadcast's counts at 0 when it is sent from the composer", async () => {
    await guests(2, "composer");
    const sent = await sendEventBroadcastForUser(ownerId, { organisationSlug: orgSlug, eventId, statuses: [RsvpStatus.CONFIRMED], attendance: "ANY", subject: "Hello", body: "<p>Hi</p>", design: "classic" });
    expect(sent.ok).toBe(true);
    const id = sent.ok ? sent.data!.broadcastId : "";
    await expect(counts(id)).resolves.toMatchObject({ deliveredCount: 0, failedCount: 0, skippedCount: 0 });
    await prisma.outboxMessage.deleteMany({ where: { kind: "event-broadcast", payload: { path: ["broadcastId"], equals: id } } });
  });

  it("counts each recipient exactly once with four workers draining at the same time", async () => {
    const recipients = await guests(40, "concurrent");
    const id = await queueBroadcast(recipients);
    await drain(4);
    expect(mocks.broadcast).toHaveBeenCalledTimes(40);
    expect(new Set(mocks.broadcast.mock.calls.map(messageIdOf)).size).toBe(40);
    await expect(counts(id)).resolves.toEqual({ recipientCount: 40, deliveredCount: 40, failedCount: 0, skippedCount: 0 });
    expect((await rows(id)).every((row) => row.status === OutboxStatus.SENT)).toBe(true);
  });

  it("counts recipients dropped as no longer eligible as skipped", async () => {
    const recipients = await guests(5, "ineligible");
    const id = await queueBroadcast(recipients);
    await prisma.rSVP.update({ where: { id: recipients[0]!.id }, data: { status: RsvpStatus.REJECTED } });
    await prisma.rSVP.update({ where: { id: recipients[1]!.id }, data: { guestEmail: `changed-${suffix}@example.test` } });
    await prisma.rSVP.delete({ where: { id: recipients[2]!.id } });
    await drain(2);
    expect(mocks.broadcast).toHaveBeenCalledTimes(2);
    await expect(counts(id)).resolves.toEqual({ recipientCount: 5, deliveredCount: 2, failedCount: 0, skippedCount: 3 });
    expect(await rows(id)).toHaveLength(2);
  });

  it("counts nothing for a retry, then counts the retry's outcome once", async () => {
    const recipients = await guests(3, "retry");
    const id = await queueBroadcast(recipients);
    const failing = `retry-0-${suffix}@example.test`;
    mocks.broadcast.mockImplementation(async (input: { to: string }) => {
      if (input.to === failing) throw Object.assign(new Error("451 try later"), { code: "EENVELOPE", responseCode: 451 });
    });
    await drain();
    await expect(counts(id)).resolves.toMatchObject({ deliveredCount: 2, failedCount: 0, skippedCount: 0 });
    const waiting = (await rows(id)).find((row) => row.status === OutboxStatus.PENDING);
    expect(waiting?.attempts).toBe(1);

    // Its retry time comes and it goes through.
    mocks.broadcast.mockResolvedValue(undefined);
    await prisma.outboxMessage.update({ where: { id: waiting!.id }, data: { availableAt: new Date(Date.now() - 1_000) } });
    await drain();
    await expect(counts(id)).resolves.toEqual({ recipientCount: 3, deliveredCount: 3, failedCount: 0, skippedCount: 0 });
  });

  it("counts a permanent failure once, and a super-admin requeue takes it back out before the retry is counted", async () => {
    const recipients = await guests(2, "permanent");
    const id = await queueBroadcast(recipients);
    const failing = `permanent-0-${suffix}@example.test`;
    mocks.broadcast.mockImplementation(async (input: { to: string }) => {
      if (input.to === failing) throw SMTP_REJECTED;
    });
    // The last of eight attempts.
    await prisma.outboxMessage.updateMany({ where: { kind: "event-broadcast", payload: { path: ["to"], equals: failing } }, data: { attempts: 7 } });
    await drain();
    await expect(counts(id)).resolves.toMatchObject({ deliveredCount: 1, failedCount: 1, skippedCount: 0 });

    // Requeueing twice at once (two operators) takes the failure out only once.
    const before = Date.now();
    const since = new Date(Date.now() - 60 * 60_000);
    const requeued = await Promise.all([requeueFailedOutboxMessages(since), requeueFailedOutboxMessages(since)]);
    expect(requeued.reduce((sum, n) => sum + n, 0)).toBeGreaterThanOrEqual(1);
    await expect(counts(id)).resolves.toMatchObject({ deliveredCount: 1, failedCount: 0 });
    // Due now (stored as UTC whatever the session time zone), a fresh retry budget, no lock or error.
    const back = await prisma.outboxMessage.findFirstOrThrow({ where: { kind: "event-broadcast", payload: { path: ["to"], equals: failing } } });
    expect(back).toMatchObject({ status: OutboxStatus.PENDING, attempts: 0, lockedAt: null, lastError: null });
    expect(back.availableAt.getTime()).toBeGreaterThanOrEqual(before - 1_000);
    expect(back.availableAt.getTime()).toBeLessThanOrEqual(Date.now() + 1_000);

    mocks.broadcast.mockResolvedValue(undefined);
    await drain();
    await expect(counts(id)).resolves.toEqual({ recipientCount: 2, deliveredCount: 2, failedCount: 0, skippedCount: 0 });
  });

  it("counts nothing for a worker whose claim was taken over while it was sending", async () => {
    const recipients = await guests(1, "takeover");
    const id = await queueBroadcast(recipients);
    // While this worker sends, stale-claim recovery hands the message to another worker.
    mocks.broadcast.mockImplementationOnce(async (input: { messageId: string }) => {
      const messageId = messageIdOf([input]);
      await prisma.outboxMessage.update({ where: { id: messageId }, data: { status: OutboxStatus.PENDING, lockedAt: null } });
    });
    await deliverOutboxBatchWithCount(5);
    await expect(counts(id)).resolves.toMatchObject({ deliveredCount: 0, failedCount: 0, skippedCount: 0 });
    // The other worker finishes it, and that is the one count.
    await drain();
    expect(mocks.broadcast).toHaveBeenCalledTimes(2);
    await expect(counts(id)).resolves.toEqual({ recipientCount: 1, deliveredCount: 1, failedCount: 0, skippedCount: 0 });
  });

  it("leaves a broadcast sent before counting began untracked", async () => {
    const recipients = await guests(2, "untracked");
    const id = await queueBroadcast(recipients, false);
    await drain();
    expect(mocks.broadcast).toHaveBeenCalledTimes(2);
    await expect(counts(id)).resolves.toEqual({ recipientCount: 2, deliveredCount: null, failedCount: null, skippedCount: null });
  });

  it("refuses partly tracked or negative counts", async () => {
    await expect(prisma.eventBroadcast.create({ data: { eventId, statuses: [RsvpStatus.CONFIRMED], subject: "x", body: "<p>x</p>", deliveredCount: 0 } })).rejects.toThrow(/EventBroadcast_delivery_counts_shape/);
    await expect(prisma.eventBroadcast.create({ data: { eventId, statuses: [RsvpStatus.CONFIRMED], subject: "x", body: "<p>x</p>", deliveredCount: -1, failedCount: 0, skippedCount: 0 } })).rejects.toThrow(/EventBroadcast_delivery_counts_shape/);
  });

  it("joins the counts, the queue and the visits from the broadcast's campaign for the Emails tab", async () => {
    const recipients = await guests(3, "reach");
    const id = await queueBroadcast(recipients);
    await deliverOutboxBatchWithCount(1);
    const day = new Date("2034-12-20T00:00:00Z");
    await prisma.eventTrafficSource.createMany({
      data: [
        { eventId, day, source: "yuyu", medium: "email", campaign: broadcastCampaign(id), views: 7, registrations: 2 },
        { eventId, day: new Date("2034-12-21T00:00:00Z"), source: "yuyu", medium: "email", campaign: broadcastCampaign(id), views: 3, registrations: 1 },
        // Not this broadcast: another campaign, and the same campaign under another source.
        { eventId, day, source: "yuyu", medium: "email", campaign: "b-someotherbroadcast", views: 50, registrations: 9 },
        { eventId, day, source: "newsletter", medium: "email", campaign: broadcastCampaign(id), views: 40, registrations: 8 },
      ],
    });
    const broadcast = await prisma.eventBroadcast.findUniqueOrThrow({ where: { id }, select: { id: true, createdAt: true, recipientCount: true, deliveredCount: true, failedCount: true, skippedCount: true } });
    const reach = await loadBroadcastReach(eventId, [broadcast]);
    expect(reach.get(id)).toEqual({ campaign: `b-${id}`, tracked: true, recipients: 3, delivered: 1, failed: 0, skipped: 0, bounced: 0, waiting: 2, visits: 10, registrations: 3 });
    // Another event never sees this event's visits.
    const otherEvent = await prisma.event.create({ data: { organisationId, title: "Other", slug: `bcast-counts-other-${suffix}`, startDateTime: new Date("2035-01-01T10:00:00Z"), endDateTime: new Date("2035-01-01T12:00:00Z"), timezone: "UTC" } });
    expect((await loadBroadcastReach(otherEvent.id, [broadcast])).get(id)).toMatchObject({ visits: 0, registrations: 0 });
  });
});
