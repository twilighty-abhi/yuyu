import "server-only";

import bcrypt from "bcryptjs";
import { cookies } from "next/headers";
import { z } from "@/lib/zod";
import { checkSignInRateLimit } from "@/lib/actionRateLimit";
import { prisma } from "@/lib/db";
import { recordRateLimitHit } from "@/lib/rateLimit";
import { knownDeviceCookieName, knownDeviceEntry, readMobileDeviceToken } from "@/lib/knownDevice";
import { consumeMfaCode, consumeRecoveryCode, decryptMfaSecret } from "@/lib/mfa";
import { attemptSecondFactor } from "@/lib/mfaLockout";

/*
 * Email + password verification shared by the web Auth.js Credentials
 * provider and mobile sign-in, so both apply the same rate limits, equal-work
 * bcrypt comparison, inbox-verification gate and MFA/recovery-code rules.
 */

export const credentialsSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1).max(128),
  totp: z.string().trim().max(32).optional(),
});

// Equal bcrypt work for missing and OAuth-only accounts prevents the obvious
// timing oracle. This is a fixed non-secret dummy hash.
const DUMMY_HASH = "$2b$12$R9h/cIPz0gi.URNNX3kh2OPST9/PgBkqquzi.Ss7KIUgO2t0jWMUW";

export type VerifiedCredentialUser = {
  id: string;
  name: string | null;
  email: string | null;
  image: string | null;
  sessionVersion: number;
};

export type CredentialVerification =
  | { ok: true; user: VerifiedCredentialUser }
  /** Malformed input or a wrong email, password or second factor. Never more specific. */
  | { ok: false; reason: "invalid" }
  | { ok: false; reason: "rate_limited" }
  /** Only after a correct password. */
  | { ok: false; reason: "mfa_required" }
  /** Only after a correct password: too many wrong second-factor codes, the code was not looked at. */
  | { ok: false; reason: "mfa_locked"; retryAfterSeconds: number }
  /** Only after a correct password. */
  | { ok: false; reason: "email_verification_required" }
  /** Only after a correct password and second factor: the account is waiting to be deleted (docs/ACCOUNT_DELETION.md). */
  | { ok: false; reason: "deletion_pending" };

/**
 * Removing a recovery code and recording its use commit together, so a code
 * is never spent without a trace. The audit row holds no code or hash.
 */
function consumeRecoveryCodeAtSignIn(userId: string, code: string) {
  return prisma.$transaction(async (tx) => {
    if (!(await consumeRecoveryCode(userId, code, tx))) return false;
    await tx.auditEvent.create({
      data: { action: "MFA_RECOVERY_CODE_USED", actorUserId: userId, targetType: "User", targetId: userId, metadata: { context: "sign_in" } },
    });
    return true;
  });
}

export type CredentialOptions = {
  /** Mobile sign-in only: the `X-Yuyu-Device-Token` header (lib/knownDevice.ts). */
  deviceToken?: string | null;
};

export async function verifyPasswordCredentials(raw: unknown, options: CredentialOptions = {}): Promise<CredentialVerification> {
  const parsed = credentialsSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: "invalid" };
  const { email, password } = parsed.data;
  // Per client address, per (account, client address) and per account, in
  // that order; see checkSignInRateLimit. A browser or app that signed in to
  // this account before skips only the account-wide key.
  const limit = await checkSignInRateLimit(email, { knownDevice: await isKnownDevice(email, options.deviceToken) });
  if (limit.accountLimitTripped) await recordAccountSignInLimit(email);
  if (limit.limited) return { ok: false, reason: "rate_limited" };

  const user = await prisma.user.findUnique({
    where: { email },
    select: {
      id: true,
      name: true,
      email: true,
      image: true,
      passwordHash: true,
      sessionVersion: true,
      emailVerified: true,
      mfaSecretEncrypted: true,
      deleteScheduledAt: true,
    },
  });
  const ok = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH);
  if (!user?.passwordHash || !ok) {
    if (user) noteFailedPasswordSignIn(user.id);
    return { ok: false, reason: "invalid" };
  }
  if (!user.emailVerified) return { ok: false, reason: "email_verification_required" };

  if (user.mfaSecretEncrypted) {
    const code = parsed.data.totp ?? "";
    if (!user.email) return { ok: false, reason: "invalid" };
    if (!code) return { ok: false, reason: "mfa_required" };
    const userId = user.id;
    const accountEmail = user.email;
    const mfaSecretEncrypted = user.mfaSecretEncrypted;
    // Counted per account only from here on, after the password was correct.
    const attempt = await attemptSecondFactor(userId, "sign_in", async () => {
      const validTotp = await consumeMfaCode(decryptMfaSecret(mfaSecretEncrypted, { userId, purpose: "seed" }), accountEmail, code);
      return validTotp || consumeRecoveryCodeAtSignIn(userId, code);
    });
    if (attempt.status === "locked") return { ok: false, reason: "mfa_locked", retryAfterSeconds: attempt.retryAfterSeconds };
    if (attempt.status !== "ok") return { ok: false, reason: "invalid" };
  }
  // Sign-in stops while a deletion is pending; the emailed Keep my account link restores it.
  if (user.deleteScheduledAt) return { ok: false, reason: "deletion_pending" };

  return {
    ok: true,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      image: user.image,
      sessionVersion: user.sessionVersion,
    },
  };
}

/**
 * True when this browser carries a valid known-device cookie, or this app sent
 * a valid device token, for this email (lib/knownDevice.ts), the user id it
 * names still owns the email, and it carries the user's current
 * `sessionVersion`. Both only choose which rate-limit keys apply.
 */
async function isKnownDevice(email: string, deviceToken: string | null | undefined) {
  const fromToken = readMobileDeviceToken(deviceToken, email);
  let value: string | undefined;
  try {
    value = (await cookies()).get(knownDeviceCookieName())?.value;
  } catch {
    value = undefined; // Not inside a request.
  }
  const fromCookie = value ? knownDeviceEntry(value, email) : null;
  if (!fromToken && !fromCookie) return false;
  const owner = await prisma.user.findUnique({ where: { email }, select: { id: true, sessionVersion: true } });
  if (!owner) return false;
  // Both proofs name the sessionVersion they were issued for, so a password
  // change or reset, MFA on or off, or "sign out everywhere" retires them.
  const current = (proof: { userId: string; sessionVersion: number } | null) => Boolean(proof && proof.userId === owner.id && proof.sessionVersion === owner.sessionVersion);
  return current(fromToken) || current(fromCookie);
}

/**
 * The account-wide sign-in limit was just reached: many client addresses are
 * trying this account, and until the window ends nobody can sign in to it
 * with a password, its owner included. Written once per window, and only for
 * an existing account. No address, email or count is stored. Best effort: the
 * request that got here is refused either way.
 */
async function recordAccountSignInLimit(email: string) {
  try {
    const account = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (!account) return;
    await prisma.auditEvent.create({ data: { action: "SIGN_IN_ACCOUNT_LIMIT_REACHED", targetType: "User", targetId: account.id } });
  } catch {
    console.warn("[auth] Could not record the account sign-in limit event");
  }
}

/**
 * A wrong password for an existing account (web or app). Audited as
 * `SIGN_IN_PASSWORD_FAILED` at most once per account every 15 minutes
 * (`signInFailureAudit`), so a guesser can't flood the audit table: the row
 * says "wrong passwords were tried on this account in this window". It names
 * the account as the target only (whoever typed it is not known), and holds no
 * address, email or password. An unknown address writes nothing. Not awaited,
 * so the answer takes the same time whether or not the account exists; best
 * effort, and nothing is written when the limiter can't count (production
 * without Redis).
 */
export function noteFailedPasswordSignIn(userId: string): Promise<void> {
  return (async () => {
    const hit = await recordRateLimitHit("signInFailureAudit", `user:${userId}`);
    if (!hit || hit.count !== 1) return;
    await prisma.auditEvent.create({ data: { action: "SIGN_IN_PASSWORD_FAILED", targetType: "User", targetId: userId } });
  })().catch(() => {
    console.warn("[auth] Could not record a failed sign-in");
  });
}
