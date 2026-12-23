import { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, MembershipRole, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/*
 * One broadcast per press of Send (docs/FEATURES.md, organiser emails): a
 * repeated submission with the same idempotency key (a double activation, a
 * retried mobile request) returns the first broadcast instead of queueing the
 * audience again. A large audience is queued in one transaction that may take
 * longer than Prisma's default 5 s.
 */

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
const limits = vi.hoisted(() => ({ broadcast: false }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async (bucket: string) => bucket === "broadcast" && limits.broadcast, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// Never let a test start the real delivery loop against the shared test database.
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: () => undefined }));

import { prisma } from "@/lib/db";
import { sendEventBroadcastForUser } from "@/lib/core/broadcasts";

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `bcast-idem-${suffix}`;
let organisationId = "";
let ownerId = "";
let eventId = "";
let largeEventId = "";

async function queuedFor(forEvent: string) {
  const broadcasts = await prisma.eventBroadcast.findMany({ where: { eventId: forEvent }, select: { id: true } });
  if (broadcasts.length === 0) return { broadcasts: 0, queued: 0 };
  const queued = await prisma.outboxMessage.count({ where: { kind: "event-broadcast", OR: broadcasts.map((b) => ({ payload: { path: ["broadcastId"], equals: b.id } })) } });
  return { broadcasts: broadcasts.length, queued };
}

beforeAll(async () => {
  const owner = await prisma.user.create({ data: { email: `bcast-idem-owner-${suffix}@example.test`, name: "Owner", emailVerified: new Date() } });
  ownerId = owner.id;
  const org = await prisma.organisation.create({ data: { name: `Broadcast idempotency ${suffix}`, slug: orgSlug } });
  organisationId = org.id;
  await prisma.membership.create({ data: { userId: ownerId, organisationId, role: MembershipRole.OWNER } });
  const eventData = { organisationId, startDateTime: new Date("2035-01-01T10:00:00Z"), endDateTime: new Date("2035-01-01T12:00:00Z"), timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC };
  eventId = (await prisma.event.create({ data: { ...eventData, title: "Small", slug: `bcast-idem-${suffix}` } })).id;
  largeEventId = (await prisma.event.create({ data: { ...eventData, title: "Large", slug: `bcast-idem-large-${suffix}` } })).id;
  for (let i = 0; i < 3; i += 1) {
    const email = `bcast-idem-guest${i}-${suffix}@example.test`;
    await prisma.rSVP.create({ data: { eventId, guestEmail: email, guestName: `Guest ${i}`, attendeeKey: `guest:${email}`, status: RsvpStatus.CONFIRMED } });
  }
});

// The large send queues 20,000 emails. Remove them in one indexed delete by
// organisation: a JSON-path delete per broadcast scanned the whole outbox
// table each time and, on a busy machine, ran past the hook's 10 s, leaving
// 20,000 due emails for the next files' outbox tests. The cascade from the
// organisation (20,000 registrations) is fixed work, so the hook gets room.
afterAll(async () => {
  if (organisationId) await prisma.outboxMessage.deleteMany({ where: { organisationId } });
  await prisma.organisation.deleteMany({ where: { id: organisationId } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `-${suffix}@example.test` } } });
  await prisma.$disconnect();
}, 60_000);

const input = (key?: string, forEvent = eventId) => ({
  organisationSlug: orgSlug, eventId: forEvent, statuses: [RsvpStatus.CONFIRMED], attendance: "ANY", subject: "Doors open at 9", body: "<p>See you there</p>", design: "classic",
  ...(key ? { idempotencyKey: key } : {}),
});

describe("broadcast send idempotency", () => {
  it("queues each recipient once for two concurrent submissions with the same key", async () => {
    const results = await Promise.all([sendEventBroadcastForUser(ownerId, input(`send${suffix}`)), sendEventBroadcastForUser(ownerId, input(`send${suffix}`))]);
    expect(results.every((result) => result.ok)).toBe(true);
    const ids = results.map((result) => (result.ok ? result.data?.broadcastId : null));
    expect(ids[0]).toBe(ids[1]);
    await expect(queuedFor(eventId)).resolves.toEqual({ broadcasts: 1, queued: 3 });
  });

  it("returns the first broadcast for a later retry with the same key", async () => {
    const retry = await sendEventBroadcastForUser(ownerId, input(`send${suffix}`));
    expect(retry).toMatchObject({ ok: true, data: { recipientCount: 3 } });
    await expect(queuedFor(eventId)).resolves.toEqual({ broadcasts: 1, queued: 3 });
  });

  it("returns the queued broadcast for a retry even when the sender has reached the broadcast limit", async () => {
    limits.broadcast = true;
    try {
      await expect(sendEventBroadcastForUser(ownerId, input(`send${suffix}`))).resolves.toMatchObject({ ok: true, data: { recipientCount: 3 } });
      await expect(sendEventBroadcastForUser(ownerId, input(`fresh${suffix}`))).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/^Too many emails/) });
    } finally {
      limits.broadcast = false;
    }
    await expect(queuedFor(eventId)).resolves.toEqual({ broadcasts: 1, queued: 3 });
  });

  it("refuses a reused key with a different message instead of reporting it as sent", async () => {
    const changed = { ...input(`send${suffix}`), subject: "Doors open at 10" };
    await expect(sendEventBroadcastForUser(ownerId, changed)).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/different message/) });
    await expect(sendEventBroadcastForUser(ownerId, { ...input(`send${suffix}`), statuses: [RsvpStatus.CONFIRMED, RsvpStatus.WAITLISTED] })).resolves.toMatchObject({ ok: false });
    await expect(queuedFor(eventId)).resolves.toEqual({ broadcasts: 1, queued: 3 });
  });

  it("sends again for a new key, and every time without a key", async () => {
    await expect(sendEventBroadcastForUser(ownerId, input(`again${suffix}`))).resolves.toMatchObject({ ok: true });
    await expect(sendEventBroadcastForUser(ownerId, input())).resolves.toMatchObject({ ok: true });
    await expect(queuedFor(eventId)).resolves.toEqual({ broadcasts: 3, queued: 9 });
  });

  it("refuses a malformed key", async () => {
    await expect(sendEventBroadcastForUser(ownerId, input("short"))).resolves.toMatchObject({ ok: false });
    await expect(sendEventBroadcastForUser(ownerId, input("has spaces in it"))).resolves.toMatchObject({ ok: false });
  });

  it("queues a 20,000-recipient audience in one send", async () => {
    await prisma.rSVP.createMany({
      data: Array.from({ length: 20_000 }, (_, i) => ({ eventId: largeEventId, guestEmail: `bulk-${i}-${suffix}@example.test`, guestName: "Bulk", attendeeKey: `guest:bulk-${i}-${suffix}@example.test`, status: RsvpStatus.CONFIRMED })),
    });
    const result = await sendEventBroadcastForUser(ownerId, input(`large${suffix}`, largeEventId));
    expect(result).toMatchObject({ ok: true, data: { recipientCount: 20_000 } });
    await expect(queuedFor(largeEventId)).resolves.toEqual({ broadcasts: 1, queued: 20_000 });
  }, 120_000);
});
