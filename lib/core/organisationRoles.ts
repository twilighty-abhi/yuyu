import "server-only";

import { Prisma, type EventPermission, type MembershipRole } from "@prisma/client";
import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/audit";
import { getMembership, hasOrgPermission } from "@/lib/permissions";
import { diffOrgPermissions, grantableOrgPermissions, orgPermissionsFor, type OrgPermission } from "@/lib/permissionCatalogue";
import { lockUserRow } from "@/lib/memberInviteCleanup";
import { cleanUpLostPermissions, lostAfterChange, MEMBERSHIP_CHANGE_TRANSACTION, nonZeroAccessLossMetadata } from "@/lib/core/memberAccessCleanup";
import { MAX_COLLABORATOR_PRESETS, MAX_CUSTOM_ROLES, orderedGrants } from "@/lib/organisationRoleRules";

/*
 * Custom roles and co-organiser presets (docs/PERMISSIONS.md#custom-roles).
 *
 * Every function takes the organisation and the acting user, re-reads the
 * actor's membership and checks the permission itself (`members.roles` for
 * roles and assignments, `events.collaborators` for presets), and scopes
 * every query by the organisation id, so an id from another organisation
 * behaves exactly like an unknown one. Server Actions only authenticate,
 * rate limit, ask for a recent sign-in and parse input.
 *
 * Locking: creating or restoring a role locks the Organisation row (name
 * and count checks); editing, archiving and restoring lock the role row
 * FOR UPDATE; assigning a role locks the target's User row (like removal),
 * then the role row FOR SHARE, so an assignment can't land on a role that
 * is being archived. Permissions are read per request, so a change applies
 * to the next request of every member holding the role.
 */

export type RolesContext = { organisationId: string; actorUserId: string };
export type RolesResult<T = undefined> = { ok: true; data: T } | { ok: false; error: string; conflict?: boolean };

const fail = (error: string, conflict?: boolean): { ok: false; error: string; conflict?: boolean } => (conflict ? { ok: false, error, conflict } : { ok: false, error });

const ROLE_NOT_FOUND = "Role not found.";
const ROLE_NAME_TAKEN = "Another role already has that name.";
const NO_ROLES_PERMISSION = "Only the organisation owner can manage roles.";
const RESTORE_NAME_TAKEN = "An active role already has this name. Rename it, then restore this one.";
const NO_PRESETS_PERMISSION = "You do not have permission to manage co-organiser presets.";

/** Thrown inside a transaction to abort with a message that is safe to show. */
class RolesRefusal extends Error {
  constructor(message: string, readonly conflict = false) {
    super(message);
  }
}

function isUniqueViolation(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

async function actorHolds(ctx: RolesContext, permission: OrgPermission) {
  return hasOrgPermission(await getMembership(ctx.actorUserId, ctx.organisationId), permission);
}

async function run<T>(work: () => Promise<RolesResult<T>>, uniqueMessage: string): Promise<RolesResult<T>> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof RolesRefusal) return fail(error.message, error.conflict);
    if (isUniqueViolation(error)) return fail(uniqueMessage);
    throw error;
  }
}

async function lockOrganisation(tx: Prisma.TransactionClient, organisationId: string) {
  await tx.$queryRaw`SELECT "id" FROM "Organisation" WHERE "id" = ${organisationId} FOR UPDATE`;
}

async function lockRole(tx: Prisma.TransactionClient, ctx: RolesContext, roleId: string, mode: "update" | "share" = "update") {
  const rows = mode === "update"
    ? await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "OrganisationRole" WHERE "id" = ${roleId} AND "organisationId" = ${ctx.organisationId} FOR UPDATE`
    : await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "OrganisationRole" WHERE "id" = ${roleId} AND "organisationId" = ${ctx.organisationId} FOR SHARE`;
  if (rows.length === 0) throw new RolesRefusal(ROLE_NOT_FOUND);
  return tx.organisationRole.findUniqueOrThrow({ where: { id: roleId } });
}

async function assertNameFree(tx: Prisma.TransactionClient, ctx: RolesContext, name: string, exceptRoleId?: string, message = ROLE_NAME_TAKEN) {
  const clash = await tx.organisationRole.findFirst({
    where: { organisationId: ctx.organisationId, archivedAt: null, name: { equals: name, mode: "insensitive" }, ...(exceptRoleId ? { id: { not: exceptRoleId } } : {}) },
    select: { id: true },
  });
  if (clash) throw new RolesRefusal(message);
}

async function assertRoomForRole(tx: Prisma.TransactionClient, ctx: RolesContext) {
  const active = await tx.organisationRole.count({ where: { organisationId: ctx.organisationId, archivedAt: null } });
  if (active >= MAX_CUSTOM_ROLES) throw new RolesRefusal(`An organisation can have up to ${MAX_CUSTOM_ROLES} active roles. Archive one first.`);
}

const joined = (permissions: readonly string[]) => (permissions.length ? permissions.join(",") : null);

export async function createOrganisationRole(
  ctx: RolesContext,
  input: { name: string; description: string; permissions: readonly OrgPermission[] },
): Promise<RolesResult<{ roleId: string }>> {
  if (!(await actorHolds(ctx, "members.roles"))) return fail(NO_ROLES_PERMISSION);
  const permissions = grantableOrgPermissions(input.permissions);
  return run(async () => {
    const role = await prisma.$transaction(async (tx) => {
      await lockOrganisation(tx, ctx.organisationId);
      await assertRoomForRole(tx, ctx);
      await assertNameFree(tx, ctx, input.name);
      const created = await tx.organisationRole.create({
        data: { organisationId: ctx.organisationId, name: input.name, description: input.description, permissions },
        select: { id: true },
      });
      await recordAuditEvent({
        action: "ORGANISATION_ROLE_CREATED",
        actorUserId: ctx.actorUserId,
        organisationId: ctx.organisationId,
        targetType: "OrganisationRole",
        targetId: created.id,
        metadata: { permissions: joined(permissions) },
        client: tx,
      });
      return created;
    });
    return { ok: true, data: { roleId: role.id } };
  }, ROLE_NAME_TAKEN);
}

export async function updateOrganisationRole(
  ctx: RolesContext,
  input: { roleId: string; name: string; description: string; permissions: readonly OrgPermission[]; expectedUpdatedAt: Date },
): Promise<RolesResult<{ gained: OrgPermission[]; lost: OrgPermission[]; members: number }>> {
  if (!(await actorHolds(ctx, "members.roles"))) return fail(NO_ROLES_PERMISSION);
  const permissions = grantableOrgPermissions(input.permissions);
  return run(async () => {
    const result = await prisma.$transaction(async (tx) => {
      const role = await lockRole(tx, ctx, input.roleId);
      if (role.archivedAt) throw new RolesRefusal("Restore this role before editing it.");
      // The diff the owner confirmed was computed from this version.
      if (role.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()) {
        throw new RolesRefusal("This role changed since you opened it. Reload the page to see the latest version.", true);
      }
      await assertNameFree(tx, ctx, input.name, role.id);
      const { gained, lost } = diffOrgPermissions(grantableOrgPermissions(role.permissions), permissions);
      await tx.organisationRole.update({ where: { id: role.id }, data: { name: input.name, description: input.description, permissions } });
      const holders = await tx.membership.findMany({ where: { organisationId: ctx.organisationId, customRoleId: role.id }, select: { userId: true } });
      // What the holders set up with a permission the role no longer gives stops with it.
      // A holder never keeps webhooks.manage (not grantable), so their endpoints pause too.
      const holderAfter = orgPermissionsFor({ role: "MEMBER", organisationId: ctx.organisationId, customRole: { organisationId: ctx.organisationId, permissions, archivedAt: null } });
      const cleaned = await cleanUpLostPermissions(tx, { organisationId: ctx.organisationId, userIds: holders.map((holder) => holder.userId), lost: lostAfterChange(lost, holderAfter), reason: "role_changed", actorUserId: ctx.actorUserId });
      await recordAuditEvent({
        action: "ORGANISATION_ROLE_UPDATED",
        actorUserId: ctx.actorUserId,
        organisationId: ctx.organisationId,
        targetType: "OrganisationRole",
        targetId: role.id,
        metadata: { gained: joined(gained), lost: joined(lost), members: holders.length, ...nonZeroAccessLossMetadata(cleaned), invitesRevoked: cleaned.invitesRevoked },
        client: tx,
      });
      return { gained, lost, members: holders.length };
    }, MEMBERSHIP_CHANGE_TRANSACTION);
    return { ok: true, data: result };
  }, ROLE_NAME_TAKEN);
}

/**
 * Archiving ends the role everywhere: every member holding it goes back to
 * the plain Member role, and pending invites carrying it will add a plain
 * Member. The role row stays (with its name and permissions) so it can be
 * restored, without its members.
 */
export async function archiveOrganisationRole(ctx: RolesContext, input: { roleId: string }): Promise<RolesResult<{ members: number }>> {
  if (!(await actorHolds(ctx, "members.roles"))) return fail(NO_ROLES_PERMISSION);
  return run(async () => {
    const members = await prisma.$transaction(async (tx) => {
      const role = await lockRole(tx, ctx, input.roleId);
      if (role.archivedAt) return 0;
      const holders = await tx.membership.findMany({ where: { organisationId: ctx.organisationId, customRoleId: role.id }, select: { userId: true } });
      await tx.membership.updateMany({ where: { organisationId: ctx.organisationId, customRoleId: role.id }, data: { customRoleId: null } });
      await tx.organisationInvite.updateMany({ where: { organisationId: ctx.organisationId, customRoleId: role.id, usedAt: null }, data: { customRoleId: null } });
      await tx.organisationRole.update({ where: { id: role.id }, data: { archivedAt: new Date() } });
      const cleaned = await cleanUpLostPermissions(tx, { organisationId: ctx.organisationId, userIds: holders.map((holder) => holder.userId), lost: lostAfterChange(grantableOrgPermissions(role.permissions), orgPermissionsFor({ role: "MEMBER", organisationId: ctx.organisationId, customRole: null })), reason: "role_changed", actorUserId: ctx.actorUserId });
      await recordAuditEvent({
        action: "ORGANISATION_ROLE_ARCHIVED",
        actorUserId: ctx.actorUserId,
        organisationId: ctx.organisationId,
        targetType: "OrganisationRole",
        targetId: role.id,
        metadata: { members: holders.length, ...nonZeroAccessLossMetadata(cleaned), invitesRevoked: cleaned.invitesRevoked },
        client: tx,
      });
      return holders.length;
    }, MEMBERSHIP_CHANGE_TRANSACTION);
    return { ok: true, data: { members } };
  }, ROLE_NAME_TAKEN);
}

export async function restoreOrganisationRole(ctx: RolesContext, input: { roleId: string }): Promise<RolesResult> {
  if (!(await actorHolds(ctx, "members.roles"))) return fail(NO_ROLES_PERMISSION);
  return run(async () => {
    await prisma.$transaction(async (tx) => {
      await lockOrganisation(tx, ctx.organisationId);
      const role = await lockRole(tx, ctx, input.roleId);
      if (!role.archivedAt) return;
      await assertRoomForRole(tx, ctx);
      await assertNameFree(tx, ctx, role.name, role.id, RESTORE_NAME_TAKEN);
      await tx.organisationRole.update({ where: { id: role.id }, data: { archivedAt: null } });
      await recordAuditEvent({
        action: "ORGANISATION_ROLE_RESTORED",
        actorUserId: ctx.actorUserId,
        organisationId: ctx.organisationId,
        targetType: "OrganisationRole",
        targetId: role.id,
        client: tx,
      });
    });
    return { ok: true, data: undefined };
  }, RESTORE_NAME_TAKEN);
}

/**
 * Change a member's role: Admin, or Member with or without a custom role.
 * Owner only (`members.roles`); the owner's own role never changes here.
 * A custom role is for the Member role only (a CHECK enforces it too), and
 * must be active and belong to this organisation. What the person set up
 * with a permission they lose stops with it (lib/core/memberAccessCleanup.ts).
 */
export async function setMemberRole(
  ctx: RolesContext,
  input: { targetUserId: string; role: Extract<MembershipRole, "ADMIN" | "MEMBER">; customRoleId: string | null },
): Promise<RolesResult<{ gained: OrgPermission[]; lost: OrgPermission[] }>> {
  if (!(await actorHolds(ctx, "members.roles"))) return fail("Only the organisation owner can change roles.");
  if (input.role === "ADMIN" && input.customRoleId) return fail("Custom roles are for members. Admins already hold every permission a custom role can give.");
  return run(async () => {
    const result = await prisma.$transaction(async (tx) => {
      // Same lock as removal and leaving, so a role change can't race them.
      await lockUserRow(tx, input.targetUserId);
      const target = await tx.membership.findUnique({
        where: { userId_organisationId: { userId: input.targetUserId, organisationId: ctx.organisationId } },
        include: { customRole: { select: { organisationId: true, permissions: true, archivedAt: true } } },
      });
      if (!target) throw new RolesRefusal("Member not found.");
      if (target.role === "OWNER") throw new RolesRefusal("The owner role cannot be changed here.");
      let customRole: { organisationId: string; permissions: string[]; archivedAt: Date | null } | null = null;
      if (input.customRoleId) {
        const role = await lockRole(tx, ctx, input.customRoleId, "share");
        if (role.archivedAt) throw new RolesRefusal("That role is archived. Restore it before assigning it.");
        customRole = { organisationId: role.organisationId, permissions: role.permissions, archivedAt: null };
      }
      const before = orgPermissionsFor(target);
      const after = orgPermissionsFor({ role: input.role, organisationId: ctx.organisationId, customRole });
      const { gained, lost } = diffOrgPermissions(before, after);
      if (target.role === input.role && target.customRoleId === input.customRoleId) return { gained, lost };
      await tx.membership.update({ where: { id: target.id }, data: { role: input.role, customRoleId: input.customRoleId } });
      // What the person set up with a permission they no longer hold stops with it.
      const cleaned = await cleanUpLostPermissions(tx, { organisationId: ctx.organisationId, userIds: [target.userId], lost: lostAfterChange(lost, after), reason: "role_changed", actorUserId: ctx.actorUserId });
      await recordAuditEvent({
        action: "MEMBERSHIP_ROLE_CHANGED",
        actorUserId: ctx.actorUserId,
        organisationId: ctx.organisationId,
        targetType: "membership",
        targetId: target.id,
        metadata: { role: input.role, customRoleId: input.customRoleId, gained: joined(gained), lost: joined(lost), ...nonZeroAccessLossMetadata(cleaned) },
        client: tx,
      });
      return { gained, lost };
    }, MEMBERSHIP_CHANGE_TRANSACTION);
    return { ok: true, data: { gained: result.gained, lost: result.lost } };
  }, ROLE_NAME_TAKEN);
}

export async function createCollaboratorPreset(
  ctx: RolesContext,
  input: { name: string; permissions: readonly EventPermission[] },
): Promise<RolesResult<{ presetId: string }>> {
  if (!(await actorHolds(ctx, "events.collaborators"))) return fail(NO_PRESETS_PERMISSION);
  return run(async () => {
    const preset = await prisma.$transaction(async (tx) => {
      await lockOrganisation(tx, ctx.organisationId);
      const count = await tx.collaboratorPreset.count({ where: { organisationId: ctx.organisationId } });
      if (count >= MAX_COLLABORATOR_PRESETS) throw new RolesRefusal(`An organisation can save up to ${MAX_COLLABORATOR_PRESETS} presets. Delete one first.`);
      const created = await tx.collaboratorPreset.create({
        data: { organisationId: ctx.organisationId, name: input.name, permissions: orderedGrants(input.permissions) },
        select: { id: true },
      });
      await recordAuditEvent({ action: "COLLABORATOR_PRESET_CREATED", actorUserId: ctx.actorUserId, organisationId: ctx.organisationId, targetType: "CollaboratorPreset", targetId: created.id, client: tx });
      return created;
    });
    return { ok: true, data: { presetId: preset.id } };
  }, "Another preset already has that name.");
}

export async function updateCollaboratorPreset(
  ctx: RolesContext,
  input: { presetId: string; name: string; permissions: readonly EventPermission[] },
): Promise<RolesResult> {
  if (!(await actorHolds(ctx, "events.collaborators"))) return fail(NO_PRESETS_PERMISSION);
  return run(async () => {
    const updated = await prisma.collaboratorPreset.updateMany({
      where: { id: input.presetId, organisationId: ctx.organisationId },
      data: { name: input.name, permissions: orderedGrants(input.permissions) },
    });
    if (updated.count === 0) return fail("Preset not found.");
    await recordAuditEvent({ action: "COLLABORATOR_PRESET_UPDATED", actorUserId: ctx.actorUserId, organisationId: ctx.organisationId, targetType: "CollaboratorPreset", targetId: input.presetId });
    return { ok: true, data: undefined };
  }, "Another preset already has that name.");
}

/** Deleting a preset changes nobody's access: grants never link back to it. */
export async function deleteCollaboratorPreset(ctx: RolesContext, input: { presetId: string }): Promise<RolesResult> {
  if (!(await actorHolds(ctx, "events.collaborators"))) return fail(NO_PRESETS_PERMISSION);
  const deleted = await prisma.collaboratorPreset.deleteMany({ where: { id: input.presetId, organisationId: ctx.organisationId } });
  if (deleted.count === 0) return fail("Preset not found.");
  await recordAuditEvent({ action: "COLLABORATOR_PRESET_DELETED", actorUserId: ctx.actorUserId, organisationId: ctx.organisationId, targetType: "CollaboratorPreset", targetId: input.presetId });
  return { ok: true, data: undefined };
}
