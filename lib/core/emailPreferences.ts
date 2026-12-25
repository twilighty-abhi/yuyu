import "server-only";

import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ORGANISATION_WIDE_CATEGORIES, isOptOutCategory } from "@/lib/email/categories";
import { emailKeysConfigured, isEmailKeyShape } from "@/lib/email/emailKey";
import { readUnsubscribeToken, type UnsubscribeScope } from "@/lib/email/unsubscribeToken";

/*
 * Changing email preferences (docs/EMAIL_PREFERENCES.md). Shared by the
 * one-click route (`POST /api/email/unsubscribe`) and, in part 2, the
 * preferences page and Account → Email preferences. Every change is keyed by
 * an email key (an HMAC of the address), never by the address, and is
 * idempotent: opting out twice, or opting out after the organisation or
 * event was deleted, leaves the same state and reports the same result.
 *
 * Nothing here is audited: the actor is an anonymous recipient, and an audit
 * row tying an organisation to an email key would add nothing an operator
 * needs. Tokens and keys are never logged.
 */

type Client = Prisma.TransactionClient | typeof prisma;

function validScope(scope: UnsubscribeScope): boolean {
  if (!isEmailKeyShape(scope.emailKey) || !isOptOutCategory(scope.category) || !scope.organisationId) return false;
  return !(scope.eventId && ORGANISATION_WIDE_CATEGORIES.includes(scope.category));
}

/**
 * Records an opt-out for this scope. A repeat is a no-op (one row per scope,
 * enforced by the partial unique indexes). An event that does not belong to
 * the organisation, or an organisation or event deleted meanwhile, records
 * nothing: there is no mail left to stop.
 */
export async function optOutOfEmail(scope: UnsubscribeScope, client: Client = prisma): Promise<void> {
  if (!validScope(scope)) throw new Error("Invalid email preference scope.");
  if (scope.eventId) {
    const event = await client.event.findFirst({ where: { id: scope.eventId, organisationId: scope.organisationId }, select: { id: true } });
    if (!event) return;
  }
  // Unsubscribing from an organisation's announcements ends following it
  // (docs/FOLLOWERS.md): the follow exists only to send those emails.
  if (scope.category === "org_announcements") {
    await client.organisationFollower.deleteMany({ where: { organisationId: scope.organisationId, emailKey: scope.emailKey } });
  }
  try {
    // ON CONFLICT DO NOTHING without a target covers both partial unique indexes.
    await client.emailPreference.createMany({
      data: [{ emailKey: scope.emailKey, organisationId: scope.organisationId, eventId: scope.eventId, category: scope.category }],
      skipDuplicates: true,
    });
  } catch (error) {
    // The organisation or event was deleted after the check above.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") return;
    throw error;
  }
}

/**
 * Removes the opt-out for exactly this scope (an organisation-wide opt-out
 * stays when one event is resubscribed). For `org_announcements` this does not
 * restore a follow that the opt-out ended: following again happens from the
 * organisation's page (which also removes the opt-out).
 */
export async function resubscribeToEmail(scope: UnsubscribeScope, client: Client = prisma): Promise<void> {
  if (!validScope(scope)) throw new Error("Invalid email preference scope.");
  await client.emailPreference.deleteMany({
    where: { emailKey: scope.emailKey, organisationId: scope.organisationId, category: scope.category, eventId: scope.eventId },
  });
}

/**
 * `endedFollow` is true for an organisation-announcements token: that opt-out
 * also ends following the organisation, so the answer says so. It depends on
 * the token's category only, never on whether a follow existed.
 */
export type UnsubscribeResult = { ok: true; endedFollow: boolean } | { ok: false };

/**
 * One-click unsubscribe (RFC 8058): opts the token's recipient out of the
 * token's scope (the event's messages for event email, the organisation's
 * for organisation-wide email). The same `{ ok: true }` for every valid
 * token of a category, whether or not anything changed; `{ ok: false }` for anything that
 * is not a token this instance issued.
 */
export async function unsubscribeWithToken(token: unknown, client: Client = prisma): Promise<UnsubscribeResult> {
  // Without the key no token was ever issued here.
  if (!emailKeysConfigured()) return { ok: false };
  const content = readUnsubscribeToken(token);
  if (!content) return { ok: false };
  await optOutOfEmail({ emailKey: content.emailKey, organisationId: content.organisationId, eventId: content.eventId, category: content.category }, client);
  return { ok: true, endedFollow: content.category === "org_announcements" };
}
