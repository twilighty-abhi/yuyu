import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EventPrivacyType, EventStatus, RsvpStatus } from "@prisma/client";

/*
 * Offline check-in sync cost (Y-59): every item that needs a write counts
 * against the operator's `checkinUser` limit, and items already checked in
 * for their day are settled by one read instead of a transaction each.
 */
process.env.REDIS_URL = "";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => null) }));
vi.mock("@/lib/ticketCheckInEvents", () => ({ publishTicketCheckedIn: vi.fn() }));
const commits = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/lib/checkInMutations", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/checkInMutations")>();
  return {
    ...actual,
    commitCheckInProjection: (...args: Parameters<typeof actual.commitCheckInProjection>) => {
      commits.count += 1;
      return actual.commitCheckInProjection(...args);
    },
  };
});

import { prisma } from "@/lib/db";
import { eventCheckInDays } from "@/lib/checkInDays";
import { OFFLINE_SYNC_RATE_LIMITED, syncOfflineCheckInsForUser } from "@/lib/core/checkin";
import { isUserRateLimited } from "@/lib/actionRateLimit";

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `sync-cost-${suffix}`;
const now = new Date();
const ids = { org: "", flood: "", resend: "", plain: "", daily: "" };

async function guests(eventId: string, count: number) {
  const data = Array.from({ length: count }, (_, index) => {
    const email = `g${index}-${eventId}@example.test`;
    return { eventId, guestName: `Guest ${index}`, guestEmail: email, attendeeKey: `guest:${email}`, status: RsvpStatus.CONFIRMED };
  });
  await prisma.rSVP.createMany({ data });
  return (await prisma.rSVP.findMany({ where: { eventId }, select: { id: true }, orderBy: { id: "asc" } })).map((row) => row.id);
}

beforeAll(async () => {
  const flood = await prisma.user.create({ data: { email: `flood-${suffix}@example.test`, name: "Flood Desk", emailVerified: new Date() } });
  const resend = await prisma.user.create({ data: { email: `resend-${suffix}@example.test`, name: "Resend Desk", emailVerified: new Date() } });
  ids.flood = flood.id;
  ids.resend = resend.id;
  const org = await prisma.organisation.create({
    data: { name: "Sync cost", slug: orgSlug, memberships: { create: [{ userId: flood.id, role: "OWNER" }, { userId: resend.id, role: "ADMIN" }] } },
  });
  ids.org = org.id;
  const common = { organisationId: org.id, status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, timezone: "UTC", page: { create: { isPublished: true } } };
  ids.plain = (await prisma.event.create({ data: { ...common, title: "Big night", slug: `night-${suffix}`, startDateTime: new Date(now.getTime() - 60 * 60_000), endDateTime: new Date(now.getTime() + 60 * 60_000) } })).id;
  ids.daily = (await prisma.event.create({
    data: { ...common, title: "Fest", slug: `fest-${suffix}`, startDateTime: new Date(now.getTime() - 30 * 60 * 60_000), endDateTime: new Date(now.getTime() + 30 * 60 * 60_000), dailyCheckIn: true, checkInDayStartMinute: 0 },
  })).id;
});

afterAll(async () => {
  if (ids.org) await prisma.organisation.deleteMany({ where: { id: ids.org } });
  await prisma.user.deleteMany({ where: { id: { in: [ids.flood, ids.resend].filter(Boolean) } } });
  await prisma.$disconnect();
});

describe("offline sync cost", () => {
  it("charges the per-user check-in limit per item: one call can't write more than the minute's allowance", async () => {
    const rsvpIds = await guests(ids.plain, 400);
    const scannedAt = new Date(now.getTime() - 10 * 60_000).toISOString();
    commits.count = 0;
    const result = await syncOfflineCheckInsForUser(ids.flood, {
      organisationSlug: orgSlug,
      eventId: ids.plain,
      checkIns: rsvpIds.map((rsvpId, index) => ({ rsvpId, clientMutationId: `m-${index}-${suffix}`, checkedInAt: scannedAt })),
    });
    expect(result.ok).toBe(true);
    const data = result.ok ? result.data! : null;
    // checkinSync allows 300 writes a minute.
    expect(data!.syncedIds).toHaveLength(300);
    expect(commits.count).toBe(300);
    expect(data!.failed).toHaveLength(100);
    expect(new Set(data!.failed.map((item) => item.error))).toEqual(new Set([OFFLINE_SYNC_RATE_LIMITED]));
    expect(await prisma.rSVP.count({ where: { eventId: ids.plain, checkedInAt: { not: null } } })).toBe(300);
    // The sync allowance is used up: the next item stays queued without a
    // write, while the operator's live-scan limit (checkinUser) is untouched.
    commits.count = 0;
    const next = await syncOfflineCheckInsForUser(ids.flood, { organisationSlug: orgSlug, eventId: ids.plain, checkIns: [{ rsvpId: rsvpIds[399]!, clientMutationId: `again-${suffix}`, checkedInAt: scannedAt }] });
    expect(next).toMatchObject({ ok: true, data: { failed: [{ error: OFFLINE_SYNC_RATE_LIMITED }] } });
    expect(commits.count).toBe(0);
    expect(await isUserRateLimited("checkinUser", ids.flood)).toBe(false);
  });

  it("settles re-sent per-day items that are already on record with one read, not a transaction each", async () => {
    const rsvpIds = await guests(ids.daily, 50);
    const day = eventCheckInDays({ startDateTime: new Date(now.getTime() - 30 * 60 * 60_000), endDateTime: new Date(now.getTime() + 30 * 60 * 60_000), timezone: "UTC", checkInDayStartMinute: 0 })[0]!.date;
    const scannedAt = new Date(now.getTime() - 29 * 60 * 60_000).toISOString();
    const batch = (tag: string) => rsvpIds.map((rsvpId, index) => ({ rsvpId, clientMutationId: `${tag}-${index}-${suffix}`, checkedInAt: scannedAt, day }));
    const first = await syncOfflineCheckInsForUser(ids.resend, { organisationSlug: orgSlug, eventId: ids.daily, checkIns: batch("first") });
    expect(first.ok && first.data!.syncedIds).toHaveLength(50);
    commits.count = 0;
    const again = await syncOfflineCheckInsForUser(ids.resend, { organisationSlug: orgSlug, eventId: ids.daily, checkIns: batch("again") });
    expect(again.ok && again.data!.alreadyCheckedInIds).toHaveLength(50);
    expect(again.ok && again.data!.completedMutationIds).toHaveLength(50);
    expect(commits.count).toBe(0);
  });
});
