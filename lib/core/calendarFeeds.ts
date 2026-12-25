import "server-only";

import { Prisma } from "@prisma/client";
import type { ActionResult } from "@/app/actions/org";
import { isUserRateLimited } from "@/lib/actionRateLimit";
import { recordAuditEvent } from "@/lib/audit";
import { generatePersonalFeedToken } from "@/lib/calendarFeedToken";
import { personalFeedPath } from "@/lib/calendarPaths";
import { prisma } from "@/lib/db";

/*
 * The personal calendar feed link (docs/FEATURES.md, "Calendar feeds";
 * docs/SECURITY.md). Shared by the account page's Server Actions and any
 * later API surface. Every function acts on the signed-in caller's own row
 * only: the user id comes from the session, never from input.
 *
 * The raw token is returned once, inside the absolute feed URL, to the person
 * who made it. It is never stored (only its SHA-256 digest), logged or put in
 * audit metadata.
 */

export type PersonalCalendarFeedStatus = {
  createdAt: string;
  lastUsedAt: string | null;
} | null;

export async function loadPersonalCalendarFeedStatus(userId: string): Promise<PersonalCalendarFeedStatus> {
  const feed = await prisma.personalCalendarFeed.findUnique({ where: { userId }, select: { createdAt: true, lastUsedAt: true } });
  return feed ? { createdAt: feed.createdAt.toISOString(), lastUsedAt: feed.lastUsedAt?.toISOString() ?? null } : null;
}

const LIMITED = "You've changed your calendar link several times recently. Please try again later.";

/**
 * Make the caller's feed link, or replace it: the old link stops working at
 * once because only the new digest is kept. Returns the new absolute URL.
 */
export async function createPersonalCalendarFeedForUser(userId: string, origin: string): Promise<ActionResult<{ feedUrl: string; replaced: boolean }>> {
  if (await isUserRateLimited("calendarFeedManage", userId)) return { ok: false, error: LIMITED };
  const { raw, hash } = generatePersonalFeedToken();
  const now = new Date();
  let result: { replaced: boolean };
  try {
    result = await prisma.$transaction(async (tx) => {
      const existing = await tx.personalCalendarFeed.findUnique({ where: { userId }, select: { id: true } });
      const feed = await tx.personalCalendarFeed.upsert({
        where: { userId },
        create: { userId, tokenHash: hash, createdAt: now },
        update: { tokenHash: hash, createdAt: now, lastUsedAt: null },
        select: { id: true },
      });
      await recordAuditEvent({
        client: tx,
        action: existing ? "CALENDAR_FEED_REPLACED" : "CALENDAR_FEED_CREATED",
        actorUserId: userId,
        targetType: "PersonalCalendarFeed",
        targetId: feed.id,
      });
      return { replaced: Boolean(existing) };
    });
  } catch (error) {
    // Two first-time requests at once: one creates the row, the other meets the unique key.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return { ok: false, error: "Your calendar link changed at the same time. Please try again." };
    throw error;
  }
  return { ok: true, data: { feedUrl: `${origin.replace(/\/$/, "")}${personalFeedPath(raw)}`, replaced: result.replaced } };
}

/**
 * Account recovery (password change or reset, "Sign out everywhere") ends the
 * personal feed link inside the caller's transaction, like the account's other
 * user-bound credentials, so a link made by someone who briefly had the
 * account stops working. Audited only when a link existed.
 */
export async function revokePersonalCalendarFeed(tx: Prisma.TransactionClient, userId: string) {
  const feed = await tx.personalCalendarFeed.findUnique({ where: { userId }, select: { id: true } });
  if (!feed) return false;
  const { count } = await tx.personalCalendarFeed.deleteMany({ where: { id: feed.id } });
  if (count === 0) return false;
  await recordAuditEvent({ client: tx, action: "CALENDAR_FEED_TURNED_OFF", actorUserId: userId, targetType: "PersonalCalendarFeed", targetId: feed.id });
  return true;
}

/** Turn the caller's feed off: the link stops working. Doing it twice is fine. */
export async function revokePersonalCalendarFeedForUser(userId: string): Promise<ActionResult<{ removed: boolean }>> {
  if (await isUserRateLimited("calendarFeedManage", userId)) return { ok: false, error: LIMITED };
  const removed = await prisma.$transaction(async (tx) => {
    const feed = await tx.personalCalendarFeed.findUnique({ where: { userId }, select: { id: true } });
    if (!feed) return false;
    // deleteMany: a second "turn off" racing this one finds nothing, rather than throwing.
    const { count } = await tx.personalCalendarFeed.deleteMany({ where: { id: feed.id } });
    if (count === 0) return false;
    await recordAuditEvent({ client: tx, action: "CALENDAR_FEED_TURNED_OFF", actorUserId: userId, targetType: "PersonalCalendarFeed", targetId: feed.id });
    return true;
  });
  return { ok: true, data: { removed } };
}
