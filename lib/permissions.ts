import type { Membership, MembershipRole, Prisma } from "@prisma/client";
import { notFound, redirect } from "next/navigation";
import { cookies } from "next/headers";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { hasValidSuperAdminMfaProof, SUPER_ADMIN_MFA_COOKIE } from "@/lib/superAdminMfa";
import type { Session } from "next-auth";
import { BUILT_IN_ROLE_PERMISSIONS, CUSTOM_ROLE_GRANT_SELECT, hasAnyOrgPermission, hasOrgPermission, isGrantableOrgPermission, type CustomRoleGrant, type OrgPermission } from "@/lib/permissionCatalogue";

export { hasAnyOrgPermission, hasOrgPermission, orgPermissionsCoverGrant, orgPermissionsFor } from "@/lib/permissionCatalogue";
export type { OrgPermission } from "@/lib/permissionCatalogue";

/** A membership with the custom role that decides its permissions (`getMembership`). */
export type OrgMembership = Membership & { customRole: CustomRoleGrant | null };

/**
 * The caller's membership with its custom role, read from the database for
 * every request so a role or permission change applies at once.
 */
export async function getMembership(
  userId: string,
  organisationId: string,
): Promise<OrgMembership | null> {
  return prisma.membership.findUnique({
    where: {
      userId_organisationId: { userId, organisationId },
    },
    include: { customRole: CUSTOM_ROLE_GRANT_SELECT },
  });
}

/**
 * The memberships of one organisation that hold a permission, as a Prisma
 * filter: the built-in roles that include it, plus members whose active
 * custom role of the same organisation lists it (never for a non-grantable
 * permission). Mirrors `orgPermissionsFor` for queries over many people.
 */
export function membershipsHoldingWhere(organisationId: string, permission: OrgPermission): Prisma.MembershipWhereInput {
  const roles = (Object.keys(BUILT_IN_ROLE_PERMISSIONS) as MembershipRole[]).filter((role) => BUILT_IN_ROLE_PERMISSIONS[role].has(permission));
  const branches: Prisma.MembershipWhereInput[] = [{ role: { in: roles } }];
  if (isGrantableOrgPermission(permission)) {
    branches.push({ role: "MEMBER", customRole: { is: { organisationId, archivedAt: null, permissions: { has: permission } } } });
  }
  return { organisationId, OR: branches };
}

/** Read from the database for mutation gates; session JWTs can be stale. */
export async function isUserEmailVerified(userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { emailVerified: true } });
  return user?.emailVerified != null;
}

/*
 * Organisation-level checks go through the permission catalogue
 * (lib/permissionCatalogue.ts, docs/PERMISSIONS.md): `hasOrgPermission` with
 * a membership from `getMembership`, so custom roles count. There is no
 * role-rank helper on purpose: a check names the permission it needs. The
 * helpers below are one-line wrappers kept so existing call sites read the same.
 */

/** Edit, clone and delete every event, series and event group — `events.manage`. */
export function canManageEvents(m: OrgMembership | null): boolean {
  return hasOrgPermission(m, "events.manage");
}

/** Create events, series and event groups — `events.create`. */
export function canCreateEvents(m: OrgMembership | null): boolean {
  return hasOrgPermission(m, "events.create");
}

/** Publish, set PUBLISHED/HIDDEN on create or update — `events.publish`. */
export function canPublishEvents(m: OrgMembership | null): boolean {
  return hasOrgPermission(m, "events.publish");
}

/** Outgoing webhooks: endpoints, secrets, tests and delivery logs — `webhooks.manage` (OWNER or ADMIN; never part of a custom role). */
export function canManageWebhooks(m: OrgMembership | null): boolean {
  return hasOrgPermission(m, "webhooks.manage");
}

/** The organisation's email designs (docs/EMAIL_TEMPLATES.md) — `emailTemplates.manage`. */
export function canManageEmailTemplates(m: OrgMembership | null): boolean {
  return hasOrgPermission(m, "emailTemplates.manage");
}

/**
 * Integrations (docs/INTEGRATIONS.md): connections, syncs, Resync, disconnect —
 * `integrations.manage` (OWNER or ADMIN; never part of a custom role).
 */
export function canManageIntegrations(m: OrgMembership | null): boolean {
  return hasOrgPermission(m, "integrations.manage");
}

/** Change member roles, assign custom roles and remove admins — `members.roles` (OWNER only). */
export function canManageMembers(m: OrgMembership | null): boolean {
  return hasOrgPermission(m, "members.roles");
}

/** Machine API clients and credentials — `api.manage` (OWNER only). */
export function canManageApiAccess(m: OrgMembership | null): boolean {
  return hasOrgPermission(m, "api.manage");
}

/** The organisation's retention policy (docs/RETENTION.md) — `org.retention` (OWNER only). */
export function canManageRetention(m: OrgMembership | null): boolean {
  return hasOrgPermission(m, "org.retention");
}

/**
 * Removing guests' personal details for good: one event's shorter retention
 * period and an event group's personal-data removal — `guests.removeData`
 * (OWNER or ADMIN; never part of a custom role).
 */
export function canRemoveGuestData(m: OrgMembership | null): boolean {
  return hasOrgPermission(m, "guests.removeData");
}

/** Delete the organisation — `org.delete` (OWNER only). */
export function canDeleteOrg(m: OrgMembership | null): boolean {
  return hasOrgPermission(m, "org.delete");
}

export async function requireAuth(): Promise<Session & { user: { id: string } }> {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  return session as Session & { user: { id: string } };
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * The user's email when they are the configured, verified super-admin, else
 * null. Does not check the MFA step-up; pages use `requireSuperAdminMfa`.
 */
export async function superAdminEmailFor(userId: string): Promise<string | null> {
  const configured = process.env.SUPER_ADMIN_EMAIL;
  if (!configured) return null;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, emailVerified: true },
  });
  if (!user?.email || !user.emailVerified) return null;
  return normalizeEmail(user.email) === normalizeEmail(configured) ? user.email : null;
}

/**
 * Instance-wide super-admin gate.
 *
 * Access is granted only when `process.env.SUPER_ADMIN_EMAIL` is set and matches
 * the current signed-in user's email (case-insensitive).
 *
 * We return `notFound()` on mismatch to avoid leaking panel existence.
 */
export async function requireSuperAdmin(): Promise<
  Session & { user: { id: string; email: string } }
> {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");

  const userEmail = await superAdminEmailFor(session.user.id);
  if (!userEmail) notFound();

  return {
    ...session,
    user: { ...session.user, id: session.user.id, email: userEmail },
  } as Session & { user: { id: string; email: string } };
}

/**
 * Require a fresh, separate TOTP challenge for the instance-wide admin panel.
 * The proof is a short-lived, signed HttpOnly cookie bound to the current user,
 * session version and sign-in, so account/session revocation and signing out
 * invalidate it immediately.
 */
export async function requireSuperAdminMfa() {
  const session = await requireSuperAdmin();
  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { mfaEnabledAt: true, sessionVersion: true },
  });
  const proof = (await cookies()).get(SUPER_ADMIN_MFA_COOKIE)?.value;
  const authenticatedAt = (session as typeof session & { authenticatedAt?: number }).authenticatedAt;
  if (!user?.mfaEnabledAt || !hasValidSuperAdminMfaProof(proof, session.user.id, user.sessionVersion, authenticatedAt)) {
    redirect("/super-admin-mfa");
  }
  return session;
}

export type OrgAccessContext = {
  organisation: { id: string; slug: string; name: string };
  membership: OrgMembership;
  userId: string;
};

async function requireOrgMember(orgSlug: string): Promise<OrgAccessContext> {
  const session = await requireAuth();
  const org = await prisma.organisation.findUnique({
    where: { slug: orgSlug },
  });
  if (!org) redirect("/dashboard");

  const membership = await getMembership(session.user.id, org.id);
  if (!membership) redirect("/dashboard");

  return {
    organisation: { id: org.id, slug: org.slug, name: org.name },
    membership,
    userId: session.user.id,
  };
}

/**
 * Organisation membership holding at least one of `permissions`
 * (lib/permissionCatalogue.ts). Non-members are redirected to the dashboard,
 * members without the permission to the organisation.
 */
export async function requireOrgPermission(
  orgSlug: string,
  permissions: OrgPermission | readonly OrgPermission[],
): Promise<OrgAccessContext> {
  const access = await requireOrgMember(orgSlug);
  const wanted = typeof permissions === "string" ? [permissions] : permissions;
  if (!hasAnyOrgPermission(access.membership, wanted)) redirect(`/dashboard/${orgSlug}`);
  return access;
}

export async function requireOrgMembership(
  orgSlug: string,
): Promise<OrgAccessContext> {
  return requireOrgPermission(orgSlug, "org.view");
}

/** Dashboard access may also be granted by an event/series collaborator assignment. */
export async function requireOrgDashboardAccess(orgSlug: string): Promise<Omit<OrgAccessContext, "membership"> & { membership: OrgMembership | null; isCollaborator: boolean }> {
  const session = await requireAuth();
  const org = await prisma.organisation.findUnique({ where: { slug: orgSlug } });
  if (!org) redirect("/dashboard");
  const membership = await getMembership(session.user.id, org.id);
  if (membership) return { organisation: { id: org.id, slug: org.slug, name: org.name }, membership, userId: session.user.id, isCollaborator: false };
  const grant = await prisma.eventCollaborator.findFirst({ where: { userId: session.user.id, OR: [{ event: { organisationId: org.id } }, { series: { organisationId: org.id } }] }, select: { id: true } });
  if (!grant) redirect("/dashboard");
  return { organisation: { id: org.id, slug: org.slug, name: org.name }, membership: null, userId: session.user.id, isCollaborator: true };
}
