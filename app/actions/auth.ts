"use server";

import { Prisma } from "@prisma/client";
import bcrypt from "bcryptjs";
import { newPasswordSchema } from "@/lib/passwordPolicy";
import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { isActionRateLimited, isMailboxEmailRateLimited, recordMailboxEmail } from "@/lib/actionRateLimit";
import { mailboxKey } from "@/lib/mailboxKey";
import type { ActionResult } from "./org";
import { flattenZodErrors } from "./utils";
import { issueEmailVerification, verifyEmail } from "@/lib/emailVerification";
import { isNewUserRegistrationEnabled } from "@/lib/instanceSettings";

const signUpSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(120),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .email("Enter a valid email address")
    .max(254),
  password: newPasswordSchema,
});

export async function signUpWithPassword(
  input: unknown,
): Promise<ActionResult<{ email: string }>> {
  const parsed = signUpSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { name, email, password } = parsed.data;

  if (!(await isNewUserRegistrationEnabled())) {
    return { ok: false, error: "New account creation is currently unavailable." };
  }

  // Count every attempt before looking the address up. If only unregistered
  // addresses reached the limiter, a caller whose quota is spent could tell
  // registered from unregistered emails by which answer comes back. Running
  // first also keeps bcrypt work off rejected requests.
  if (await isActionRateLimited("signup", mailboxKey(email))) {
    return { ok: false, error: "Too many attempts. Please try again later." };
  }

  const passwordHash = await bcrypt.hash(password, 12);
  const existing = await prisma.user.findUnique({
    where: { email },
    select: { id: true, passwordHash: true },
  });

  if (existing) {
    // Never attach a password based solely on a claimed email address. In
    // particular, doing so lets an attacker take over an OAuth-only account.
    return { ok: true, data: { email } };
  }

  try {
    await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: { name, email, passwordHash },
        select: { id: true, email: true },
      });
      // The signup input is a validated non-null email; keep the persisted
      // model nullable for OAuth adapter compatibility.
      await issueEmailVerification({ id: user.id, email }, tx);
    });

  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
    return { ok: true, data: { email } };
  }
  return { ok: true, data: { email } };
}

const verificationTokenSchema = z.object({
  token: z.string().regex(/^[a-f0-9]{64}$/, "Invalid verification link."),
});
// Same bounds as sign-in: existing passwords of any accepted length must work.
const verificationPasswordSchema = z.object({ password: z.string().min(1).max(128) });

const WRONG_VERIFICATION_PASSWORD = "That password does not match this account. If you did not choose it, reset your password instead.";

/**
 * Confirming the link also needs the account password, so a password chosen
 * by someone else is never activated by the mailbox owner's click.
 */
export async function confirmEmailVerification(input: unknown): Promise<ActionResult<{ verified: true }>> {
  const parsed = verificationTokenSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "This verification link is invalid or has expired." };
  const { token } = parsed.data;
  // Per client address and per link, so the link cannot be used to guess the password.
  if (await isActionRateLimited("auth", token)) return { ok: false, error: "Too many attempts. Please try again later." };
  const credentials = verificationPasswordSchema.safeParse(input);
  if (!credentials.success) {
    return { ok: false, error: "Enter your password to confirm your email.", fieldErrors: { password: ["Enter the password you chose for this account."] } };
  }
  const outcome = await verifyEmail(token, credentials.data.password);
  if (outcome === "wrong_password") {
    return { ok: false, error: WRONG_VERIFICATION_PASSWORD, fieldErrors: { password: ["This password does not match."] } };
  }
  if (outcome !== "verified") return { ok: false, error: "This verification link is invalid or has expired." };
  return { ok: true, data: { verified: true } };
}

const resendVerificationSchema = z.object({
  email: z.string().trim().toLowerCase().email("Enter a valid email address").max(254),
});

/** Always returns the same success response to avoid account enumeration. */
export async function resendEmailVerification(input: unknown): Promise<ActionResult<{ sent: true }>> {
  const parsed = resendVerificationSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: "Invalid email address.", fieldErrors: flattenZodErrors(parsed.error) };
  }
  const { email } = parsed.data;
  // Per client address on every request; per mailbox only when a link is sent (lib/actionRateLimit.ts).
  if (await isMailboxEmailRateLimited("emailVerification", mailboxKey(email))) return { ok: true, data: { sent: true } };

  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true, emailVerified: true, passwordHash: true },
  });
  if (!user || user.emailVerified || !user.passwordHash || !user.email) return { ok: true, data: { sent: true } };

  const sent = await prisma.$transaction(async (tx) => issueEmailVerification({ id: user.id, email: user.email! }, tx));
  if (sent) await recordMailboxEmail("emailVerification", mailboxKey(email));
  return { ok: true, data: { sent: true } };
}
