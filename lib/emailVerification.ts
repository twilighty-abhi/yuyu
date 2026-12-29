import "server-only";

import crypto from "crypto";
import bcrypt from "bcryptjs";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { enqueueEmailVerification } from "@/lib/outbox";

const TOKEN_EXPIRY_MS = 60 * 60 * 1000;

function hashToken(token: string) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function identifierFor(userId: string) {
  return `email-verification:${userId}`;
}

function verificationUrl(token: string) {
  const baseUrl = (process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000").replace(/\/$/, "");
  return `${baseUrl}/verify-email?token=${encodeURIComponent(token)}`;
}

/**
 * Unexpired verification links kept per account. Anyone who knows the address
 * can ask for a new link, so a new one never removes a live one (each used to
 * replace the last, which let a stranger keep killing the owner's link).
 * While this many are live nothing new is sent; confirming removes them all.
 */
export const MAX_LIVE_VERIFICATION_LINKS = 3;

/** Queues a verification link unless MAX_LIVE_VERIFICATION_LINKS are still live. Returns whether one was queued. */
export async function issueEmailVerification(user: { id: string; email: string }, client: Prisma.TransactionClient = prisma): Promise<boolean> {
  await client.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${user.id} FOR UPDATE`;
  const rawToken = crypto.randomBytes(32).toString("hex");
  const expires = new Date(Date.now() + TOKEN_EXPIRY_MS);
  await client.verificationToken.deleteMany({ where: { identifier: identifierFor(user.id), expires: { lte: new Date() } } });
  if ((await client.verificationToken.count({ where: { identifier: identifierFor(user.id) } })) >= MAX_LIVE_VERIFICATION_LINKS) return false;
  await client.verificationToken.create({
    data: { identifier: identifierFor(user.id), token: hashToken(rawToken), expires },
  });
  await enqueueEmailVerification(client, {
    to: user.email,
    verificationUrl: verificationUrl(rawToken),
    expiresAt: expires.toISOString(),
  });
  return true;
}

/**
 * `wrong_password` leaves the link usable, so a typing mistake can be retried;
 * the caller rate-limits those retries per link.
 */
export type EmailVerificationOutcome = "verified" | "invalid" | "wrong_password";

/**
 * Activate a password account from its emailed link. The person confirming
 * must also know the account's password. Without that check, someone who
 * registered another person's address first would have the mailbox owner
 * activate a password only the registrant knows. A mailbox owner who did not
 * choose the password uses password recovery instead, which verifies the
 * inbox and replaces the password.
 */
export async function verifyEmail(token: string, password: string): Promise<EmailVerificationOutcome> {
  const tokenHash = hashToken(token);
  const verification = await prisma.verificationToken.findUnique({
    where: { token: tokenHash },
    select: { identifier: true, expires: true },
  });
  if (!verification || !verification.identifier.startsWith("email-verification:") || verification.expires <= new Date()) return "invalid";

  const userId = verification.identifier.slice("email-verification:".length);
  const account = await prisma.user.findUnique({ where: { id: userId }, select: { passwordHash: true } });
  if (!account?.passwordHash) return "invalid";
  // Compared before the transaction so bcrypt never runs under a row lock.
  if (!(await bcrypt.compare(password, account.passwordHash))) return "wrong_password";

  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    // Activate only the password that was just proven. A reset that raced this
    // request has already verified the inbox and removed the link.
    const current = await tx.user.findUnique({ where: { id: userId }, select: { passwordHash: true } });
    if (current?.passwordHash !== account.passwordHash) return "invalid";
    const consumed = await tx.verificationToken.deleteMany({
      where: { identifier: verification.identifier, token: tokenHash, expires: { gt: new Date() } },
    });
    if (consumed.count !== 1) return "invalid";
    await tx.user.update({ where: { id: userId }, data: { emailVerified: new Date() } });
    await tx.verificationToken.deleteMany({ where: { identifier: verification.identifier } });
    return "verified";
  });
}
