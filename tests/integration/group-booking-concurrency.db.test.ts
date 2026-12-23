import { randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/*
 * A burst of group bookings on a small connection pool (docs/CONFIGURATION.md,
 * `connection_limit`): bookings queue on the events' row locks while holding
 * pool connections. Each must end in a booking or a friendly refusal ("try
 * again"), never a thrown Prisma error (HTTP 500), and capacity must hold.
 */

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/db", async () => {
  const { PrismaClient } = await import("@prisma/client");
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set("connection_limit", "5");
  return { prisma: new PrismaClient({ datasourceUrl: url.toString(), log: [] }) };
});

import { prisma } from "@/lib/db";
import { flushWebhookEmits } from "@/lib/webhooks/emit";
import { bookGroupPasses } from "@/lib/core/groupPasses";
import { REGISTRATION_BUSY_MESSAGE } from "@/lib/transactionBusy";

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `burst-${suffix}`;
const startedAt = new Date();
let organisationId = "";

describe("group booking burst on a small pool", () => {
  beforeAll(async () => {
    organisationId = (await prisma.organisation.create({ data: { name: `Burst ${suffix}`, slug: orgSlug } })).id;
  });

  afterAll(async () => {
    await flushWebhookEmits();
    if (organisationId) {
      await prisma.rSVP.deleteMany({ where: { event: { organisationId } } });
      await prisma.organisation.delete({ where: { id: organisationId } });
    }
    await prisma.outboxMessage.deleteMany({ where: { createdAt: { gte: startedAt } } });
    await prisma.$disconnect();
  });

  it("60 parallel bookings each get a booking or a friendly refusal, and capacity holds", async () => {
    const group = await prisma.eventGroup.create({
      data: { organisationId, title: "Burst fest", slug: "burst-fest", startDateTime: new Date(Date.now() - 3_600_000), endDateTime: new Date(Date.now() + 2 * 86_400_000), timezone: "UTC", isPublished: true, allowChildren: true, maxChildrenPerRegistration: 3 },
    });
    const events = [];
    for (const [index, capacity] of [[0, 120], [1, 30]] as const) {
      const start = new Date(Date.now() + 3_600_000);
      events.push(await prisma.event.create({
        data: { organisationId, title: `Burst ${index}`, slug: `burst-${index}-${suffix}`, startDateTime: start, endDateTime: new Date(start.getTime() + 6 * 3_600_000), timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, capacity, eventGroupId: group.id, groupRole: index === 0 ? EventGroupRole.MAIN_ENTRY : EventGroupRole.ACTIVITY, page: { create: { isPublished: true } } },
        select: { id: true, capacity: true },
      }));
    }
    const eventIds = events.map((event) => event.id);
    const outcomes = await Promise.all(Array.from({ length: 60 }, (_, index) =>
      bookGroupPasses(
        { orgSlug, groupSlug: group.slug, contactName: "Burst Contact", contactEmail: `burst-${index}-${suffix}@example.test`, bookingAnswers: {}, guardianConsent: true, people: [{ name: "Burst A", eventIds, answers: {} }, { name: "Burst B", eventIds, answers: {} }] },
        { userId: null },
      ).then((result) => ({ thrown: false as const, result }), (error: unknown) => ({ thrown: true as const, error: String((error as Error)?.message ?? error).slice(0, 160) })),
    ));
    const thrown = outcomes.filter((outcome) => outcome.thrown);
    expect(thrown).toEqual([]);
    for (const outcome of outcomes) {
      if (outcome.thrown || outcome.result.ok) continue;
      // A refusal is "busy, try again" or "not enough places for both of you".
      expect(outcome.result.error === REGISTRATION_BUSY_MESSAGE || outcome.result.error.includes("left at")).toBe(true);
    }
    for (const event of events) {
      expect(await prisma.rSVP.count({ where: { eventId: event.id, status: RsvpStatus.CONFIRMED } })).toBeLessThanOrEqual(event.capacity!);
    }
  }, 120_000);
});
