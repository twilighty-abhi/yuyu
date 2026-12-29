import "server-only";

import { Prisma } from "@prisma/client";
import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import type { ActionResult } from "@/app/actions/org";
import { recordAuditEvent } from "@/lib/audit";
import { revokeUserBoundCredentials } from "@/lib/core/accountSecurity";
import { enqueueEmailChangedNotice, enqueueEmailChangeVerification } from "@/lib/accountLifecycleMail";
import { maskEmailAddress } from "@/lib/email/accountLifecycle";
import { generateLinkToken, hashLinkToken, isLinkTokenShape } from "@/lib/core/accountDeletion";

/*
 * Changing the account email (roadmap 2.2 "Correction", docs/ACCOUNT_DELETION.md).
 *
 * The signed-in person (after a fresh sign-in, checked by the caller) names a
 * new address. It becomes `User.pendingEmail` and gets a one-hour link
 * (`email-change:<userId>`, 256-bit random, stored only as a SHA-256 digest).
 * Opening the link while signed in to the account that asked, and pressing
 * the button, makes it the sign-in address, verified, signs the account out
 * everywhere (the old address is baked into every issued session) and tells
 * the old address. The link proves the new mailbox; the session proves the
 * account. Neither is enough alone, so the person who owns the mailbox can
 * never hand a verified address to an account that only someone else can
 * sign in to. An address another account already uses gets the same answer
 * and no email, so the form never reveals who has an account. So does the
 * configured `SUPER_ADMIN_EMAIL` address: the account that address belongs
 * to is created with it, never renamed to it.
 */

const EMAIL_CHANGE_PREFIX = "email-change:";
const LINK_LIFETIME_MS = 60 * 60_000;

export const requestEmailChangeSchema = z.object({ email: z.string().trim().toLowerCase().email("Enter a valid email address").max(254) }).strict();

/** The instance administration address (lib/permissions.ts). No existing account may take it over through an email change. */
function isSuperAdminAddress(email: string) {
  const configured = process.env.SUPER_ADMIN_EMAIL?.trim().toLowerCase();
  return !!configured && configured === email.trim().toLowerCase();
}

function confirmUrl(token: string) {
  const base = (process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000").replace(/\/$/, "");
  return `${base}/confirm-email?token=${encodeURIComponent(token)}`;
}

const UNAVAILABLE: ActionResult<never> = { ok: false, error: "Your email address can't be changed right now." };
const SAME_ADDRESS: ActionResult<never> = { ok: false, error: "That's already your email address.", fieldErrors: { email: ["That's already your email address"] } };

/**
 * The refusals requestEmailChange would give whatever the proof (a pending
 * deletion, the same address), read without a lock so the caller can answer
 * before an authenticator code is used up. requestEmailChange checks them
 * again under the row lock. Null when the request can go ahead.
 */
export async function emailChangeRefusal(userId: string, email: string): Promise<ActionResult<never> | null> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, deleteScheduledAt: true } });
  if (!user || user.deleteScheduledAt) return UNAVAILABLE;
  if (user.email?.toLowerCase() === email.trim().toLowerCase()) return SAME_ADDRESS;
  return null;
}

export async function requestEmailChange(userId: string, input: unknown, now: Date = new Date()): Promise<ActionResult<{ pendingEmail: string }>> {
  const parsed = requestEmailChangeSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Enter a valid email address.", fieldErrors: { email: ["Enter a valid email address"] } };
  const email = parsed.data.email;
  const token = generateLinkToken();
  const outcome = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    const user = await tx.user.findUnique({ where: { id: userId }, select: { email: true, deleteScheduledAt: true } });
    if (!user || user.deleteScheduledAt) return "unavailable" as const;
    if (user.email?.toLowerCase() === email) return "same" as const;
    const taken = await tx.user.findFirst({ where: { email: { equals: email, mode: "insensitive" }, id: { not: userId } }, select: { id: true } });
    const expires = new Date(now.getTime() + LINK_LIFETIME_MS);
    await tx.verificationToken.deleteMany({ where: { identifier: `${EMAIL_CHANGE_PREFIX}${userId}` } });
    await tx.verificationToken.create({ data: { identifier: `${EMAIL_CHANGE_PREFIX}${userId}`, token: hashLinkToken(token), expires } });
    await tx.user.update({ where: { id: userId }, data: { pendingEmail: email } });
    // Same answer and no email for an address that is taken or reserved.
    if (!taken && !isSuperAdminAddress(email)) await enqueueEmailChangeVerification(tx, { to: email, userId, confirmUrl: confirmUrl(token), expiresAt: expires.toISOString() });
    // Never the addresses: the audit log is not a place for them.
    await recordAuditEvent({ action: "ACCOUNT_EMAIL_CHANGE_REQUESTED", actorUserId: userId, targetType: "User", targetId: userId, client: tx });
    return "sent" as const;
  });
  if (outcome === "unavailable") return UNAVAILABLE;
  if (outcome === "same") return SAME_ADDRESS;
  return { ok: true, data: { pendingEmail: email } };
}

export async function cancelEmailChange(userId: string): Promise<ActionResult> {
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    await tx.verificationToken.deleteMany({ where: { identifier: `${EMAIL_CHANGE_PREFIX}${userId}` } });
    await tx.user.update({ where: { id: userId }, data: { pendingEmail: null } });
  });
  return { ok: true };
}

const INVALID_LINK = "This link is invalid or has expired. Ask for a new one under Account settings.";
export const EMAIL_CHANGE_SIGN_IN_REQUIRED = "Sign in to the account that asked for this change, then open the link again.";
export const EMAIL_CHANGE_OTHER_ACCOUNT = "This link was not requested from the account you are signed in to. Sign in to the account that asked for the change, then open the link again.";

/**
 * Confirm a new address from its emailed link. The link proves the new
 * mailbox and `actorUserId` (the caller's verified session) proves the
 * account: it must be the user the link was issued for. A signed-out caller
 * gets the same answer for any link, and a refused attempt leaves the link
 * unused, so the right account can still confirm within the hour. A refusal
 * because the address can no longer be taken (another account has it, or it
 * is the reserved one) ends the request instead: the link is used up and the
 * pending address cleared, so Account → Email stops waiting for it.
 */
export async function confirmEmailChange(rawToken: unknown, actorUserId: string | null | undefined, now: Date = new Date()): Promise<ActionResult<{ email: string }>> {
  if (!actorUserId) return { ok: false, error: EMAIL_CHANGE_SIGN_IN_REQUIRED, reauthRequired: true };
  if (!isLinkTokenShape(rawToken)) return { ok: false, error: INVALID_LINK };
  const tokenHash = hashLinkToken(rawToken);
  const link = await prisma.verificationToken.findUnique({ where: { token: tokenHash }, select: { identifier: true, expires: true } });
  if (!link || !link.identifier.startsWith(EMAIL_CHANGE_PREFIX) || link.expires <= now) return { ok: false, error: INVALID_LINK };
  const userId = link.identifier.slice(EMAIL_CHANGE_PREFIX.length);
  // Says nothing about the other account, and does not consume its link.
  if (userId !== actorUserId) return { ok: false, error: EMAIL_CHANGE_OTHER_ACCOUNT };
  try {
    const outcome = await prisma.$transaction(async (tx): Promise<{ error: string; email?: undefined } | { email: string; error?: undefined }> => {
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
      const user = await tx.user.findUnique({ where: { id: userId }, select: { email: true, pendingEmail: true, deleteScheduledAt: true } });
      const consumed = await tx.verificationToken.deleteMany({ where: { identifier: link.identifier, token: tokenHash, expires: { gt: now } } });
      if (consumed.count !== 1 || !user?.pendingEmail || user.deleteScheduledAt) return { error: INVALID_LINK };
      const newEmail = user.pendingEmail;
      // Reserved when the change was requested; checked again in case the setting changed since.
      const taken = isSuperAdminAddress(newEmail) ? null : await tx.user.findFirst({ where: { email: { equals: newEmail, mode: "insensitive" }, id: { not: userId } }, select: { id: true } });
      if (taken || isSuperAdminAddress(newEmail)) {
        // The link is already used up and this address can never be confirmed: end the request too.
        await tx.user.update({ where: { id: userId }, data: { pendingEmail: null } });
        return { error: taken ? "That address is already used by another account." : INVALID_LINK };
      }
      await tx.user.update({
        where: { id: userId },
        data: { email: newEmail, emailVerified: now, pendingEmail: null, sessionVersion: { increment: 1 } },
      });
      // Every issued session carries the old address: sign out everywhere (sessions, app sessions,
      // the personal calendar feed link), and retire links sent to it.
      await revokeUserBoundCredentials(tx, userId);
      const oldEmail = user.email;
      await tx.verificationToken.deleteMany({
        where: { identifier: { in: [`mfa:${userId}`, `email-verification:${userId}`, ...(oldEmail ? [`reset:${oldEmail}`, `reset:${oldEmail.toLowerCase()}`] : [])] } },
      });
      if (oldEmail) await enqueueEmailChangedNotice(tx, { to: oldEmail, maskedNewEmail: maskEmailAddress(newEmail) });
      await recordAuditEvent({ action: "ACCOUNT_EMAIL_CHANGED", actorUserId: userId, targetType: "User", targetId: userId, client: tx });
      return { email: newEmail };
    });
    if (outcome.error !== undefined) return { ok: false, error: outcome.error };
    return { ok: true, data: { email: outcome.email } };
  } catch (error) {
    // Another account took the address between the check and the update (unique email).
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return { ok: false, error: "That address is already used by another account." };
    throw error;
  }
}
