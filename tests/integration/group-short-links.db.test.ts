import { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, MembershipRole } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ id: "" }));
const forcedCodes = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// Lets a test hand out a chosen code first (to force a clash with an event's code).
vi.mock("@/lib/shortLink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/shortLink")>();
  return { ...actual, generateShortCode: () => forcedCodes.shift() ?? actual.generateShortCode() };
});

import { prisma } from "@/lib/db";
import { isShortCodeShape } from "@/lib/shortLink";
import { resolveShortCode, resolveShortLinkTarget } from "@/lib/shortLinkResolve";
import { createEventGroupShortLink, createEventShortLink, regenerateEventGroupShortLink } from "@/app/actions/shortLink";

const suffix = randomUUID().replace(/-/g, "");
const GROUP_ACTIONS = ["EVENT_GROUP_SHORT_LINK_CREATED", "EVENT_GROUP_SHORT_LINK_REGENERATED"];

let orgAId = "";
let orgASlug = "";
let orgBId = "";
let orgBSlug = "";
let ownerId = "";
let adminId = "";
let memberId = "";
let ownerBId = "";
const userIds: string[] = [];
let counter = 0;

async function makeGroup(organisationId: string, isPublished = true) {
  counter += 1;
  return prisma.eventGroup.create({
    data: {
      organisationId,
      title: `Short link group ${counter}`,
      slug: `short-group-${counter}-${suffix}`,
      startDateTime: new Date("2030-01-01T09:00:00.000Z"),
      endDateTime: new Date("2030-01-02T18:00:00.000Z"),
      timezone: "UTC",
      isPublished,
    },
  });
}

async function makeEvent(organisationId: string) {
  counter += 1;
  const event = await prisma.event.create({
    data: {
      organisationId,
      title: `Short link event ${counter}`,
      slug: `short-event-${counter}-${suffix}`,
      startDateTime: new Date("2030-01-01T10:00:00.000Z"),
      endDateTime: new Date("2030-01-01T11:00:00.000Z"),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
    },
  });
  await prisma.eventPage.create({ data: { eventId: event.id, isPublished: true } });
  return event;
}

const storedCode = async (groupId: string) => (await prisma.eventGroup.findUniqueOrThrow({ where: { id: groupId }, select: { shortCode: true } })).shortCode;
const groupAudits = (groupId: string) =>
  prisma.auditEvent.findMany({ where: { targetType: "EventGroup", targetId: groupId, action: { in: GROUP_ACTIONS } }, orderBy: { createdAt: "asc" } });

function as(userId: string) {
  identity.id = userId;
}

describe.sequential("event group short links", () => {
  beforeAll(async () => {
    orgASlug = `gshort-a-${suffix}`;
    orgBSlug = `gshort-b-${suffix}`;
    const [orgA, orgB] = await Promise.all([
      prisma.organisation.create({ data: { name: "Group short org A", slug: orgASlug } }),
      prisma.organisation.create({ data: { name: "Group short org B", slug: orgBSlug } }),
    ]);
    orgAId = orgA.id;
    orgBId = orgB.id;
    const users = await Promise.all(
      ["owner", "admin", "member", "owner-b"].map((label) => prisma.user.create({ data: { name: `Group short ${label}`, email: `gshort-${label}-${suffix}@example.test` } })),
    );
    [ownerId, adminId, memberId, ownerBId] = users.map((user) => user.id);
    userIds.push(...users.map((user) => user.id));
    await prisma.membership.createMany({
      data: [
        { userId: ownerId, organisationId: orgAId, role: MembershipRole.OWNER },
        { userId: adminId, organisationId: orgAId, role: MembershipRole.ADMIN },
        { userId: memberId, organisationId: orgAId, role: MembershipRole.MEMBER },
        { userId: ownerBId, organisationId: orgBId, role: MembershipRole.OWNER },
      ],
    });
  });

  beforeEach(() => {
    identity.id = "";
    forcedCodes.length = 0;
  });

  afterAll(async () => {
    const orgIds = [orgAId, orgBId].filter(Boolean);
    const groups = await prisma.eventGroup.findMany({ where: { organisationId: { in: orgIds } }, select: { id: true } });
    const events = await prisma.event.findMany({ where: { organisationId: { in: orgIds } }, select: { id: true } });
    await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.auditEvent.deleteMany({ where: { targetId: { in: [...groups, ...events].map((row) => row.id) } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  it("lets owners and admins create a code, audited without the code", async () => {
    for (const userId of [ownerId, adminId]) {
      const group = await makeGroup(orgAId);
      as(userId);
      const result = await createEventGroupShortLink({ organisationSlug: orgASlug, groupId: group.id });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(isShortCodeShape(result.code)).toBe(true);
      await expect(storedCode(group.id)).resolves.toBe(result.code);
      const audits = await groupAudits(group.id);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ action: "EVENT_GROUP_SHORT_LINK_CREATED", actorUserId: userId, organisationId: orgAId });
      expect(JSON.stringify(audits[0].metadata ?? null)).not.toContain(result.code);
      // Idempotent: a repeat create returns the same code without another audit row.
      await expect(createEventGroupShortLink({ organisationSlug: orgASlug, groupId: group.id })).resolves.toEqual({ ok: true, code: result.code });
      await expect(groupAudits(group.id)).resolves.toHaveLength(1);
    }
  });

  it("refuses members, other organisations and signed-out callers without writing", async () => {
    const group = await makeGroup(orgAId);
    for (const userId of [memberId, ownerBId, ""]) {
      as(userId);
      expect((await createEventGroupShortLink({ organisationSlug: orgASlug, groupId: group.id })).ok).toBe(false);
      expect((await regenerateEventGroupShortLink({ organisationSlug: orgASlug, groupId: group.id })).ok).toBe(false);
    }
    // Another organisation's owner naming their own organisation still cannot reach this group.
    as(ownerBId);
    await expect(createEventGroupShortLink({ organisationSlug: orgBSlug, groupId: group.id })).resolves.toEqual({ ok: false, error: "Event group not found." });
    await expect(storedCode(group.id)).resolves.toBeNull();
    await expect(groupAudits(group.id)).resolves.toHaveLength(0);
  });

  it("resolves a published group to its page and never reveals an unpublished one", async () => {
    const group = await makeGroup(orgAId, false);
    as(ownerId);
    const result = await createEventGroupShortLink({ organisationSlug: orgASlug, groupId: group.id });
    if (!result.ok) throw new Error(result.error);
    await expect(resolveShortCode(result.code)).resolves.toBeNull();
    await prisma.eventGroup.update({ where: { id: group.id }, data: { isPublished: true } });
    await expect(resolveShortCode(result.code)).resolves.toBe(`/${orgASlug}/g/${group.slug}`);
    await expect(resolveShortLinkTarget(result.code)).resolves.toEqual({ kind: "group", orgSlug: orgASlug, groupSlug: group.slug });
    // A slug change keeps the code working.
    await prisma.eventGroup.update({ where: { id: group.id }, data: { slug: `${group.slug}-renamed` } });
    await expect(resolveShortCode(result.code)).resolves.toBe(`/${orgASlug}/g/${group.slug}-renamed`);
  });

  it("regenerating replaces the code so only the new one resolves", async () => {
    const group = await makeGroup(orgAId);
    as(adminId);
    const first = await createEventGroupShortLink({ organisationSlug: orgASlug, groupId: group.id });
    const second = await regenerateEventGroupShortLink({ organisationSlug: orgASlug, groupId: group.id });
    if (!first.ok || !second.ok) throw new Error("expected codes");
    expect(second.code).not.toBe(first.code);
    await expect(resolveShortCode(first.code)).resolves.toBeNull();
    await expect(resolveShortCode(second.code)).resolves.toBe(`/${orgASlug}/g/${group.slug}`);
    const audits = await groupAudits(group.id);
    expect(audits.map((audit) => audit.action)).toEqual(["EVENT_GROUP_SHORT_LINK_CREATED", "EVENT_GROUP_SHORT_LINK_REGENERATED"]);
  });

  it("never gives a group a code an event uses, or an event a code a group uses", async () => {
    as(ownerId);
    const event = await makeEvent(orgAId);
    const eventCode = await createEventShortLink({ organisationSlug: orgASlug, eventId: event.id });
    if (!eventCode.ok) throw new Error(eventCode.error);

    const group = await makeGroup(orgAId);
    forcedCodes.push(eventCode.code);
    const groupCode = await createEventGroupShortLink({ organisationSlug: orgASlug, groupId: group.id });
    if (!groupCode.ok) throw new Error(groupCode.error);
    expect(groupCode.code).not.toBe(eventCode.code);
    await expect(resolveShortCode(eventCode.code)).resolves.toBe(`/${orgASlug}/${event.slug}`);

    const otherEvent = await makeEvent(orgAId);
    forcedCodes.push(groupCode.code);
    const otherCode = await createEventShortLink({ organisationSlug: orgASlug, eventId: otherEvent.id });
    if (!otherCode.ok) throw new Error(otherCode.error);
    expect(otherCode.code).not.toBe(groupCode.code);
    await expect(resolveShortCode(groupCode.code)).resolves.toBe(`/${orgASlug}/g/${group.slug}`);
  });

  it("frees the code when the group is deleted", async () => {
    const group = await makeGroup(orgAId);
    as(ownerId);
    const result = await createEventGroupShortLink({ organisationSlug: orgASlug, groupId: group.id });
    if (!result.ok) throw new Error(result.error);
    await prisma.eventGroup.delete({ where: { id: group.id } });
    await expect(resolveShortCode(result.code)).resolves.toBeNull();
  });
});
