import "server-only";

import crypto from "crypto";
import { MembershipRole, Prisma, RsvpStatus } from "@prisma/client";
import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import type { ActionResult } from "@/app/actions/org";
import { recordAuditEvent } from "@/lib/audit";
import { consumeMfaCode, consumeRecoveryCode, decryptMfaSecret } from "@/lib/mfa";
import { attemptSecondFactor, mfaLockedMessage } from "@/lib/mfaLockout";
import { revokeUserBoundCredentials } from "@/lib/core/accountSecurity";
import { endMembershipAccess, nonZeroAccessLossMetadata } from "@/lib/core/memberAccessCleanup";
import { enqueueAccountDeletionScheduled, enqueueCrewRemovedNotices, type CrewRemovedNoticePayload } from "@/lib/accountLifecycleMail";
import { purgeOrganisationUploads, releaseUploads } from "@/lib/uploadCleanup";
import { anonymiseBookings, anonymiseRegistrations, deleteForUser } from "@/lib/personalData/run";
import { cancelRsvpForUser } from "@/lib/core/rsvpCancel";
import { removeCrewMember } from "@/lib/core/crew";
import { logOpsError } from "@/lib/opsAlerts";

/*
 * Self-service account deletion (roadmap 2.2, docs/ACCOUNT_DELETION.md).
 *
 * Asking: the person signs in again (the caller checks that), gives their
 * second-factor code when MFA is on, clears every blocker, and confirms.
 * Sign-in stops at once (sessionVersion bump, web and app sessions revoked)
 * and an email with a "Keep my account" link says when the account goes.
 * After the grace period the scheduler cancels upcoming registrations through
 * lib/core/rsvpCancel.ts, removes crew places (telling the organisers),
 * anonymises what is left through the personal data registry and deletes the
 * `User` row, whose cascades and set-nulls do the rest.
 *
 * The Keep my account link is a 256-bit random value, stored only as a
 * SHA-256 digest in VerificationToken (`keep-account:<userId>`), never logged
 * or audited, and valid until the deletion time.
 */

export const ACCOUNT_DELETION_GRACE_DAYS = 7;
const DAY_MS = 86_400_000;
/** Accounts the scheduler deletes per pass; each runs its own transactions. */
export const ACCOUNT_DELETIONS_PER_PASS = 5;
/** An account whose deletion failed or had to wait is tried again after this long, not on every pass. */
export const ACCOUNT_DELETION_RETRY_MS = 30 * 60_000;
/** Deleting an organisation or a long registration history inside one transaction can take a while. */
const LONG_TRANSACTION = { timeout: 120_000, maxWait: 10_000 } as const;

export const KEEP_ACCOUNT_PREFIX = "keep-account:";
const keepAccountIdentifier = (userId: string) => `${KEEP_ACCOUNT_PREFIX}${userId}`;

/** Emailed link values: 32 random bytes as lowercase hex. */
export function generateLinkToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

export function hashLinkToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function isLinkTokenShape(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function appBaseUrl() {
  return (process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000").replace(/\/$/, "");
}

export function keepAccountUrl(token: string): string {
  return `${appBaseUrl()}/keep-account?token=${encodeURIComponent(token)}`;
}

export function deletionDueAt(requestedAt: Date): Date {
  return new Date(requestedAt.getTime() + ACCOUNT_DELETION_GRACE_DAYS * DAY_MS);
}

/* ---------- Blockers ---------- */

export type DeletionBlocker =
  /** The only owner of an organisation that has other members: remove them, or delete the organisation, first (no ownership hand-over exists yet). */
  | { kind: "sole-owner"; organisationId: string; organisationSlug: string; organisationName: string; otherMembers: number }
  /** A judging review started and not submitted while judging is open on an event the person can still judge. */
  | { kind: "open-judging-review"; organisationSlug: string; eventId: string; eventTitle: string; reviews: number };

/** An organisation the person owns alone with nobody else in it: deleting the account deletes it too, once confirmed by name. */
export type OwnedAloneOrganisation = { organisationId: string; organisationSlug: string; organisationName: string };

export type DeletionCheck = { blockers: DeletionBlocker[]; organisationsToDelete: OwnedAloneOrganisation[] };

type Client = Prisma.TransactionClient | typeof prisma;

/**
 * Who else owns each organisation this person owns. Owners whose own deletion
 * is pending don't count: they are leaving too, so two co-owners deleting
 * their accounts cannot leave an organisation with no owner. The request
 * holds a lock on each organisation row while it decides.
 */
async function ownershipCheck(client: Client, userId: string) {
  const owned = await client.membership.findMany({
    where: { userId, role: MembershipRole.OWNER },
    select: { organisation: { select: { id: true, slug: true, name: true } } },
    orderBy: { organisationId: "asc" },
  });
  const blockers: DeletionBlocker[] = [];
  const alone: OwnedAloneOrganisation[] = [];
  for (const { organisation } of owned) {
    const [otherOwners, otherMembers] = await Promise.all([
      client.membership.count({ where: { organisationId: organisation.id, role: MembershipRole.OWNER, userId: { not: userId }, user: { deleteScheduledAt: null } } }),
      client.membership.count({ where: { organisationId: organisation.id, userId: { not: userId } } }),
    ]);
    if (otherOwners > 0) continue;
    if (otherMembers > 0) blockers.push({ kind: "sole-owner", organisationId: organisation.id, organisationSlug: organisation.slug, organisationName: organisation.name, otherMembers });
    else alone.push({ organisationId: organisation.id, organisationSlug: organisation.slug, organisationName: organisation.name });
  }
  return { owned: owned.map(({ organisation }) => organisation.id), blockers, alone };
}

/**
 * Started, unsubmitted reviews on events whose judging is open, where the
 * person can still judge (a member of the organisation or a co-organiser of
 * the event). An organiser removing them as a judge clears the blocker.
 */
async function openReviewBlockers(client: Client, userId: string): Promise<DeletionBlocker[]> {
  const reviews = await client.judgeReview.findMany({
    where: {
      judgeUserId: userId,
      submittedAt: null,
      submission: {
        event: {
          judgingStatus: "OPEN",
          OR: [{ organisation: { memberships: { some: { userId } } } }, { collaborators: { some: { userId } } }],
        },
      },
    },
    select: { submission: { select: { event: { select: { id: true, title: true, organisation: { select: { slug: true } } } } } } },
    take: 500,
  });
  const byEvent = new Map<string, Extract<DeletionBlocker, { kind: "open-judging-review" }>>();
  for (const { submission: { event } } of reviews) {
    const existing = byEvent.get(event.id);
    if (existing) existing.reviews += 1;
    else byEvent.set(event.id, { kind: "open-judging-review", organisationSlug: event.organisation.slug, eventId: event.id, eventTitle: event.title, reviews: 1 });
  }
  return [...byEvent.values()];
}

/** What stands in the way of deleting this account, and which organisations would go with it. Read-only. */
export async function checkAccountDeletion(userId: string, client: Client = prisma): Promise<DeletionCheck> {
  const [ownership, reviews] = await Promise.all([ownershipCheck(client, userId), openReviewBlockers(client, userId)]);
  return { blockers: [...ownership.blockers, ...reviews], organisationsToDelete: ownership.alone };
}

export function describeBlocker(blocker: DeletionBlocker): string {
  if (blocker.kind === "sole-owner") {
    return `You're the only owner of ${blocker.organisationName}, which has ${blocker.otherMembers === 1 ? "another member" : `${blocker.otherMembers} other members`}. Remove the other members, or delete the organisation from its settings, first.`;
  }
  return `You have ${blocker.reviews === 1 ? "a judging review" : `${blocker.reviews} judging reviews`} for ${blocker.eventTitle} that you haven't submitted. Submit ${blocker.reviews === 1 ? "it" : "them"}, or ask an organiser to remove you as a judge.`;
}

/* ---------- Asking for deletion ---------- */

export const requestDeletionSchema = z
  .object({
    /** Authenticator or recovery code; required when two-step verification is on. */
    code: z.string().trim().max(32).optional(),
    /** Organisations the person owns alone and agreed to delete, each confirmed by typing its name. */
    deleteOrganisations: z.array(z.object({ organisationId: z.string().trim().min(1).max(64), confirmName: z.string().max(200) }).strict()).max(50).default([]),
    acknowledge: z.literal(true),
  })
  .strict();

const ALREADY_PENDING = "This account is already scheduled for deletion.";

type DeletionSource = { kind: "self" } | { kind: "support"; actorUserId: string };

function blockerError(blockers: DeletionBlocker[]): ActionResult<never> {
  return { ok: false, error: blockers.map(describeBlocker).join(" ") };
}

/**
 * The deletion itself after the checks: lock, re-check under the locks,
 * delete confirmed organisations, schedule, revoke sign-in, send the email
 * and audit. Shared by the person and by super-admin support.
 */
async function scheduleDeletion(userId: string, source: DeletionSource, confirmed: ReadonlyArray<{ organisationId: string; confirmName: string }>, now: Date): Promise<ActionResult<{ deleteAt: string }>> {
  const deleteAt = deletionDueAt(now);
  const keepToken = generateLinkToken();
  type Outcome = { kind: "error"; error: string } | { kind: "blocked"; blockers: DeletionBlocker[] } | { kind: "scheduled"; deleted: string[] };
  const outcome = await prisma.$transaction(async (tx): Promise<Outcome> => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    const user = await tx.user.findUnique({ where: { id: userId }, select: { email: true, deleteScheduledAt: true } });
    if (!user) return { kind: "error", error: "Account not found." };
    if (user.deleteScheduledAt) return { kind: "error", error: ALREADY_PENDING };
    // Lock every organisation the person owns (id order) before deciding, so
    // two co-owners deleting at once see each other's pending deletion.
    const ownedIds = (await tx.membership.findMany({ where: { userId, role: MembershipRole.OWNER }, select: { organisationId: true } })).map((row) => row.organisationId).sort();
    if (ownedIds.length > 0) await tx.$queryRaw`SELECT "id" FROM "Organisation" WHERE "id" = ANY(${ownedIds}::text[]) ORDER BY "id" FOR UPDATE`;
    const check = await checkAccountDeletion(userId, tx);
    if (check.blockers.length > 0) return { kind: "blocked", blockers: check.blockers };
    if (source.kind === "support" && check.organisationsToDelete.length > 0) {
      const names = check.organisationsToDelete.map((org) => org.organisationName).join(", ");
      return { kind: "error", error: `This person is the only member of ${names}. They must delete ${check.organisationsToDelete.length === 1 ? "it" : "them"} themselves, or ask for the account deletion from Account settings.` };
    }
    // Every organisation owned alone must be confirmed by its exact name, and nothing else may be named.
    const wanted = new Map(confirmed.map((entry) => [entry.organisationId, entry.confirmName.trim()]));
    for (const org of check.organisationsToDelete) {
      if (wanted.get(org.organisationId) !== org.organisationName.trim()) {
        return { kind: "error", error: `Type the name of ${org.organisationName} exactly to delete it with your account.` };
      }
    }
    if ([...wanted.keys()].some((id) => !check.organisationsToDelete.some((org) => org.organisationId === id))) {
      return { kind: "error", error: "Your organisations changed. Reload the page and try again." };
    }
    for (const org of check.organisationsToDelete) {
      // Kept at instance level (no organisationId): the organisation's own records go with it.
      await tx.auditEvent.create({ data: { action: "ORGANISATION_DELETED", actorUserId: userId, targetType: "organisation", targetId: org.organisationId, metadata: { context: "account_deletion" } } });
      await tx.organisation.delete({ where: { id: org.organisationId } });
    }
    await tx.user.update({
      where: { id: userId },
      data: { deleteRequestedAt: now, deleteScheduledAt: deleteAt, deleteAttemptedAt: null, pendingEmail: null, sessionVersion: { increment: 1 } },
    });
    // Web and app sessions and the personal calendar feed link stop at once.
    await revokeUserBoundCredentials(tx, userId);
    await tx.verificationToken.deleteMany({ where: { identifier: { in: [`mfa:${userId}`, `email-change:${userId}`, keepAccountIdentifier(userId)] } } });
    await tx.verificationToken.create({ data: { identifier: keepAccountIdentifier(userId), token: hashLinkToken(keepToken), expires: deleteAt } });
    if (user.email) {
      await enqueueAccountDeletionScheduled(tx, { to: user.email, userId, keepUrl: keepAccountUrl(keepToken), deleteAt: deleteAt.toISOString(), startedBySupport: source.kind === "support" });
    }
    await recordAuditEvent({
      action: "ACCOUNT_DELETION_REQUESTED",
      actorUserId: source.kind === "support" ? source.actorUserId : userId,
      targetType: "User",
      targetId: userId,
      metadata: { source: source.kind, organisationsDeleted: check.organisationsToDelete.length, deleteAt: deleteAt.toISOString() },
      client: tx,
    });
    return { kind: "scheduled", deleted: check.organisationsToDelete.map((org) => org.organisationId) };
  }, LONG_TRANSACTION);
  if (outcome.kind === "error") return { ok: false, error: outcome.error };
  if (outcome.kind === "blocked") return blockerError(outcome.blockers);
  // Stored files of deleted organisations (best effort; the hourly sweep catches the rest).
  for (const organisationId of outcome.deleted) await purgeOrganisationUploads(organisationId).catch(() => undefined);
  return { ok: true, data: { deleteAt: deleteAt.toISOString() } };
}

/**
 * The signed-in person asks for their account to be deleted. The caller has
 * checked the session, a recent sign-in and the rate limit.
 */
export async function requestAccountDeletion(userId: string, input: unknown, now: Date = new Date()): Promise<ActionResult<{ deleteAt: string }>> {
  const parsed = requestDeletionSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Confirm that you understand what deleting your account does." };
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, mfaSecretEncrypted: true, deleteScheduledAt: true } });
  if (!user) return { ok: false, error: "Account not found." };
  if (user.deleteScheduledAt) return { ok: false, error: ALREADY_PENDING };
  // Fail fast on blockers before a second-factor code is spent; re-checked under locks below.
  const preview = await checkAccountDeletion(userId);
  if (preview.blockers.length > 0) return blockerError(preview.blockers);

  if (user.mfaSecretEncrypted) {
    const code = parsed.data.code ?? "";
    if (!code || !user.email) return { ok: false, error: "Enter the code from your authenticator app, or a recovery code." };
    const email = user.email;
    const seed = user.mfaSecretEncrypted;
    // Counted with the account's other second-factor attempts (lib/mfaLockout.ts).
    const attempt = await attemptSecondFactor(userId, "delete_account", async () => {
      if (await consumeMfaCode(decryptMfaSecret(seed, { userId, purpose: "seed" }), email, code)) return true;
      return prisma.$transaction(async (tx) => {
        if (!(await consumeRecoveryCode(userId, code, tx))) return false;
        await tx.auditEvent.create({ data: { action: "MFA_RECOVERY_CODE_USED", actorUserId: userId, targetType: "User", targetId: userId, metadata: { context: "delete_account" } } });
        return true;
      });
    });
    if (attempt.status === "locked") return { ok: false, error: mfaLockedMessage(attempt.retryAfterSeconds) };
    if (attempt.status !== "ok") return { ok: false, error: "Invalid authenticator or recovery code." };
  }
  return scheduleDeletion(userId, { kind: "self" }, parsed.data.deleteOrganisations, now);
}

/** Super-admin support starts a deletion for someone; same blockers, no organisation is deleted. */
export async function startAccountDeletionForSupport(actorUserId: string, userId: string, now: Date = new Date()): Promise<ActionResult<{ deleteAt: string }>> {
  if (actorUserId === userId) return { ok: false, error: "Delete your own account from Account settings → Security." };
  return scheduleDeletion(userId, { kind: "support", actorUserId }, [], now);
}

/* ---------- Keeping the account ---------- */

/** The Keep my account link: cancels the pending deletion. The person then signs in as usual. */
export async function keepAccount(rawToken: unknown, now: Date = new Date()): Promise<ActionResult> {
  const INVALID = "This link is invalid or has expired. If your account has not been deleted yet, contact the people who run this site.";
  if (!isLinkTokenShape(rawToken)) return { ok: false, error: INVALID };
  const tokenHash = hashLinkToken(rawToken);
  const link = await prisma.verificationToken.findUnique({ where: { token: tokenHash }, select: { identifier: true, expires: true } });
  if (!link || !link.identifier.startsWith(KEEP_ACCOUNT_PREFIX) || link.expires <= now) return { ok: false, error: INVALID };
  const userId = link.identifier.slice(KEEP_ACCOUNT_PREFIX.length);
  const kept = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    const consumed = await tx.verificationToken.deleteMany({ where: { identifier: link.identifier, token: tokenHash, expires: { gt: now } } });
    if (consumed.count !== 1) return false;
    const cleared = await tx.user.updateMany({ where: { id: userId, deleteScheduledAt: { gt: now } }, data: { deleteRequestedAt: null, deleteScheduledAt: null, deleteAttemptedAt: null } });
    if (cleared.count !== 1) return false;
    await recordAuditEvent({ action: "ACCOUNT_DELETION_CANCELLED", actorUserId: userId, targetType: "User", targetId: userId, metadata: { source: "link" }, client: tx });
    return true;
  });
  return kept ? { ok: true } : { ok: false, error: INVALID };
}

/** Super-admin support cancels a pending deletion before it runs. */
export async function cancelAccountDeletionForSupport(actorUserId: string, userId: string, now: Date = new Date()): Promise<ActionResult> {
  const cancelled = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    // Once the time has passed the scheduler may be part-way through: too late to stop.
    const cleared = await tx.user.updateMany({ where: { id: userId, deleteScheduledAt: { gt: now } }, data: { deleteRequestedAt: null, deleteScheduledAt: null, deleteAttemptedAt: null } });
    if (cleared.count !== 1) return false;
    await tx.verificationToken.deleteMany({ where: { identifier: keepAccountIdentifier(userId) } });
    await recordAuditEvent({ action: "ACCOUNT_DELETION_CANCELLED", actorUserId, targetType: "User", targetId: userId, metadata: { source: "support" }, client: tx });
    return true;
  });
  return cancelled ? { ok: true } : { ok: false, error: "This account has no pending deletion that can still be stopped." };
}

/* ---------- Deleting (scheduler) ---------- */

export type AccountDeletionOutcome =
  | { status: "deleted"; cancelled: number; crewRemoved: number; anonymised: number; bookingsAnonymised: number }
  | { status: "not-due" }
  | { status: "blocked" };

/**
 * The registrations account deletion covers: the account's own, the
 * registrations of event-group bookings it made, and, when the address is
 * verified, registrations made with the same address while signed out. A
 * pass registration carries its booking's contact email, so the address
 * matches one only when the booking has no account: another account's
 * booking that names the address stays that account's, as in the export.
 */
function registrationsOf(userId: string, verifiedEmail: string | null): Prisma.RSVPWhereInput {
  return {
    OR: [
      { userId },
      { pass: { booking: { userId } } },
      ...(verifiedEmail
        ? [{ userId: null, guestEmail: { equals: verifiedEmail, mode: "insensitive" as const }, OR: [{ passId: null }, { pass: { booking: { userId: null } } }] }]
        : []),
    ],
  };
}

const upcomingWhere = (now: Date): Prisma.RSVPWhereInput => ({ OR: [{ event: { endDateTime: { gt: now } } }, { eventInstance: { endDateTime: { gt: now } } }] });

/** Upcoming registrations are cancelled like the person cancelling them: waitlist, teams, families and event-group rules apply. */
async function cancelUpcoming(userId: string, where: Prisma.RSVPWhereInput, now: Date) {
  const upcoming = await prisma.rSVP.findMany({
    where: { AND: [where, upcomingWhere(now), { guardianRsvpId: null, checkedInAt: null, status: { not: RsvpStatus.REJECTED } }] },
    select: { id: true, checkInToken: true, isCrew: true, eventId: true, event: { select: { organisationId: true } }, crewMember: { select: { id: true, role: true } } },
    orderBy: { createdAt: "asc" },
  });
  let cancelled = 0;
  let crewRemoved = 0;
  const notices: CrewRemovedNoticePayload[] = [];
  const pending = upcoming.filter((rsvp) => !rsvp.isCrew);
  for (const rsvp of upcoming.filter((row) => row.isCrew && row.crewMember && row.event && row.eventId)) {
    const organisationId = rsvp.event!.organisationId;
    const removed = await removeCrewMember({ organisationId, eventId: rsvp.eventId!, actorUserId: userId }, rsvp.crewMember!.id);
    if (!removed.ok) continue;
    crewRemoved += 1;
    await recordAuditEvent({ action: "CREW_MEMBER_REMOVED", organisationId, targetType: "EventCrewMember", targetId: rsvp.crewMember!.id, metadata: { reason: "account_deleted" } });
    const organisers = await prisma.membership.findMany({
      where: { organisationId, role: { in: [MembershipRole.OWNER, MembershipRole.ADMIN] }, userId: { not: userId }, user: { deleteScheduledAt: null, email: { not: null } } },
      select: { userId: true, user: { select: { email: true } } },
      take: 50,
    });
    for (const organiser of organisers) {
      notices.push({ to: organiser.user.email!, userId: organiser.userId, organisationId, eventId: rsvp.eventId!, role: rsvp.crewMember!.role.slice(0, 200) });
    }
  }
  if (notices.length > 0) await enqueueCrewRemovedNotices(prisma, notices);
  // Two rounds: an event-group main entry refuses while an activity still needs it, and goes once the activity has.
  let remaining = pending;
  for (let round = 0; round < 2 && remaining.length > 0; round += 1) {
    const failed: typeof remaining = [];
    for (const rsvp of remaining) {
      const result = await cancelRsvpForUser(userId, { checkInToken: rsvp.checkInToken, withChildren: true }, { callerRateLimited: true, revalidate: false });
      if (result.ok) cancelled += 1;
      else if (result.error !== "RSVP not found.") failed.push(rsvp);
    }
    remaining = failed;
  }
  // Whatever could not be cancelled (checked in meanwhile, a project in judging) is anonymised below.
  return { cancelled, crewRemoved };
}

/**
 * Delete one account whose grace period has ended. Idempotent and safe to
 * run twice at once: the final transaction re-checks under the account row
 * lock, and the cancellations it runs first are each their own transaction.
 */
export async function deleteAccountNow(userId: string, now: Date = new Date()): Promise<AccountDeletionOutcome> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, emailVerified: true, deleteScheduledAt: true, profileImageUrl: true } });
  if (!user?.deleteScheduledAt || user.deleteScheduledAt > now) return { status: "not-due" };
  const email = user.email?.toLowerCase() ?? null;
  const where = registrationsOf(userId, user.emailVerified && email ? email : null);
  // An organisation is never left without an owner. Asking checked this; if
  // it changed since (it should not), the deletion waits and operators are told.
  if ((await ownershipCheck(prisma, userId)).blockers.length > 0) return { status: "blocked" };

  const { cancelled, crewRemoved } = await cancelUpcoming(userId, where, now);

  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    const current = await tx.user.findUnique({ where: { id: userId }, select: { deleteScheduledAt: true } });
    if (!current?.deleteScheduledAt || current.deleteScheduledAt > now) return { status: "not-due" } as const;
    const ownedIds = (await tx.membership.findMany({ where: { userId, role: MembershipRole.OWNER }, select: { organisationId: true } })).map((row) => row.organisationId).sort();
    if (ownedIds.length > 0) await tx.$queryRaw`SELECT "id" FROM "Organisation" WHERE "id" = ANY(${ownedIds}::text[]) ORDER BY "id" FOR UPDATE`;
    if ((await ownershipCheck(tx, userId)).blockers.length > 0) return { status: "blocked" } as const;

    const [registrations, bookings] = await Promise.all([
      tx.rSVP.findMany({ where: { AND: [where, { guardianRsvpId: null }] }, select: { id: true, eventId: true, eventInstanceId: true } }),
      tx.passBooking.findMany({
        // Another account's booking naming this address stays that account's (as in the export).
        where: { OR: [{ userId }, ...(user.emailVerified && email ? [{ userId: null, contactEmail: { equals: email, mode: "insensitive" as const } }] : [])] },
        select: { id: true, eventGroupId: true },
      }),
    ]);
    // Groups before their events, each in id order (AGENTS.md lock order).
    const groupIds = [...new Set(bookings.map((booking) => booking.eventGroupId))].sort();
    if (groupIds.length > 0) await tx.$queryRaw`SELECT "id" FROM "EventGroup" WHERE "id" = ANY(${groupIds}::text[]) ORDER BY "id" FOR UPDATE`;
    const eventIds = [...new Set(registrations.flatMap((row) => (row.eventId ? [row.eventId] : [])))].sort();
    if (eventIds.length > 0) await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ANY(${eventIds}::text[]) ORDER BY "id" FOR UPDATE`;
    const instanceIds = [...new Set(registrations.flatMap((row) => (row.eventInstanceId ? [row.eventInstanceId] : [])))].sort();
    if (instanceIds.length > 0) await tx.$queryRaw`SELECT "id" FROM "EventInstance" WHERE "id" = ANY(${instanceIds}::text[]) ORDER BY "id" FOR UPDATE`;

    const bookingCounts = await anonymiseBookings(tx, bookings.map((booking) => booking.id), now);
    const registrationCounts = await anonymiseRegistrations(tx, registrations.map((row) => row.id), now);
    // The memberships go with the account, so what the person set up in each
    // organisation stops as it does when they leave (lib/core/memberAccessCleanup.ts).
    // Before the account row goes: its foreign keys would clear who connected what.
    const memberships = await tx.membership.findMany({ where: { userId }, select: { id: true, organisationId: true }, orderBy: { organisationId: "asc" } });
    for (const membership of memberships) {
      const ended = await endMembershipAccess(tx, { organisationId: membership.organisationId, user: { id: userId, email: user.email }, reason: "account_deleted", actorUserId: null });
      const stopped = nonZeroAccessLossMetadata(ended);
      if (Object.keys(stopped).length > 0) {
        await recordAuditEvent({ action: "MEMBER_ACCESS_ENDED", organisationId: membership.organisationId, targetType: "membership", targetId: membership.id, metadata: { reason: "account_deleted", ...stopped }, client: tx });
      }
    }
    await deleteForUser(tx, { userId, email });
    // The account's own audit rows keep their place with the actor cleared ("Removed account").
    await recordAuditEvent({
      action: "ACCOUNT_DELETED",
      targetType: "User",
      targetId: userId,
      metadata: { cancelled, crewRemoved, anonymised: registrations.length, bookingsAnonymised: bookingCounts.PassBooking ?? 0 },
      client: tx,
    });
    await tx.user.delete({ where: { id: userId } });
    return { status: "deleted", anonymised: registrationCounts.RSVP ?? 0, bookingsAnonymised: bookingCounts.PassBooking ?? 0 } as const;
  }, LONG_TRANSACTION);

  if (result.status !== "deleted") return result;
  // The profile photo stops being served now rather than at the next sweep.
  await releaseUploads([user.profileImageUrl], []).catch(() => undefined);
  return { status: "deleted", cancelled, crewRemoved, anonymised: result.anonymised, bookingsAnonymised: result.bookingsAnonymised };
}

/**
 * Due deletions the scheduler may try now: never tried, or last tried longer
 * than ACCOUNT_DELETION_RETRY_MS ago.
 */
function dueForAttempt(now: Date): Prisma.UserWhereInput {
  return { deleteScheduledAt: { lte: now }, OR: [{ deleteAttemptedAt: null }, { deleteAttemptedAt: { lte: new Date(now.getTime() - ACCOUNT_DELETION_RETRY_MS) } }] };
}

/**
 * Scheduler step (lib/outboxWorker.ts): delete the accounts whose grace
 * period has ended, a few per pass. Never throws; one account failing does
 * not stop the others. Each attempt is recorded first (`deleteAttemptedAt`),
 * so an account that fails or has to wait is tried again only after a
 * back-off, behind accounts not yet tried: a few stuck accounts never hold up
 * every other deletion. Recording the attempt is also the claim that keeps two
 * replicas from working on the same account in one pass.
 */
export async function processDueAccountDeletions(now: Date = new Date()) {
  let deleted = 0;
  let blocked = 0;
  let failed = 0;
  let due: Array<{ id: string }> = [];
  try {
    due = await prisma.user.findMany({
      where: dueForAttempt(now),
      select: { id: true },
      orderBy: [{ deleteAttemptedAt: { sort: "asc", nulls: "first" } }, { deleteScheduledAt: "asc" }, { id: "asc" }],
      take: ACCOUNT_DELETIONS_PER_PASS,
    });
  } catch (error) {
    logOpsError("[account deletion] could not read due deletions", { level: "error", source: "account deletion", title: "Account deletion pass failed", error });
    return { deleted, blocked, failed: 1 };
  }
  for (const { id } of due) {
    try {
      const claimed = await prisma.user.updateMany({ where: { id, ...dueForAttempt(now) }, data: { deleteAttemptedAt: now } });
      if (claimed.count !== 1) continue;
      const outcome = await deleteAccountNow(id, now);
      if (outcome.status === "deleted") deleted += 1;
      else if (outcome.status === "blocked") blocked += 1;
    } catch (error) {
      failed += 1;
      logOpsError("[account deletion] an account could not be deleted", { level: "error", source: "account deletion", title: "Account deletion failed", error });
    }
  }
  if (blocked > 0) {
    logOpsError("[account deletion] a deletion is waiting because an organisation would be left without an owner", { level: "warning", source: "account deletion", title: "Account deletion waiting for an organisation owner" });
  }
  return { deleted, blocked, failed };
}
