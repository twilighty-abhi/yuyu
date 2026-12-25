import type { Membership, MembershipRole } from "@prisma/client";
import { notFound, redirect } from "next/navigation";
import { cookies } from "next/headers";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { hasValidSuperAdminMfaProof, SUPER_ADMIN_MFA_COOKIE } from "@/lib/superAdminMfa";
import type { Session } from "next-auth";
import { hasOrgPermission } from "@/lib/permissionCatalogue";

export { hasOrgPermission } from "@/lib/permissionCatalogue";
export type { OrgPermission } from "@/lib/permissionCatalogue";

const roleRank: Record<MembershipRole, number> = {
  MEMBER: 0,
  ADMIN: 1,
  OWNER: 2,
};

export async function getMembership(
  userId: string,
  organisationId: string,
): Promise<Membership | null> {
  return prisma.membership.findUnique({
    where: {
      userId_organisationId: { userId, organisationId },
    },
  });
}

/** Read from the database for mutation gates; session JWTs can be stale. */
export async function isUserEmailVerified(userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { emailVerified: true } });
  return user?.emailVerified != null;
}

export function hasRoleAtLeast(
  role: MembershipRole,
  min: MembershipRole,
): boolean {
  return roleRank[role] >= roleRank[min];
}

export function isOrgAdmin(role: MembershipRole): boolean {
  return role === "OWNER" || role === "ADMIN";
}

/*
 * Organisation-level checks go through the permission catalogue
 * (lib/permissionCatalogue.ts, docs/PERMISSIONS.md). The helpers below are
 * one-line wrappers kept so existing call sites read the same.
 */

/** Create, edit, delete events and manage attendees — `events.manage` (OWNER or ADMIN). */
export function canManageEvents(m: Membership | null): boolean {
  return hasOrgPermission(m, "events.manage");
}

/**
 * @deprecated Use canManageEvents. Besides creating events it also guards
 * editing, cloning and deleting them, so it checks `events.manage`, the
 * stronger permission; creation call sites move to `events.create` with
 * custom roles.
 */
export function canCreateEvent(m: Membership | null): m is Membership {
  return m != null && hasOrgPermission(m, "events.manage");
}

/** Publish, set PUBLISHED/HIDDEN on create or update — `events.publish` (OWNER or ADMIN). */
export function canPublishEvents(m: Membership | null): boolean {
  return hasOrgPermission(m, "events.publish");
}

/** Outgoing webhooks: endpoints, secrets, tests and delivery logs — `webhooks.manage` (OWNER or ADMIN). */
export function canManageWebhooks(m: Membership | null): boolean {
  return hasOrgPermission(m, "webhooks.manage");
}

/** The organisation's email designs (docs/EMAIL_TEMPLATES.md) — `emailTemplates.manage` (OWNER or ADMIN). */
export function canManageEmailTemplates(m: Membership | null): boolean {
  return hasOrgPermission(m, "emailTemplates.manage");
}

/** Integrations (docs/INTEGRATIONS.md): connections, syncs, Resync, disconnect — `integrations.manage` (OWNER or ADMIN). */
export function canManageIntegrations(m: Pick<Membership, "role"> | null): boolean {
  return hasOrgPermission(m, "integrations.manage");
}

/** Change member roles and remove admins — `members.roles` (OWNER only). */
export function canManageMembers(m: Membership | null): boolean {
  return hasOrgPermission(m, "members.roles");
}

/** Machine API clients and credentials — `api.manage` (OWNER only). */
export function canManageApiAccess(m: Membership | null): boolean {
  return hasOrgPermission(m, "api.manage");
}

/** Delete the organisation — `org.delete` (OWNER only). */
export function canDeleteOrg(m: Membership | null): boolean {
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
  membership: Membership;
  userId: string;
};

export async function requireOrgRole(
  orgSlug: string,
  minRole: MembershipRole,
): Promise<OrgAccessContext> {
  const session = await requireAuth();
  const org = await prisma.organisation.findUnique({
    where: { slug: orgSlug },
  });
  if (!org) redirect("/dashboard");

  const membership = await getMembership(session.user.id, org.id);
  if (!membership) redirect("/dashboard");
  if (!hasRoleAtLeast(membership.role, minRole)) {
    redirect(`/dashboard/${orgSlug}`);
  }

  return {
    organisation: { id: org.id, slug: org.slug, name: org.name },
    membership,
    userId: session.user.id,
  };
}

export async function requireOrgMembership(
  orgSlug: string,
): Promise<OrgAccessContext> {
  return requireOrgRole(orgSlug, "MEMBER");
}

/** Dashboard access may also be granted by an event/series collaborator assignment. */
export async function requireOrgDashboardAccess(orgSlug: string): Promise<Omit<OrgAccessContext, "membership"> & { membership: Membership | null; isCollaborator: boolean }> {
  const session = await requireAuth();
  const org = await prisma.organisation.findUnique({ where: { slug: orgSlug } });
  if (!org) redirect("/dashboard");
  const membership = await getMembership(session.user.id, org.id);
  if (membership) return { organisation: { id: org.id, slug: org.slug, name: org.name }, membership, userId: session.user.id, isCollaborator: false };
  const grant = await prisma.eventCollaborator.findFirst({ where: { userId: session.user.id, OR: [{ event: { organisationId: org.id } }, { series: { organisationId: org.id } }] }, select: { id: true } });
  if (!grant) redirect("/dashboard");
  return { organisation: { id: org.id, slug: org.slug, name: org.name }, membership: null, userId: session.user.id, isCollaborator: true };
}
