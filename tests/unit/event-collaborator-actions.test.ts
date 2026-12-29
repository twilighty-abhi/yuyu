import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventPermission } from "@prisma/client";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  orgFind: vi.fn(),
  membership: vi.fn(),
  deleteMany: vi.fn(),
  updateMany: vi.fn(),
  inviteDeleteMany: vi.fn(),
  findFirst: vi.fn(),
  rateLimited: vi.fn(),
  recentSignIn: vi.fn(),
  audit: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/permissions", async () => {
  const catalogue = await import("@/lib/permissionCatalogue");
  return { getMembership: mocks.membership, hasOrgPermission: catalogue.hasOrgPermission, orgPermissionsFor: catalogue.orgPermissionsFor, orgPermissionsCoverGrant: catalogue.orgPermissionsCoverGrant };
});
vi.mock("@/lib/audit", () => ({ recordAuditEvent: mocks.audit }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: mocks.rateLimited }));
vi.mock("@/lib/reauth", () => ({ hasRecentAuthentication: mocks.recentSignIn }));
vi.mock("@/lib/db", () => {
  const prisma: Record<string, unknown> = {
    organisation: { findUnique: mocks.orgFind },
    eventCollaborator: { deleteMany: mocks.deleteMany, updateMany: mocks.updateMany, findFirst: mocks.findFirst },
    eventCollaboratorInvite: { deleteMany: mocks.inviteDeleteMany },
    // The permission is read again inside the transaction (memberStillHolds).
    membership: { findUnique: async () => ({ role: "ADMIN", organisationId: "org_a", customRoleId: null, customRole: null }) },
    $queryRaw: async () => [],
  };
  prisma.$transaction = (fn: (tx: unknown) => unknown) => fn(prisma);
  return { prisma };
});
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { cancelEventCollaboratorInvite, createEventCollaboratorInvite, revokeEventCollaborator, updateEventCollaboratorPermissions } from "@/app/actions/event-collaborators";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: "admin_1" } });
  mocks.orgFind.mockResolvedValue({ id: "org_a", slug: "org-a" });
  mocks.membership.mockResolvedValue({ role: "ADMIN" });
  mocks.deleteMany.mockResolvedValue({ count: 1 });
  mocks.updateMany.mockResolvedValue({ count: 1 });
  mocks.inviteDeleteMany.mockResolvedValue({ count: 1 });
  mocks.findFirst.mockResolvedValue({ id: "grant_found", user: { email: "Helper@Example.test" } });
  mocks.rateLimited.mockResolvedValue(false);
  mocks.recentSignIn.mockResolvedValue(true);
});

describe("event collaborator tenant binding", () => {
  it("binds event collaborator revocation to the authorised organisation", async () => {
    await expect(revokeEventCollaborator({ organisationSlug: "org-a", eventId: "event_b", collaboratorId: "grant_b" }))
      .resolves.toEqual({ ok: true });
    expect(mocks.findFirst).toHaveBeenCalledWith({
      where: { id: "grant_b", eventId: "event_b", event: { organisationId: "org_a" } },
      select: { id: true, user: { select: { email: true } } },
    });
    expect(mocks.deleteMany).toHaveBeenCalledWith({ where: { id: "grant_found" } });
  });

  it("retires the revoked co-organiser's unused invites for that event in the same transaction", async () => {
    await expect(revokeEventCollaborator({ organisationSlug: "org-a", eventId: "event_b", collaboratorId: "grant_b" }))
      .resolves.toEqual({ ok: true });
    expect(mocks.inviteDeleteMany).toHaveBeenCalledWith({ where: {
      eventId: "event_b",
      email: { equals: "Helper@Example.test", mode: "insensitive" },
      usedAt: null,
    } });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "EVENT_COLLABORATOR_REVOKED", metadata: { invitesRevoked: 1 } }));
  });

  it("reports a collaborator from another organisation as not found and deletes nothing", async () => {
    mocks.findFirst.mockResolvedValueOnce(null);
    await expect(revokeEventCollaborator({ organisationSlug: "org-a", eventId: "event_b", collaboratorId: "grant_b" }))
      .resolves.toEqual({ ok: false, error: "Collaborator not found." });
    expect(mocks.deleteMany).not.toHaveBeenCalled();
    expect(mocks.inviteDeleteMany).not.toHaveBeenCalled();
  });

  it("binds series collaborator permission changes to the authorised organisation", async () => {
    await expect(updateEventCollaboratorPermissions({
      organisationSlug: "org-a",
      eventSeriesId: "series_b",
      collaboratorId: "grant_b",
      permissions: [EventPermission.EDIT_DETAILS],
    })).resolves.toEqual({ ok: true });
    expect(mocks.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "grant_b", eventSeriesId: "series_b", series: { organisationId: "org_a" } },
    }));
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { id: "grant_found" },
      data: { permissions: [EventPermission.EDIT_DETAILS], grantedByUserId: "admin_1", updatedAt: expect.any(Date) },
    });
    expect(mocks.inviteDeleteMany).toHaveBeenCalledWith({ where: expect.objectContaining({ eventSeriesId: "series_b", usedAt: null }) });
  });

  it("grants JUDGE on a one-off event but never on a series, and refuses duplicates", async () => {
    await expect(updateEventCollaboratorPermissions({
      organisationSlug: "org-a",
      eventId: "event_a",
      collaboratorId: "grant_a",
      permissions: [EventPermission.JUDGE],
    })).resolves.toEqual({ ok: true });
    expect(mocks.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { permissions: [EventPermission.JUDGE], grantedByUserId: "admin_1", updatedAt: expect.any(Date) } }));

    mocks.updateMany.mockClear();
    await expect(updateEventCollaboratorPermissions({
      organisationSlug: "org-a",
      eventSeriesId: "series_a",
      collaboratorId: "grant_a",
      permissions: [EventPermission.JUDGE],
    })).resolves.toEqual({ ok: false, error: "Invalid collaborator permissions." });
    await expect(updateEventCollaboratorPermissions({
      organisationSlug: "org-a",
      eventId: "event_a",
      collaboratorId: "grant_a",
      permissions: [EventPermission.CHECK_IN, EventPermission.CHECK_IN],
    })).resolves.toEqual({ ok: false, error: "Invalid collaborator permissions." });
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("grants MANAGE_SPONSORS on a one-off event but never on a series (docs/SPONSOR_PORTAL.md)", async () => {
    await expect(updateEventCollaboratorPermissions({
      organisationSlug: "org-a",
      eventId: "event_a",
      collaboratorId: "grant_a",
      permissions: [EventPermission.MANAGE_SPONSORS],
    })).resolves.toEqual({ ok: true });
    mocks.updateMany.mockClear();
    await expect(updateEventCollaboratorPermissions({
      organisationSlug: "org-a",
      eventSeriesId: "series_a",
      collaboratorId: "grant_a",
      permissions: [EventPermission.EDIT_DETAILS, EventPermission.MANAGE_SPONSORS],
    })).resolves.toEqual({ ok: false, error: "Invalid collaborator permissions." });
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("needs a recent sign-in, checked before any budget, to give, change or end a co-organiser's access", async () => {
    const revoke = { organisationSlug: "org-a", eventId: "event_b", collaboratorId: "grant_b" };
    const change = { ...revoke, permissions: [EventPermission.CHECK_IN] };
    const invite = { organisationSlug: "org-a", eventId: "event_b", email: "new@example.test", permissions: [EventPermission.CHECK_IN] };
    mocks.recentSignIn.mockResolvedValue(false);
    const stale = { ok: false, error: "For security, sign in again before changing co-organisers' access.", reauthRequired: true };
    await expect(revokeEventCollaborator(revoke)).resolves.toEqual(stale);
    await expect(updateEventCollaboratorPermissions(change)).resolves.toEqual(stale);
    await expect(createEventCollaboratorInvite(invite)).resolves.toEqual(stale);
    // A stale session spends no budget.
    expect(mocks.rateLimited).not.toHaveBeenCalled();

    mocks.recentSignIn.mockResolvedValue(true);
    mocks.rateLimited.mockResolvedValue(true);
    const limited = { ok: false, error: "Too many changes. Please try again later." };
    await expect(revokeEventCollaborator(revoke)).resolves.toEqual(limited);
    await expect(updateEventCollaboratorPermissions(change)).resolves.toEqual(limited);
    // Removing and changing access never use the invite budget.
    expect(mocks.rateLimited.mock.calls.map((call) => call[0])).toEqual(["action", "action"]);
    await expect(createEventCollaboratorInvite(invite)).resolves.toEqual({ ok: false, error: "Too many invite requests. Please try again later." });
    expect(mocks.rateLimited).toHaveBeenLastCalledWith("invite", "admin_1");
    expect(mocks.deleteMany).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
    // A non-admin is told they lack permission before anything else.
    mocks.membership.mockResolvedValueOnce({ role: "MEMBER" });
    await expect(revokeEventCollaborator(revoke)).resolves.toEqual({ ok: false, error: "You do not have permission." });
  });

  it("cancels only unused invites of an event in the authorised organisation", async () => {
    await expect(cancelEventCollaboratorInvite({ organisationSlug: "org-a", eventId: "event_b", inviteId: "invite_b" }))
      .resolves.toEqual({ ok: true });
    expect(mocks.inviteDeleteMany).toHaveBeenCalledWith({ where: {
      id: "invite_b",
      usedAt: null,
      eventId: "event_b",
      event: { organisationId: "org_a" },
    } });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "EVENT_COLLABORATOR_INVITE_CANCELLED", targetId: "invite_b" }));
  });

  it("refuses to cancel invites for non-admins and reports invites that are gone", async () => {
    mocks.membership.mockResolvedValueOnce({ role: "MEMBER" });
    await expect(cancelEventCollaboratorInvite({ organisationSlug: "org-a", eventId: "event_b", inviteId: "invite_b" }))
      .resolves.toEqual({ ok: false, error: "You do not have permission." });
    expect(mocks.inviteDeleteMany).not.toHaveBeenCalled();

    mocks.inviteDeleteMany.mockResolvedValueOnce({ count: 0 });
    await expect(cancelEventCollaboratorInvite({ organisationSlug: "org-a", eventSeriesId: "series_b", inviteId: "used_invite" }))
      .resolves.toEqual({ ok: false, error: "Invite not found or already accepted." });
  });
});
