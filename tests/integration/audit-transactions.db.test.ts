import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EventPrivacyType, EventStatus } from "@prisma/client";

const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/reauth", () => ({ hasRecentAuthentication: async () => true }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("@/lib/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/audit")>();
  return { ...actual, recordAuditEvent: vi.fn(actual.recordAuditEvent) };
});

import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/audit";
import { deleteOrganisation } from "@/app/actions/membership";
import { deleteEvent } from "@/app/actions/event";
import { reorderCrewMember } from "@/app/actions/crew";
import { addCrewMemberAsOrganiser } from "@/lib/core/crew";

/*
 * Audit records for organisation and event deletion are written in the same
 * (batch) transaction as the delete, so a failed delete leaves no false "deleted"
 * record; reordering the crew is audited like the other crew edits (audit
 * 2026-12, Y-78).
 */

const suffix = randomUUID().replace(/-/g, "");
let ownerId = "";
const orgIds: string[] = [];

async function organisation(label: string) {
  const org = await prisma.organisation.create({ data: { name: `Audit tx ${label}`, slug: `audit-tx-${label}-${suffix}` } });
  orgIds.push(org.id);
  await prisma.membership.create({ data: { userId: ownerId, organisationId: org.id, role: "OWNER" } });
  return org;
}

async function event(organisationId: string, label: string) {
  return prisma.event.create({
    data: {
      organisationId,
      title: `Audit tx ${label}`,
      slug: `audit-tx-${label}-${suffix}`,
      startDateTime: new Date("2035-01-01T10:00:00Z"),
      endDateTime: new Date("2035-01-01T12:00:00Z"),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true } },
    },
  });
}

/** The audit record for `action` was written in the same batch transaction as one delete. */
function auditedInTransaction(action: string, transaction: ReturnType<typeof vi.spyOn>) {
  const auditCall = vi.mocked(recordAuditEvent).mock.results.findIndex((_, index) => vi.mocked(recordAuditEvent).mock.calls[index]![0].action === action);
  expect(auditCall).toBeGreaterThanOrEqual(0);
  const auditPromise = vi.mocked(recordAuditEvent).mock.results[auditCall]!.value;
  const batch = transaction.mock.calls.find(([operations]) => Array.isArray(operations) && operations.includes(auditPromise));
  expect(batch?.[0]).toHaveLength(2);
}

describe.sequential("audit records written with their change", () => {
  beforeAll(async () => {
    const owner = await prisma.user.create({ data: { name: "Audit owner", email: `audit-tx-owner-${suffix}@example.test`, emailVerified: new Date() } });
    ownerId = owner.id;
    identity.id = ownerId;
  });

  afterAll(async () => {
    identity.id = "";
    await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.outboxMessage.deleteMany({ where: { payload: { path: ["to"], string_contains: suffix } } });
    await prisma.auditEvent.deleteMany({ where: { actorUserId: ownerId } });
    await prisma.user.deleteMany({ where: { id: ownerId } });
    await prisma.$disconnect();
  });

  it("deleting an organisation records ORGANISATION_DELETED in the same transaction", async () => {
    const org = await organisation("org");
    const transaction = vi.spyOn(prisma, "$transaction");
    await expect(deleteOrganisation({ organisationSlug: org.slug })).resolves.toEqual({ ok: true });
    await expect(prisma.organisation.count({ where: { id: org.id } })).resolves.toBe(0);
    await expect(prisma.auditEvent.count({ where: { action: "ORGANISATION_DELETED", targetId: org.id, organisationId: null } })).resolves.toBe(1);
    auditedInTransaction("ORGANISATION_DELETED", transaction);
    transaction.mockRestore();
  });

  it("deleting an event records EVENT_DELETED in the same transaction", async () => {
    const org = await organisation("event");
    const created = await event(org.id, "event");
    const transaction = vi.spyOn(prisma, "$transaction");
    await expect(deleteEvent({ organisationSlug: org.slug, eventId: created.id })).resolves.toEqual({ ok: true });
    await expect(prisma.event.count({ where: { id: created.id } })).resolves.toBe(0);
    await expect(prisma.auditEvent.count({ where: { action: "EVENT_DELETED", targetId: created.id, organisationId: org.id } })).resolves.toBe(1);
    auditedInTransaction("EVENT_DELETED", transaction);
    transaction.mockRestore();
  });

  it("reordering the crew is audited", async () => {
    const org = await organisation("crew");
    const created = await event(org.id, "crew");
    const ctx = { organisationId: org.id, eventId: created.id, actorUserId: ownerId };
    const first = await addCrewMemberAsOrganiser(ctx, { name: "First Crew", email: `audit-tx-crew1-${suffix}@example.test` });
    const second = await addCrewMemberAsOrganiser(ctx, { name: "Second Crew", email: `audit-tx-crew2-${suffix}@example.test` });
    expect(first.ok && second.ok).toBe(true);
    const memberId = second.ok ? second.data.id : "";
    await expect(reorderCrewMember({ organisationSlug: org.slug, eventId: created.id, memberId, direction: -1 })).resolves.toEqual({ ok: true });
    await expect(
      prisma.auditEvent.count({ where: { action: "EVENT_CREW_MEMBER_MOVED", organisationId: org.id, targetType: "EventCrewMember", targetId: memberId, actorUserId: ownerId } }),
    ).resolves.toBe(1);
  });
});
