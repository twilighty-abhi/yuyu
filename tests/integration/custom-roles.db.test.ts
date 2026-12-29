import { randomUUID } from "node:crypto";
import { EventPermission, EventPrivacyType, EventStatus, MembershipRole, type Prisma } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Custom roles and co-organiser presets (docs/PERMISSIONS.md#custom-roles)
 * against PostgreSQL: owner-only management, cross-tenant ids, the
 * member-only CHECK, stale edits, invite clean-up, archiving races and
 * invite links that carry a role.
 */

const identity = vi.hoisted(() => ({ id: "", recent: true }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("@/lib/reauth", () => ({ hasRecentAuthentication: async () => identity.recent }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers({ host: "events.example.test" }) }));

import { prisma } from "@/lib/db";
import { getMembership, hasOrgPermission } from "@/lib/permissions";
import { orgPermissionsFor } from "@/lib/permissionCatalogue";
import {
  archiveOrganisationRole,
  createCollaboratorPreset,
  createOrganisationRole,
  deleteCollaboratorPreset,
  restoreOrganisationRole,
  setMemberRole,
  updateCollaboratorPreset,
  updateOrganisationRole,
} from "@/lib/core/organisationRoles";
import { archiveRoleAction, createPresetAction, createRoleAction, updateRoleAction } from "@/app/actions/organisation-roles";
import { removeMember, updateMemberRole } from "@/app/actions/membership";
import { updateEvent } from "@/app/actions/event";
import { updateEventSeriesMeta } from "@/app/actions/series";
import { issueAttendanceLinkForUser, RELEASE_PERMISSION_ERROR, sendAttendanceChecksForUser, setAttendanceReleaseOnDeclineForUser } from "@/lib/core/attendanceCheck";
import { addEventToGroupAction, removeGroupPersonalDataAction } from "@/app/actions/event-groups";
import { LIVE_GROUP_AUDIENCE_ERROR } from "@/lib/core/eventGroups";
import { updateEventRetentionAction } from "@/app/actions/retention";
import { createOrgInvite } from "@/app/actions/org-invites";
import { updateOrganisation } from "@/app/actions/org";
import { acceptOrganisationInviteToken } from "@/lib/inviteAcceptance";
import { hashOrganisationInviteToken, organisationInviteTokenPlaceholder, createOrganisationInviteToken } from "@/lib/organisationInviteToken";

const suffix = randomUUID().replace(/-/g, "").slice(0, 16);
const userIds: string[] = [];
const orgIds: string[] = [];

type Org = { id: string; slug: string; owner: string; admin: string; member: string };
let orgA: Org;
let orgB: Org;

async function newUser(label: string) {
  const user = await prisma.user.create({ data: { email: `${label}-${suffix}-${randomUUID().slice(0, 6)}@example.test`, name: `Person ${label}`, emailVerified: new Date() } });
  userIds.push(user.id);
  return user.id;
}

async function newOrg(label: string): Promise<Org> {
  const slug = `roles-${label}-${suffix}`;
  const organisation = await prisma.organisation.create({ data: { name: `Roles ${label}`, slug } });
  orgIds.push(organisation.id);
  const [owner, admin, member] = [await newUser(`${label}-owner`), await newUser(`${label}-admin`), await newUser(`${label}-member`)];
  await prisma.membership.createMany({
    data: [
      { userId: owner, organisationId: organisation.id, role: MembershipRole.OWNER },
      { userId: admin, organisationId: organisation.id, role: MembershipRole.ADMIN },
      { userId: member, organisationId: organisation.id, role: MembershipRole.MEMBER },
    ],
  });
  return { id: organisation.id, slug, owner, admin, member };
}

async function addMember(org: Org, label: string, customRoleId: string | null = null) {
  const userId = await newUser(`${label}`);
  await prisma.membership.create({ data: { userId, organisationId: org.id, role: MembershipRole.MEMBER, customRoleId } });
  return userId;
}

const ctx = (org: Org, actorUserId = org.owner) => ({ organisationId: org.id, actorUserId });

async function role(org: Org, name: string, permissions: string[]) {
  const result = await createOrganisationRole(ctx(org), { name, description: "", permissions: permissions as never });
  if (!result.ok) throw new Error(result.error);
  return prisma.organisationRole.findUniqueOrThrow({ where: { id: result.data.roleId } });
}

async function openInvite(org: Org, createdByUserId: string, customRoleId: string | null = null) {
  const token = createOrganisationInviteToken();
  await prisma.organisationInvite.create({
    data: { organisationId: org.id, tokenHash: hashOrganisationInviteToken(token), token: organisationInviteTokenPlaceholder(), role: "MEMBER", customRoleId, createdByUserId, expiresAt: new Date(Date.now() + 86_400_000) },
  });
  return token;
}

beforeAll(async () => {
  orgA = await newOrg("a");
  orgB = await newOrg("b");
});

beforeEach(() => {
  identity.id = "";
  identity.recent = true;
});

afterAll(async () => {
  await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe("managing custom roles", () => {
  it("is for the owner only, after a recent sign-in", async () => {
    for (const actor of [orgA.admin, orgA.member]) {
      expect(await createOrganisationRole(ctx(orgA, actor), { name: `Nope ${actor}`, description: "", permissions: [] })).toEqual({ ok: false, error: "Only the organisation owner can manage roles." });
    }
    expect(await createOrganisationRole(ctx(orgA, orgB.owner), { name: "Outsider", description: "", permissions: [] })).toEqual({ ok: false, error: "Only the organisation owner can manage roles." });
    identity.id = orgA.owner;
    identity.recent = false;
    expect(await createRoleAction({ organisationSlug: orgA.slug, name: "Stale", description: "", permissions: [] })).toEqual({ ok: false, error: "For security, sign in again before changing roles." });
    identity.recent = true;
    expect(await createRoleAction({ organisationSlug: orgA.slug, name: "Escalate", description: "", permissions: ["api.manage"] })).toMatchObject({ ok: false });
    expect(await prisma.organisationRole.count({ where: { organisationId: orgA.id, name: { in: ["Stale", "Escalate"] } } })).toBe(0);
    const created = await createRoleAction({ organisationSlug: orgA.slug, name: "Comms team", description: "Sends the newsletters", permissions: ["guests.email", "org.settings"] });
    expect(created.ok).toBe(true);
    const stored = await prisma.organisationRole.findFirstOrThrow({ where: { organisationId: orgA.id, name: "Comms team" } });
    expect(stored.permissions).toEqual(["org.settings", "guests.email"]);
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "ORGANISATION_ROLE_CREATED", targetId: stored.id } });
    expect(audit).toMatchObject({ organisationId: orgA.id, actorUserId: orgA.owner, metadata: { permissions: "org.settings,guests.email" } });
  });

  it("keeps active names unique per organisation, ignoring case, and frees an archived name", async () => {
    const first = await role(orgA, "Door team", ["guests.manage"]);
    expect(await createOrganisationRole(ctx(orgA), { name: "door TEAM", description: "", permissions: [] })).toEqual({ ok: false, error: "Another role already has that name." });
    // Another organisation may use the same name.
    await role(orgB, "Door team", []);
    expect((await archiveOrganisationRole(ctx(orgA), { roleId: first.id })).ok).toBe(true);
    const second = await role(orgA, "Door Team", ["guests.manage"]);
    expect(await restoreOrganisationRole(ctx(orgA), { roleId: first.id })).toEqual({ ok: false, error: "An active role already has this name. Rename it, then restore this one." });
    await archiveOrganisationRole(ctx(orgA), { roleId: second.id });
    expect((await restoreOrganisationRole(ctx(orgA), { roleId: first.id })).ok).toBe(true);
  });

  it("treats another organisation's role as unknown", async () => {
    const foreign = await role(orgB, "Foreign", ["guests.email"]);
    const target = await addMember(orgA, "a-cross");
    expect(await updateOrganisationRole(ctx(orgA), { roleId: foreign.id, name: "Hijack", description: "", permissions: [], expectedUpdatedAt: foreign.updatedAt })).toEqual({ ok: false, error: "Role not found." });
    expect(await archiveOrganisationRole(ctx(orgA), { roleId: foreign.id })).toEqual({ ok: false, error: "Role not found." });
    expect(await setMemberRole(ctx(orgA), { targetUserId: target, role: "MEMBER", customRoleId: foreign.id })).toEqual({ ok: false, error: "Role not found." });
    // Even if a foreign role were stored on a membership, it would grant nothing.
    await prisma.membership.update({ where: { userId_organisationId: { userId: target, organisationId: orgA.id } }, data: { customRoleId: foreign.id } });
    expect([...orgPermissionsFor(await getMembership(target, orgA.id))]).toEqual(["org.view"]);
    expect((await prisma.organisationRole.findUniqueOrThrow({ where: { id: foreign.id } })).name).toBe("Foreign");
  });

  it("refuses a stale edit and tells the owner to reload", async () => {
    const editable = await role(orgA, "Editors", ["events.manage"]);
    const first = await updateOrganisationRole(ctx(orgA), { roleId: editable.id, name: "Editors", description: "v2", permissions: ["events.manage", "events.publish"], expectedUpdatedAt: editable.updatedAt });
    expect(first).toMatchObject({ ok: true, data: { gained: ["events.publish"], lost: [] } });
    const stale = await updateOrganisationRole(ctx(orgA), { roleId: editable.id, name: "Editors", description: "v3", permissions: [], expectedUpdatedAt: editable.updatedAt });
    expect(stale).toEqual({ ok: false, error: "This role changed since you opened it. Reload the page to see the latest version.", conflict: true });
    expect((await prisma.organisationRole.findUniqueOrThrow({ where: { id: editable.id } })).description).toBe("v2");
  });
});

describe("assigning custom roles", () => {
  it("applies at once, for members only, and is audited without names", async () => {
    const comms = await role(orgA, "Profile editors", ["org.settings"]);
    const holder = await addMember(orgA, "a-holder");
    identity.id = holder;
    expect(await updateOrganisation({ organisationSlug: orgA.slug, name: "Roles a", description: "", logoUrl: "" })).toEqual({ ok: false, error: "You do not have permission to edit the organisation profile." });

    identity.id = orgA.owner;
    identity.recent = false;
    expect(await updateMemberRole({ organisationSlug: orgA.slug, targetUserId: holder, role: "MEMBER", customRoleId: comms.id })).toEqual({ ok: false, error: "For security, sign in again before changing member roles." });
    identity.recent = true;
    expect(await updateMemberRole({ organisationSlug: orgA.slug, targetUserId: holder, role: "MEMBER", customRoleId: comms.id })).toEqual({ ok: true });

    identity.id = holder;
    expect(await updateOrganisation({ organisationSlug: orgA.slug, name: "Roles a", description: "", logoUrl: "" })).toEqual({ ok: true });
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "MEMBERSHIP_ROLE_CHANGED", organisationId: orgA.id }, orderBy: { createdAt: "desc" } });
    expect(audit.metadata).toEqual({ role: "MEMBER", customRoleId: comms.id, gained: "org.settings", lost: null });
    expect(JSON.stringify(audit.metadata)).not.toContain("Person");

    // Admins never hold a custom role: the core refuses it and the database CHECK backs it up.
    expect(await setMemberRole(ctx(orgA), { targetUserId: holder, role: "ADMIN", customRoleId: comms.id })).toMatchObject({ ok: false });
    await expect(prisma.membership.update({ where: { userId_organisationId: { userId: orgA.admin, organisationId: orgA.id } }, data: { customRoleId: comms.id } })).rejects.toThrow();
    expect(await setMemberRole(ctx(orgA), { targetUserId: orgA.owner, role: "MEMBER", customRoleId: comms.id })).toEqual({ ok: false, error: "The owner role cannot be changed here." });
    expect(await setMemberRole(ctx(orgA, orgA.admin), { targetUserId: holder, role: "MEMBER", customRoleId: null })).toEqual({ ok: false, error: "Only the organisation owner can change roles." });

    // Making them an admin clears the custom role.
    expect((await setMemberRole(ctx(orgA), { targetUserId: holder, role: "ADMIN", customRoleId: null })).ok).toBe(true);
    expect(await prisma.membership.findUniqueOrThrow({ where: { userId_organisationId: { userId: holder, organisationId: orgA.id } } })).toMatchObject({ role: "ADMIN", customRoleId: null });
  });

  it("refuses an archived role", async () => {
    const old = await role(orgA, "Old role", ["guests.email"]);
    await archiveOrganisationRole(ctx(orgA), { roleId: old.id });
    const target = await addMember(orgA, "a-archived-target");
    expect(await setMemberRole(ctx(orgA), { targetUserId: target, role: "MEMBER", customRoleId: old.id })).toEqual({ ok: false, error: "That role is archived. Restore it before assigning it." });
  });

  it("revokes only the invites a person can no longer create", async () => {
    const inviters = await role(orgA, "Inviters", ["members.invite"]);
    const holder = await addMember(orgA, "a-inviter", inviters.id);
    await openInvite(orgA, holder);
    await openInvite(orgA, holder);
    const unrelated = await openInvite(orgA, orgA.admin);
    expect(unrelated).toBeTruthy();
    const edit = await updateOrganisationRole(ctx(orgA), { roleId: inviters.id, name: "Inviters", description: "", permissions: ["guests.email"], expectedUpdatedAt: inviters.updatedAt });
    expect(edit).toMatchObject({ ok: true, data: { lost: ["members.invite"], members: 1 } });
    expect(await prisma.organisationInvite.count({ where: { organisationId: orgA.id, createdByUserId: holder, usedAt: null } })).toBe(0);
    expect(await prisma.organisationInvite.count({ where: { organisationId: orgA.id, createdByUserId: orgA.admin, usedAt: null } })).toBeGreaterThan(0);
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "ORGANISATION_ROLE_UPDATED", targetId: inviters.id } });
    expect(audit.metadata).toMatchObject({ lost: "members.invite", gained: "guests.email", members: 1, invitesRevoked: 2 });
  });

  it("archives a role: holders go back to Member and pending invites lose it", async () => {
    const leads = await role(orgA, "Leads", ["guests.manage", "members.invite"]);
    const holder = await addMember(orgA, "a-lead", leads.id);
    await openInvite(orgA, holder);
    const carried = await openInvite(orgA, orgA.owner, leads.id);
    expect(hasOrgPermission(await getMembership(holder, orgA.id), "guests.manage")).toBe(true);

    identity.id = orgA.owner;
    expect(await archiveRoleAction({ organisationSlug: orgA.slug, roleId: leads.id })).toEqual({ ok: true, data: { members: 1 } });
    expect(await prisma.membership.findUniqueOrThrow({ where: { userId_organisationId: { userId: holder, organisationId: orgA.id } } })).toMatchObject({ role: "MEMBER", customRoleId: null });
    expect(hasOrgPermission(await getMembership(holder, orgA.id), "guests.manage")).toBe(false);
    expect(await prisma.organisationInvite.count({ where: { createdByUserId: holder, usedAt: null } })).toBe(0);
    expect(await prisma.organisationInvite.findFirstOrThrow({ where: { tokenHash: hashOrganisationInviteToken(carried) } })).toMatchObject({ customRoleId: null });
    // Restoring brings the role back without its former holders.
    expect((await restoreOrganisationRole(ctx(orgA), { roleId: leads.id })).ok).toBe(true);
    expect(await prisma.membership.count({ where: { customRoleId: leads.id } })).toBe(0);
  });

  it("never leaves a membership on an archived role when assigning races archiving", async () => {
    for (let round = 0; round < 6; round++) {
      const racing = await role(orgA, `Racing ${round}`, ["guests.email"]);
      const target = await addMember(orgA, `a-race-${round}`);
      const [assign, archive] = await Promise.all([
        setMemberRole(ctx(orgA), { targetUserId: target, role: "MEMBER", customRoleId: racing.id }),
        archiveOrganisationRole(ctx(orgA), { roleId: racing.id }),
      ]);
      expect(archive.ok).toBe(true);
      const membership = await prisma.membership.findUniqueOrThrow({ where: { userId_organisationId: { userId: target, organisationId: orgA.id } } });
      // Either the assignment lost (refused) or archiving ran after it and cleared it.
      expect(membership.customRoleId).toBeNull();
      if (!assign.ok) expect(assign.error).toBe("That role is archived. Restore it before assigning it.");
    }
  });
});

describe("invite links with a custom role", () => {
  it("lets only the owner choose a role, and applies it on acceptance while active", async () => {
    const greeters = await role(orgA, "Greeters", ["guests.manage"]);
    identity.id = orgA.admin;
    expect(await createOrgInvite({ organisationSlug: orgA.slug, customRoleId: greeters.id })).toEqual({ ok: false, error: "Only the organisation owner can invite someone with a custom role." });
    identity.id = orgA.owner;
    const foreign = await role(orgB, "Foreign greeters", ["guests.manage"]);
    expect(await createOrgInvite({ organisationSlug: orgA.slug, customRoleId: foreign.id })).toEqual({ ok: false, error: "That role is no longer available." });
    const created = await createOrgInvite({ organisationSlug: orgA.slug, customRoleId: greeters.id });
    expect(created.ok).toBe(true);
    const token = (created as { ok: true; data: { token: string } }).data.token;
    const newcomer = await newUser("a-newcomer");
    expect(await acceptOrganisationInviteToken(token, newcomer)).toMatchObject({ ok: true });
    expect(await prisma.membership.findUniqueOrThrow({ where: { userId_organisationId: { userId: newcomer, organisationId: orgA.id } } })).toMatchObject({ role: "MEMBER", customRoleId: greeters.id });

    // Archived after the link was made: the newcomer joins as a plain member.
    const later = await createOrgInvite({ organisationSlug: orgA.slug, customRoleId: greeters.id });
    await prisma.organisationRole.update({ where: { id: greeters.id }, data: { archivedAt: new Date() } });
    const latecomer = await newUser("a-latecomer");
    expect(await acceptOrganisationInviteToken((later as { ok: true; data: { token: string } }).data.token, latecomer)).toMatchObject({ ok: true });
    expect(await prisma.membership.findUniqueOrThrow({ where: { userId_organisationId: { userId: latecomer, organisationId: orgA.id } } })).toMatchObject({ role: "MEMBER", customRoleId: null });
  });
});

describe("removing members with a custom role", () => {
  it("removes plain members only", async () => {
    const removers = await role(orgA, "Removers", ["members.remove"]);
    const remover = await addMember(orgA, "a-remover", removers.id);
    const plain = await addMember(orgA, "a-plain");
    const peer = await addMember(orgA, "a-peer", removers.id);
    identity.id = remover;
    expect(await removeMember({ organisationSlug: orgA.slug, targetUserId: peer })).toEqual({ ok: false, error: "You can only remove members who don't have a custom role." });
    expect(await removeMember({ organisationSlug: orgA.slug, targetUserId: orgA.admin })).toEqual({ ok: false, error: "You can only remove members who don't have a custom role." });
    expect(await removeMember({ organisationSlug: orgA.slug, targetUserId: plain })).toEqual({ ok: true });
    expect(await prisma.membership.count({ where: { userId: plain, organisationId: orgA.id } })).toBe(0);
    // Without the permission (a plain member), nothing.
    identity.id = orgA.member;
    expect(await removeMember({ organisationSlug: orgA.slug, targetUserId: peer })).toEqual({ ok: false, error: "You do not have permission to remove members." });
  });
});

/** Waits until some session of this database is blocked on a lock (the action under test reached its row lock). */
async function untilLockWaiter() {
  for (let attempt = 0; attempt < 100; attempt++) {
    const [row] = await prisma.$queryRaw<Array<{ waiting: number }>>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (row.waiting > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("the action never waited on the lock");
}

/** Holds a transaction open (with its row locks) until `release` is called. */
function holdTransaction(work: (tx: Prisma.TransactionClient) => Promise<void>) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let ready!: () => void;
  const locked = new Promise<void>((resolve) => (ready = resolve));
  const done = prisma.$transaction(
    async (tx) => {
      await work(tx);
      ready();
      await gate;
    },
    { timeout: 20_000 },
  );
  return { locked, release, done };
}

describe("checks repeated under the row lock", () => {
  it("refuses a removal when the target gains a custom role while the removal waits", async () => {
    const removers = await role(orgA, "Late removers", ["members.remove"]);
    const remover = await addMember(orgA, "a-late-remover", removers.id);
    const target = await addMember(orgA, "a-late-target");
    // The owner's role change (which takes the target's User row lock) is in flight.
    const held = holdTransaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${target} FOR UPDATE`;
      await tx.membership.update({ where: { userId_organisationId: { userId: target, organisationId: orgA.id } }, data: { customRoleId: removers.id } });
    });
    await held.locked;
    identity.id = remover;
    const removal = removeMember({ organisationSlug: orgA.slug, targetUserId: target });
    await untilLockWaiter();
    held.release();
    await held.done;
    expect(await removal).toEqual({ ok: false, error: "You can only remove members who don't have a custom role." });
    expect(await prisma.membership.count({ where: { userId: target, organisationId: orgA.id } })).toBe(1);
  });

  it("does not let an editor without events.publish undo a publish that landed while the save waited", async () => {
    const editors = await role(orgA, "Late editors", ["events.manage"]);
    const editor = await addMember(orgA, "a-late-editor", editors.id);
    const start = new Date(Date.now() + 7 * 86_400_000);
    const event = await prisma.event.create({
      data: {
        organisationId: orgA.id,
        title: "Late publish",
        slug: `late-publish-${suffix}`,
        startDateTime: start,
        endDateTime: new Date(start.getTime() + 2 * 3_600_000),
        timezone: "UTC",
        status: EventStatus.DRAFT,
        privacyType: EventPrivacyType.PUBLIC,
        page: { create: { isPublished: false } },
      },
    });
    // The owner publishes (under the Event row lock) after the editor's form was read as a draft.
    const held = holdTransaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${event.id} FOR UPDATE`;
      await tx.event.update({ where: { id: event.id }, data: { status: EventStatus.PUBLISHED } });
      await tx.eventPage.update({ where: { eventId: event.id }, data: { isPublished: true } });
    });
    await held.locked;
    identity.id = editor;
    const save = updateEvent({
      organisationSlug: orgA.slug,
      eventId: event.id,
      title: "Renamed while publishing",
      startDateTime: event.startDateTime.toISOString(),
      endDateTime: event.endDateTime.toISOString(),
      timezone: "UTC",
      location: "Main hall",
      status: "DRAFT",
      privacyType: "PUBLIC",
    });
    await untilLockWaiter();
    held.release();
    await held.done;
    expect(await save).toEqual({ ok: false, error: "You do not have permission to change visibility." });
    await expect(prisma.event.findUniqueOrThrow({ where: { id: event.id }, include: { page: true } })).resolves.toMatchObject({ status: EventStatus.PUBLISHED, title: "Late publish", page: { isPublished: true } });
  });
});

describe("powers kept above a custom role's permissions", () => {
  async function liveEvent(org: Org, label: string, privacyType: EventPrivacyType = EventPrivacyType.PUBLIC, status: EventStatus = EventStatus.PUBLISHED) {
    const start = new Date(Date.now() + 7 * 86_400_000);
    return prisma.event.create({
      data: {
        organisationId: org.id,
        title: `Audience ${label}`,
        slug: `audience-${label}-${suffix}`,
        startDateTime: start,
        endDateTime: new Date(start.getTime() + 2 * 3_600_000),
        timezone: "UTC",
        location: "Main hall",
        status,
        privacyType,
        page: { create: { isPublished: status === EventStatus.PUBLISHED } },
      },
    });
  }

  const save = (org: Org, event: { id: string; startDateTime: Date; endDateTime: Date; status: EventStatus }, privacyType: EventPrivacyType, listedPublicly = false) =>
    updateEvent({
      organisationSlug: org.slug,
      eventId: event.id,
      title: "Audience",
      startDateTime: event.startDateTime.toISOString(),
      endDateTime: event.endDateTime.toISOString(),
      timezone: "UTC",
      location: "Main hall",
      status: event.status,
      privacyType,
      listedPublicly,
    });

  it("needs events.publish to change who can see or register for a live event, not for a draft", async () => {
    const editors = await role(orgA, "Audience editors", ["events.manage"]);
    const editor = await addMember(orgA, "a-audience-editor", editors.id);
    const publishers = await role(orgA, "Audience publishers", ["events.manage", "events.publish"]);
    const publisher = await addMember(orgA, "a-audience-publisher", publishers.id);
    const live = await liveEvent(orgA, "live", EventPrivacyType.INVITE_ONLY);
    const refusal = { ok: false, error: "Only people who can publish events can change who can see or register for a live event." };

    identity.id = editor;
    expect(await save(orgA, live, EventPrivacyType.PUBLIC)).toEqual(refusal);
    expect(await save(orgA, live, EventPrivacyType.APPROVAL_REQUIRED, true)).toEqual(refusal);
    // Saving other details with the same audience still works.
    expect(await save(orgA, live, EventPrivacyType.INVITE_ONLY)).toEqual({ ok: true });
    expect((await prisma.event.findUniqueOrThrow({ where: { id: live.id } })).privacyType).toBe(EventPrivacyType.INVITE_ONLY);
    // A draft's audience is editing.
    const draft = await liveEvent(orgA, "draft", EventPrivacyType.INVITE_ONLY, EventStatus.DRAFT);
    expect(await save(orgA, draft, EventPrivacyType.PUBLIC)).toEqual({ ok: true });

    identity.id = publisher;
    expect(await save(orgA, live, EventPrivacyType.APPROVAL_REQUIRED, true)).toEqual({ ok: true });
    expect(await prisma.event.findUniqueOrThrow({ where: { id: live.id } })).toMatchObject({ privacyType: EventPrivacyType.APPROVAL_REQUIRED, listedPublicly: true });
    // The listing alone is the audience too.
    identity.id = editor;
    expect(await save(orgA, { ...live, status: EventStatus.PUBLISHED }, EventPrivacyType.APPROVAL_REQUIRED, false)).toEqual(refusal);
  });

  it("needs events.publish to add a live link-only event to a published group", async () => {
    const editors = await role(orgA, "Group editors", ["events.manage"]);
    const editor = await addMember(orgA, "a-group-editor", editors.id);
    const start = new Date(Date.now() + 7 * 86_400_000);
    const group = (published: boolean, label: string) => prisma.eventGroup.create({ data: { organisationId: orgA.id, title: `Fest ${label}`, slug: `fest-${label}-${suffix}`, startDateTime: start, endDateTime: new Date(start.getTime() + 86_400_000), timezone: "UTC", isPublished: published } });
    const live = await group(true, "live");
    const hidden = await liveEvent(orgA, "group-hidden", EventPrivacyType.HIDDEN_LINK);
    const add = (groupId: string, eventId: string) => addEventToGroupAction({ organisationSlug: orgA.slug, groupId, eventId, role: "ACTIVITY" });

    identity.id = editor;
    expect(await add(live.id, hidden.id)).toEqual({ ok: false, error: LIVE_GROUP_AUDIENCE_ERROR });
    expect((await prisma.event.findUniqueOrThrow({ where: { id: hidden.id } })).eventGroupId).toBeNull();
    // A public event, a draft, or a group that isn't published yet changes nobody's view.
    const open = await liveEvent(orgA, "group-public", EventPrivacyType.PUBLIC);
    expect(await add(live.id, open.id)).toMatchObject({ ok: true });
    const draft = await liveEvent(orgA, "group-draft", EventPrivacyType.HIDDEN_LINK, EventStatus.DRAFT);
    expect(await add(live.id, draft.id)).toMatchObject({ ok: true });
    const preview = await group(false, "preview");
    expect(await add(preview.id, hidden.id)).toMatchObject({ ok: true });
    // Someone who can publish may add it to the live group.
    const other = await liveEvent(orgA, "group-hidden-2", EventPrivacyType.HIDDEN_LINK);
    identity.id = orgA.admin;
    expect(await add(live.id, other.id)).toMatchObject({ ok: true });
  });

  it("needs events.publish to change a live series' privacy", async () => {
    const editors = await role(orgA, "Series editors", ["events.manage"]);
    const editor = await addMember(orgA, "a-series-editor", editors.id);
    const series = await prisma.eventSeries.create({
      data: { organisationId: orgA.id, title: "Weekly", slug: `weekly-${suffix}`, timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.INVITE_ONLY, recurrenceRule: "FREQ=WEEKLY;COUNT=2" },
    });
    identity.id = editor;
    const meta = (privacyType: EventPrivacyType) => updateEventSeriesMeta({ organisationSlug: orgA.slug, eventSeriesId: series.id, title: "Weekly", description: "", timezone: "UTC", status: EventStatus.PUBLISHED, privacyType });
    expect(await meta(EventPrivacyType.PUBLIC)).toEqual({ ok: false, error: "Only people who can publish events can change who can see or register for a live series." });
    expect(await meta(EventPrivacyType.INVITE_ONLY)).toEqual({ ok: true });
    identity.id = orgA.admin;
    expect(await meta(EventPrivacyType.PUBLIC)).toEqual({ ok: true });
  });

  it("keeps releasing places on a No to people who manage registrations", async () => {
    const mailers = await role(orgA, "Mailers", ["guests.email"]);
    const mailer = await addMember(orgA, "a-mailer", mailers.id);
    const registrars = await role(orgA, "Mailing registrars", ["guests.email", "guests.manage"]);
    const registrar = await addMember(orgA, "a-mailing-registrar", registrars.id);
    const event = await liveEvent(orgA, "attendance");
    const guestEmail = `attend-guest-${suffix}@example.test`;
    const rsvp = await prisma.rSVP.create({ data: { eventId: event.id, attendeeKey: `guest:${guestEmail}`, guestEmail, guestName: "Guest", status: "CONFIRMED" } });
    const ref = { organisationSlug: orgA.slug, eventId: event.id };
    const refused = { ok: false, error: RELEASE_PERMISSION_ERROR };

    expect(await setAttendanceReleaseOnDeclineForUser(mailer, { ...ref, releaseOnDecline: true })).toEqual(refused);
    expect(await issueAttendanceLinkForUser(mailer, { ...ref, rsvpId: rsvp.id })).toEqual(refused);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: event.id } })).attendanceCheckReleaseOnDecline).toBe(false);
    expect(await prisma.attendanceCheck.count({ where: { eventId: event.id } })).toBe(0);
    // Asking everyone stays with guests.email: a No is then recorded only.
    expect(await sendAttendanceChecksForUser(mailer, ref)).toMatchObject({ ok: true, data: { queued: 1 } });

    expect(await setAttendanceReleaseOnDeclineForUser(registrar, { ...ref, releaseOnDecline: true })).toEqual({ ok: true, data: { releaseOnDecline: true } });
    expect(await issueAttendanceLinkForUser(registrar, { ...ref, rsvpId: rsvp.id })).toMatchObject({ ok: true });
    // A member with guests.email and the event's own registrations grant may too.
    const grantee = await addMember(orgA, "a-mailing-grantee", mailers.id);
    await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: grantee, permissions: [EventPermission.MANAGE_REGISTRATIONS] } });
    expect(await setAttendanceReleaseOnDeclineForUser(grantee, { ...ref, releaseOnDecline: false })).toEqual({ ok: true, data: { releaseOnDecline: false } });
  });

  it("keeps removing guests' details for good to owners and admins", async () => {
    const managers = await role(orgA, "Event managers", ["events.manage"]);
    const manager = await addMember(orgA, "a-event-manager", managers.id);
    const event = await liveEvent(orgA, "retention");
    identity.id = manager;
    expect(await updateEventRetentionAction({ organisationSlug: orgA.slug, eventId: event.id, months: 1 })).toEqual({ ok: false, error: "Only organisation owners and admins can change an event's retention period." });
    expect(await removeGroupPersonalDataAction({ organisationSlug: orgA.slug, groupId: `missing-${suffix}` })).toEqual({ ok: false, error: "You do not have permission to manage event groups." });
    identity.id = orgA.admin;
    expect(await updateEventRetentionAction({ organisationSlug: orgA.slug, eventId: event.id, months: 1 })).toMatchObject({ ok: true });
    identity.recent = false;
    try {
      expect(await removeGroupPersonalDataAction({ organisationSlug: orgA.slug, groupId: `missing-${suffix}` })).toEqual({ ok: false, error: "For security, sign in again before removing personal details.", reauthRequired: true });
    } finally {
      identity.recent = true;
    }
  });
});

describe("co-organiser presets", () => {
  it("belong to people who manage co-organisers, inside their organisation", async () => {
    expect(await createCollaboratorPreset(ctx(orgA, orgA.member), { name: "Door", permissions: [EventPermission.CHECK_IN] })).toEqual({ ok: false, error: "You do not have permission to manage co-organiser presets." });
    const withEverything = await role(orgA, "Everything but", ["events.manage", "guests.manage"]);
    const holder = await addMember(orgA, "a-preset-holder", withEverything.id);
    expect(await createCollaboratorPreset(ctx(orgA, holder), { name: "Door", permissions: [EventPermission.CHECK_IN] })).toMatchObject({ ok: false });

    identity.id = orgA.admin;
    const created = await createPresetAction({ organisationSlug: orgA.slug, name: "Door volunteer", permissions: ["CHECK_IN", "EDIT_DETAILS"] });
    expect(created.ok).toBe(true);
    const presetId = (created as { ok: true; data: { presetId: string } }).data.presetId;
    expect(await prisma.collaboratorPreset.findUniqueOrThrow({ where: { id: presetId } })).toMatchObject({ permissions: ["EDIT_DETAILS", "CHECK_IN"] });
    expect(await createCollaboratorPreset(ctx(orgA, orgA.admin), { name: "Door volunteer", permissions: [EventPermission.CHECK_IN] })).toEqual({ ok: false, error: "Another preset already has that name." });
    expect(await createPresetAction({ organisationSlug: orgA.slug, name: "Empty", permissions: [] })).toMatchObject({ ok: false });

    // Another organisation's owner can neither change nor delete it.
    expect(await updateCollaboratorPreset(ctx(orgB), { presetId, name: "Taken", permissions: [EventPermission.JUDGE] })).toEqual({ ok: false, error: "Preset not found." });
    expect(await deleteCollaboratorPreset(ctx(orgB), { presetId })).toEqual({ ok: false, error: "Preset not found." });
    expect(await deleteCollaboratorPreset(ctx(orgA, orgA.admin), { presetId })).toEqual({ ok: true, data: undefined });
  });
});

describe("the role editor's version check through the action", () => {
  it("parses the version and refuses a forged permission list", async () => {
    const target = await role(orgA, "Action editable", ["guests.email"]);
    identity.id = orgA.owner;
    expect(await updateRoleAction({ organisationSlug: orgA.slug, roleId: target.id, name: "Action editable", description: "", permissions: ["members.roles"], expectedUpdatedAt: target.updatedAt.toISOString() })).toMatchObject({ ok: false });
    expect(await updateRoleAction({ organisationSlug: orgA.slug, roleId: target.id, name: "Action editable", description: "", permissions: ["guests.email", "exports.attendees"], expectedUpdatedAt: target.updatedAt.toISOString() })).toEqual({ ok: true, data: { members: 0 } });
  });
});
