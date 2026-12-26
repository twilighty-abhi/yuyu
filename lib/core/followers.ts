import "server-only";

import { EventStatus, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { queueFollowerNewEventPush } from "@/lib/push/notify";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";
import { z } from "@/lib/zod";
import type { ActionResult } from "@/app/actions/org";
import { recordAuditEvent } from "@/lib/audit";
import { getMembership } from "@/lib/permissions";
import { hasOrgPermission } from "@/lib/permissionCatalogue";
import { emailKeyOrNull, normaliseEmailAddress } from "@/lib/email/emailKey";
import { optedOutAddresses } from "@/lib/email/preferences";
import { isAnonymisedEmail } from "@/lib/personalData/placeholder";
import { enqueueFollowerConfirm, enqueueFollowerNewEvent } from "@/lib/outbox";
import {
  ANNOUNCEMENT_BLOCK_MESSAGES,
  FOLLOW_CONFIRM_RESEND_MS,
  FOLLOW_CONFIRM_TTL_MS,
  FOLLOW_SOURCES,
  announcementBlock,
  generateFollowToken,
  hashFollowToken,
  isFollowTokenShape,
  type AnnouncementBlock,
  type AnnouncementEvent as AnnouncementEventFields,
  type FollowSource,
} from "@/lib/followers/rules";

/*
 * Following an organisation (roadmap 3.3, docs/FOLLOWERS.md). Shared by the
 * Server Actions (signed-in follow, unfollow and the organiser's
 * announcement), the public route handlers (a guest's follow request and the
 * confirmation link) and the mobile API. Rate limits belong to the surfaces;
 * everything else (who may do what, double opt-in, the once-per-event rule)
 * is decided here.
 *
 * - A signed-in person with a verified address follows at once. Anyone else
 *   (a guest, or an account whose address is unverified) is sent a
 *   confirmation link first, so nobody can make another address follow.
 * - Following, or confirming a follow, removes an earlier unsubscribe from
 *   the organisation's announcements for that address: it is the person
 *   asking for them again. Unsubscribing from the announcements ends the
 *   follow (`endFollowsForEmailKey`, called from lib/core/emailPreferences.ts).
 * - Organisers see counts only. No function here returns a follower's
 *   address to anyone but that follower.
 * - The confirmation token is a bearer value: only its digest is stored, and
 *   it is never logged, audited or returned.
 */

type Client = Prisma.TransactionClient | typeof prisma;

export type FollowStatus = "following" | "confirmation_sent";

const organisationSlugSchema = z.string().trim().min(1).max(120);
const followSourceSchema = z.enum(FOLLOW_SOURCES);

export const followInputSchema = z.object({ organisationSlug: organisationSlugSchema, source: followSourceSchema }).strict();
export const unfollowInputSchema = z.object({ organisationSlug: organisationSlugSchema }).strict();
export const followRequestSchema = z
  .object({
    organisationSlug: organisationSlugSchema,
    email: z.string().trim().email("Enter a valid email address.").max(254),
    source: followSourceSchema,
  })
  .strict();
export const announceInputSchema = z.object({ organisationSlug: organisationSlugSchema, eventId: z.string().trim().min(1).max(64) }).strict();

const ORGANISATION_NOT_FOUND = "Organisation not found.";

async function findOrganisation(slug: string) {
  return prisma.organisation.findUnique({ where: { slug }, select: { id: true, name: true, slug: true } });
}

async function accountAddress(userId: string): Promise<{ email: string | null; verified: boolean } | null> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, emailVerified: true } });
  if (!user) return null;
  const email = user.email ? normaliseEmailAddress(user.email) : null;
  return { email, verified: Boolean(email && user.emailVerified) };
}

/** Removes an organisation-announcements opt-out for this address (the person asked for them again). */
async function clearAnnouncementOptOut(client: Client, organisationId: string, emailKey: string | null) {
  if (!emailKey) return;
  await client.emailPreference.deleteMany({ where: { emailKey, organisationId, category: "org_announcements", eventId: null } });
}

/**
 * Makes a confirmed follow for an address the caller has proved they own.
 * Idempotent: following twice keeps the first confirmation time.
 */
async function confirmFollowFor(client: Client, input: { organisationId: string; email: string; userId: string | null; source: FollowSource }, now: Date) {
  const emailKey = emailKeyOrNull(input.email);
  await client.organisationFollower.createMany({
    data: [{ organisationId: input.organisationId, email: input.email, emailKey, userId: input.userId, source: input.source, confirmedAt: now }],
    skipDuplicates: true,
  });
  await client.organisationFollower.updateMany({ where: { organisationId: input.organisationId, email: input.email, confirmedAt: null }, data: { confirmedAt: now } });
  await client.organisationFollower.updateMany({
    where: { organisationId: input.organisationId, email: input.email },
    data: { emailKey, confirmTokenHash: null, confirmExpiresAt: null, ...(input.userId ? { userId: input.userId } : {}) },
  });
  await clearAnnouncementOptOut(client, input.organisationId, emailKey);
}

/**
 * Queues a confirmation email for an address nobody has proved yet. Nothing
 * happens for an address that already follows, or that was sent a link in
 * the last few minutes (that link still works). The caller answers the same
 * either way, so the answer never says whether an address follows.
 */
async function requestConfirmation(input: { organisationId: string; email: string; source: FollowSource }, now: Date): Promise<void> {
  const existing = await prisma.organisationFollower.findUnique({
    where: { organisationId_email: { organisationId: input.organisationId, email: input.email } },
    select: { confirmedAt: true, confirmSentAt: true },
  });
  if (existing?.confirmedAt) return;
  if (existing?.confirmSentAt && now.getTime() - existing.confirmSentAt.getTime() < FOLLOW_CONFIRM_RESEND_MS) return;

  const token = generateFollowToken();
  const emailKey = emailKeyOrNull(input.email);
  await prisma.$transaction(async (tx) => {
    await tx.organisationFollower.createMany({
      data: [{ organisationId: input.organisationId, email: input.email, emailKey, source: input.source }],
      skipDuplicates: true,
    });
    // Only an unconfirmed row gets a new link; a follow confirmed meanwhile is left alone.
    const updated = await tx.organisationFollower.updateMany({
      where: { organisationId: input.organisationId, email: input.email, confirmedAt: null },
      data: { emailKey, confirmTokenHash: token.hash, confirmExpiresAt: new Date(now.getTime() + FOLLOW_CONFIRM_TTL_MS), confirmSentAt: now },
    });
    if (updated.count === 1) await enqueueFollowerConfirm(tx, { to: input.email, token: token.raw, organisationId: input.organisationId });
  });
}

/**
 * Follow as the signed-in user: at once with a verified address, otherwise
 * by a confirmation email to the account's address.
 */
export async function followOrganisationForUser(userId: string | null, input: unknown, now = new Date()): Promise<ActionResult<{ status: FollowStatus }>> {
  if (!userId) return { ok: false, error: "You must be signed in." };
  const parsed = followInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid follow request." };
  const [organisation, account] = await Promise.all([findOrganisation(parsed.data.organisationSlug), accountAddress(userId)]);
  if (!organisation) return { ok: false, error: ORGANISATION_NOT_FOUND };
  if (!account?.email) return { ok: false, error: "Your account has no email address to send announcements to." };

  if (account.verified) {
    await prisma.$transaction((tx) => confirmFollowFor(tx, { organisationId: organisation.id, email: account.email!, userId, source: parsed.data.source }, now));
    return { ok: true, data: { status: "following" } };
  }
  // An unverified address is treated like a guest's: the row is not tied to
  // the account until the mailbox owner confirms, so an account can't claim
  // someone else's follow.
  await requestConfirmation({ organisationId: organisation.id, email: account.email, source: parsed.data.source }, now);
  return { ok: true, data: { status: "confirmation_sent" } };
}

/** The follow rows that belong to this account: its own, and any made with its verified address. */
function ownFollowsWhere(userId: string, verifiedEmail: string | null): Prisma.OrganisationFollowerWhereInput {
  return verifiedEmail ? { OR: [{ userId }, { email: verifiedEmail }] } : { userId };
}

/** Stop following. Idempotent; removes confirmed and unconfirmed rows alike. */
export async function unfollowOrganisationForUser(userId: string | null, input: unknown): Promise<ActionResult> {
  if (!userId) return { ok: false, error: "You must be signed in." };
  const parsed = unfollowInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const [organisation, account] = await Promise.all([findOrganisation(parsed.data.organisationSlug), accountAddress(userId)]);
  if (!organisation) return { ok: false, error: ORGANISATION_NOT_FOUND };
  await prisma.organisationFollower.deleteMany({
    where: { organisationId: organisation.id, ...ownFollowsWhere(userId, account?.verified ? account.email : null) },
  });
  return { ok: true };
}

/**
 * A follow request from someone who is not signed in: a confirmation email to
 * the address. The same answer for every valid request.
 */
export async function requestFollowByEmail(input: unknown, now = new Date()): Promise<ActionResult<{ status: "confirmation_sent" }>> {
  const parsed = followRequestSchema.safeParse(input);
  if (!parsed.success) {
    const emailError = parsed.error.issues.find((issue) => issue.path[0] === "email");
    return { ok: false, error: emailError ? "Enter a valid email address." : "Invalid follow request." };
  }
  const organisation = await findOrganisation(parsed.data.organisationSlug);
  if (!organisation) return { ok: false, error: ORGANISATION_NOT_FOUND };
  const email = normaliseEmailAddress(parsed.data.email);
  // A placeholder left by anonymising can never receive mail.
  if (!isAnonymisedEmail(email)) await requestConfirmation({ organisationId: organisation.id, email, source: parsed.data.source }, now);
  return { ok: true, data: { status: "confirmation_sent" } };
}

export type FollowConfirmationView = { organisation: { name: string; slug: string } };

async function pendingByToken(token: unknown, now: Date) {
  if (!isFollowTokenShape(token)) return null;
  const hash = hashFollowToken(token);
  const row = await prisma.organisationFollower.findUnique({
    where: { confirmTokenHash: hash },
    select: { id: true, organisationId: true, email: true, confirmExpiresAt: true, organisation: { select: { name: true, slug: true } } },
  });
  if (!row || !row.confirmExpiresAt || row.confirmExpiresAt <= now) return null;
  return { ...row, hash };
}

/** What the confirmation page shows for a link: the organisation's name only, or null for a used, expired or unknown link. */
export async function peekFollowConfirmation(token: unknown, now = new Date()): Promise<FollowConfirmationView | null> {
  const row = await pendingByToken(token, now);
  return row ? { organisation: row.organisation } : null;
}

/** Confirms the follow a link was sent for. One answer for every link that does not work. */
export async function confirmFollowWithToken(token: unknown, now = new Date()): Promise<{ ok: true; organisation: { name: string; slug: string } } | { ok: false }> {
  const row = await pendingByToken(token, now);
  if (!row) return { ok: false };
  const confirmed = await prisma.$transaction(async (tx) => {
    const updated = await tx.organisationFollower.updateMany({
      where: { id: row.id, confirmTokenHash: row.hash },
      data: { confirmedAt: now, confirmTokenHash: null, confirmExpiresAt: null },
    });
    if (updated.count !== 1) return false;
    await clearAnnouncementOptOut(tx, row.organisationId, emailKeyOrNull(row.email));
    return true;
  });
  return confirmed ? { ok: true, organisation: row.organisation } : { ok: false };
}

export type ViewerFollowState = "following" | "none";

/** Whether the signed-in user follows this organisation (confirmed only). */
export async function followStateForUser(userId: string, organisationId: string): Promise<ViewerFollowState> {
  const account = await accountAddress(userId);
  const row = await prisma.organisationFollower.findFirst({
    where: { organisationId, confirmedAt: { not: null }, ...ownFollowsWhere(userId, account?.verified ? account.email : null) },
    select: { id: true },
  });
  return row ? "following" : "none";
}

export type FollowedOrganisation = { slug: string; name: string; logoUrl: string | null; followingSince: Date };

/** Account → Organisations and the mobile API: the organisations this user follows. */
export async function listFollowedOrganisations(userId: string, limit = 200): Promise<FollowedOrganisation[]> {
  const account = await accountAddress(userId);
  const rows = await prisma.organisationFollower.findMany({
    where: { confirmedAt: { not: null }, ...ownFollowsWhere(userId, account?.verified ? account.email : null) },
    orderBy: { organisation: { name: "asc" } },
    take: limit * 2,
    select: { confirmedAt: true, organisation: { select: { id: true, slug: true, name: true, logoUrl: true } } },
  });
  // A guest follow and an account follow of the same organisation can both
  // exist only with different addresses; show each organisation once.
  const seen = new Map<string, FollowedOrganisation>();
  for (const row of rows) {
    const since = row.confirmedAt!;
    const current = seen.get(row.organisation.id);
    if (!current || since < current.followingSince) {
      seen.set(row.organisation.id, { slug: row.organisation.slug, name: row.organisation.name, logoUrl: row.organisation.logoUrl, followingSince: since });
    }
  }
  return [...seen.values()].slice(0, limit);
}

/** Confirmed followers of an organisation: a count, never addresses. */
export async function countFollowers(organisationId: string, client: Client = prisma): Promise<number> {
  return client.organisationFollower.count({ where: { organisationId, confirmedAt: { not: null } } });
}

export type FollowerGrowth = {
  total: number;
  last30Days: number;
  /** Followers gained in each of the last 12 calendar months (UTC), oldest first. Net of later unfollows. */
  months: Array<{ month: string; count: number }>;
};

/** Organisation analytics: the follower count and how it grew. Counts only. */
export async function loadFollowerGrowth(organisationId: string, now = new Date()): Promise<FollowerGrowth> {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1));
  const [total, last30Days, rows] = await Promise.all([
    countFollowers(organisationId),
    prisma.organisationFollower.count({ where: { organisationId, confirmedAt: { gte: new Date(now.getTime() - 30 * 24 * 60 * 60_000) } } }),
    prisma.$queryRaw<Array<{ month: string; count: bigint }>>`
      SELECT to_char(date_trunc('month', "confirmedAt"), 'YYYY-MM') AS "month", COUNT(*)::bigint AS "count"
      FROM "OrganisationFollower"
      WHERE "organisationId" = ${organisationId} AND "confirmedAt" IS NOT NULL AND "confirmedAt" >= ${sqlUtcTimestamp(start)}
      GROUP BY 1`,
  ]);
  const byMonth = new Map(rows.map((row) => [row.month, Number(row.count)]));
  const months = Array.from({ length: 12 }, (_, index) => {
    const date = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + index, 1));
    const month = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
    return { month, count: byMonth.get(month) ?? 0 };
  });
  return { total, last30Days, months };
}

/**
 * An unsubscribe from an organisation's announcements ends the follow of
 * that address (called by lib/core/emailPreferences.ts, which knows only the
 * email key). Returns the rows removed.
 */
export async function endFollowsForEmailKey(client: Client, organisationId: string, emailKey: string): Promise<number> {
  return (await client.organisationFollower.deleteMany({ where: { organisationId, emailKey } })).count;
}

/** Confirmed follower addresses that may be emailed: not opted out, not an anonymised placeholder. Never leaves the server. */
async function announcementRecipients(client: Client, organisationId: string): Promise<string[]> {
  const rows = await client.organisationFollower.findMany({ where: { organisationId, confirmedAt: { not: null } }, select: { email: true } });
  const addresses = rows.map((row) => row.email).filter((email) => !isAnonymisedEmail(email));
  const optedOut = await optedOutAddresses(client, { organisationId, eventId: null, category: "org_announcements", addresses });
  return addresses.filter((email) => !optedOut.has(normaliseEmailAddress(email)));
}

export type FollowerAnnouncementState = {
  /** Followers who would be emailed now. */
  followers: number;
  block: AnnouncementBlock | null;
  notifiedAt: Date | null;
  notifiedCount: number | null;
};

const announcementEventSelect = {
  id: true,
  status: true,
  privacyType: true,
  listedPublicly: true,
  endDateTime: true,
  followersNotifiedAt: true,
  followersNotifiedCount: true,
  page: { select: { isPublished: true } },
} satisfies Prisma.EventSelect;

/** For the publish dialog and the Emails tab: whether followers can be told about this event, and how many there are. */
export async function loadFollowerAnnouncementState(organisationId: string, eventId: string, now = new Date()): Promise<FollowerAnnouncementState | null> {
  const event = await prisma.event.findFirst({ where: { id: eventId, organisationId }, select: announcementEventSelect });
  if (!event) return null;
  const followers = await countFollowers(organisationId);
  return {
    followers,
    block: announcementBlock({ ...event, pageReleased: event.page?.isPublished ?? null }, now),
    notifiedAt: event.followersNotifiedAt,
    notifiedCount: event.followersNotifiedCount,
  };
}

/**
 * For the publish dialog of an event that is not live yet: how many
 * followers it could email on publishing, or null when the event would not
 * qualify, the user may not email followers, or there are none.
 */
export async function loadPublishFollowerOffer(
  userId: string,
  organisationId: string,
  event: Pick<AnnouncementEventFields, "privacyType" | "listedPublicly" | "endDateTime" | "followersNotifiedAt">,
  now = new Date(),
): Promise<{ followers: number } | null> {
  if (announcementBlock({ ...event, status: EventStatus.PUBLISHED, pageReleased: true }, now)) return null;
  if (!(await canEmailFollowers(userId, organisationId))) return null;
  const followers = await countFollowers(organisationId);
  return followers > 0 ? { followers } : null;
}

/** Whether this membership may email the organisation's followers (`followers.email`). */
export async function canEmailFollowers(userId: string, organisationId: string): Promise<boolean> {
  return hasOrgPermission(await getMembership(userId, organisationId), "followers.email");
}

/**
 * "Email N followers about this event": queues one `follower-new-event`
 * email per confirmed follower, at most once per event. The organiser's
 * choice only; nothing calls this automatically. The once-only marker is set
 * under the Event row lock in the transaction that queues the emails, so two
 * organisers pressing the button at once send one announcement.
 */
export async function announceEventToFollowersForUser(userId: string | null, input: unknown, now = new Date()): Promise<ActionResult<{ queued: number }>> {
  if (!userId) return { ok: false, error: "You must be signed in." };
  const parsed = announceInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const organisation = await findOrganisation(parsed.data.organisationSlug);
  if (!organisation) return { ok: false, error: ORGANISATION_NOT_FOUND };
  if (!(await canEmailFollowers(userId, organisation.id))) return { ok: false, error: "You do not have permission to email followers." };

  const outcome = await prisma.$transaction(
    async (tx): Promise<{ ok: false; error: string } | { ok: true; queued: number }> => {
      const [locked] = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "Event" WHERE "id" = ${parsed.data.eventId} AND "organisationId" = ${organisation.id} FOR UPDATE`;
      if (!locked) return { ok: false, error: "Event not found." };
      const event = await tx.event.findUniqueOrThrow({ where: { id: locked.id }, select: announcementEventSelect });
      const block = announcementBlock({ ...event, pageReleased: event.page?.isPublished ?? null }, now);
      if (block) return { ok: false, error: ANNOUNCEMENT_BLOCK_MESSAGES[block] };
      const recipients = await announcementRecipients(tx, organisation.id);
      // Nothing to send: the event keeps its one announcement for later followers.
      if (recipients.length === 0) return { ok: false, error: "This organisation has no followers to email yet." };
      await enqueueFollowerNewEvent(tx, organisation.id, recipients.map((to) => ({ to, eventId: event.id })));
      // Followers with an account who turned push on hear too (docs/PUSH_NOTIFICATIONS.md); same press, same once-only rule.
      await queueFollowerNewEventPush(tx, organisation.id, event.id, now);
      await tx.event.update({ where: { id: event.id }, data: { followersNotifiedAt: now, followersNotifiedCount: recipients.length } });
      return { ok: true, queued: recipients.length };
    },
    { timeout: 60_000 },
  );
  if (!outcome.ok) return outcome;

  await recordAuditEvent({
    action: "EVENT_FOLLOWERS_NOTIFIED",
    actorUserId: userId,
    organisationId: organisation.id,
    targetType: "Event",
    targetId: parsed.data.eventId,
    metadata: { recipientCount: outcome.queued },
  });
  return { ok: true, data: { queued: outcome.queued } };
}
