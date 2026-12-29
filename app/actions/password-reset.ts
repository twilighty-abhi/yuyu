"use server";

import crypto from "crypto";
import bcrypt from "bcryptjs";
import { newPasswordSchema } from "@/lib/passwordPolicy";
import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import type { ActionResult } from "./org";
import { flattenZodErrors } from "./utils";
import { isActionRateLimited, isMailboxEmailRateLimited, recordMailboxEmail } from "@/lib/actionRateLimit";
import { mailboxKey } from "@/lib/mailboxKey";
import { enqueuePasswordReset } from "@/lib/outbox";
import { revokeUserMobileSessions } from "@/lib/mobileAuth";
import { revokePersonalCalendarFeed } from "@/lib/core/calendarFeeds";
import { revokeMcpGrantsForUser } from "@/lib/core/mcpConnections";

const TOKEN_EXPIRY_MS = 60 * 60 * 1000; // 1 hour
/**
 * Unexpired reset links kept per address. A new request never removes a live
 * link, because anyone can ask for one for any address: each request used to
 * replace the last, so a stranger could keep killing the link in the owner's
 * inbox. While this many are live a request sends nothing new (the owner
 * already holds working links); a completed reset or a password change
 * removes them all.
 */
const MAX_LIVE_RESET_LINKS = 3;

function hashToken(token: string) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

// ── Request password reset ──────────────────────────────────────────

const requestSchema = z.object({
  email: z.string().trim().toLowerCase().email("Enter a valid email address").max(254),
});

/**
 * Create a password reset token and (optionally) email a link.
 * Returns success even if the email isn't registered (prevents enumeration).
 */
export async function requestPasswordReset(
  input: unknown,
): Promise<ActionResult<{ sent: true }>> {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid email address.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { email } = parsed.data;
  // Counted per client address on every request, and per mailbox only when a
  // link is sent, so requests that send nothing never use up the owner's budget.
  if (await isMailboxEmailRateLimited("passwordReset", mailboxKey(email))) {
    // Keep this indistinguishable from the usual non-enumerating response.
    return { ok: true, data: { sent: true } };
  }
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, passwordHash: true },
  });

  // Always return success to prevent email enumeration
  if (!user || !user.passwordHash) {
    return { ok: true, data: { sent: true } };
  }

  // Generate a secure random token
  const rawToken = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashToken(rawToken);
  const expires = new Date(Date.now() + TOKEN_EXPIRY_MS);

  const baseUrl = (
    process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000"
  ).replace(/\/$/, "");
  const resetUrl = `${baseUrl}/reset-password?token=${rawToken}&email=${encodeURIComponent(email)}`;

  // Persist the one-time hash and its expiring mail in one transaction. The
  // request path must never wait for SMTP or commit a token without delivery.
  const sent = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "email" = ${email} FOR UPDATE`;
    // Only expired links go; live ones stay usable (MAX_LIVE_RESET_LINKS).
    await tx.verificationToken.deleteMany({
      where: { identifier: `reset:${email}`, expires: { lte: new Date() } },
    });
    const live = await tx.verificationToken.count({ where: { identifier: `reset:${email}` } });
    if (live >= MAX_LIVE_RESET_LINKS) return false;
    await tx.verificationToken.create({
      data: { identifier: `reset:${email}`, token: tokenHash, expires },
    });
    await enqueuePasswordReset(tx, {
      to: email,
      resetUrl,
      expiresAt: expires.toISOString(),
    });
    return true;
  });
  if (sent) await recordMailboxEmail("passwordReset", mailboxKey(email));

  return { ok: true, data: { sent: true } };
}

// ── Confirm password reset ──────────────────────────────────────────

const resetSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  token: z.string().regex(/^[a-f0-9]{64}$/, "Invalid reset token."),
  password: newPasswordSchema,
});

/**
 * Verify the reset token and set a new password.
 */
export async function confirmPasswordReset(
  input: unknown,
): Promise<ActionResult<{ reset: true }>> {
  const parsed = resetSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { email, token, password } = parsed.data;
  // Limited per client address and per link, never per email address. The
  // per-email bucket is filled by reset *requests*, which anyone can send for
  // any address; sharing it here let a third party make the owner's valid
  // link unusable. The token is 256 random bits, so it needs no guess limit
  // tied to the account.
  if (await isActionRateLimited("auth", token)) {
    return { ok: false, error: "Invalid or expired reset link." };
  }
  const tokenHash = hashToken(token);

  const passwordHash = await bcrypt.hash(password, 12);
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "email" = ${email} FOR UPDATE`;
    // Consume the exact token before changing credentials. This makes a reset
    // link single-use even if two requests arrive at the same time.
    const consumed = await tx.verificationToken.deleteMany({
      where: {
        identifier: `reset:${email}`,
        token: tokenHash,
        expires: { gt: new Date() },
      },
    });
    if (consumed.count !== 1) return false;
    const user = await tx.user.update({
      where: { email },
      // The second-factor count (lib/mfaLockout.ts) is left alone: a mailbox
      // is not a second factor, so a reset must not hand a guesser a fresh run.
      data: { passwordHash, emailVerified: new Date(), sessionVersion: { increment: 1 } },
      select: { id: true },
    });
    await tx.session.deleteMany({ where: { userId: user.id } });
    await revokeUserMobileSessions(tx, user.id);
    await revokePersonalCalendarFeed(tx, user.id);
    await revokeMcpGrantsForUser(tx, user.id);
    await tx.verificationToken.deleteMany({ where: { identifier: { in: [`mfa:${user.id}`, `email-verification:${user.id}`] } } });
    await tx.auditEvent.create({ data: { action: "ACCOUNT_PASSWORD_RESET", actorUserId: user.id, targetType: "User", targetId: user.id } });
    await tx.verificationToken.deleteMany({ where: { identifier: `reset:${email}` } });
    return true;
  });
  if (!result) return { ok: false, error: "Invalid or expired reset link." };

  return { ok: true, data: { reset: true } };
}
