import "server-only";

import bcrypt from "bcryptjs";
import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { consumeMfaCode, consumeRecoveryCode, decryptMfaSecret } from "@/lib/mfa";
import { attemptSecondFactor, mfaLockedMessage, type MfaChallengeSurface } from "@/lib/mfaLockout";

/*
 * Proof of the account for takeover-grade changes (docs/SECURITY.md,
 * "Authentication"): changing the sign-in email, turning on two-step
 * verification and deleting the account. A sign-in within the last 10
 * minutes (lib/reauth.ts, checked by the caller) is not enough on its own,
 * because anyone holding a fresh session cookie has that. On top of it:
 *
 * - two-step verification on: a current authenticator code, claimed once
 *   (consumeMfaCode) and counted with the account's other second-factor
 *   attempts (lib/mfaLockout.ts); a recovery code only where the caller allows it;
 * - otherwise, a password account: its current password;
 * - otherwise (signed in with Google only): nothing more than the recent sign-in.
 *
 * The caller applies its `auth` rate limit before this runs, as the password
 * change does, so wrong passwords are limited per client address and account.
 */

export type AccountProofKind = "totp" | "password" | "none";

/** Which proof an account gives. Booleans only, so the page can pass it to the browser. */
export function accountProofKind(user: { mfaEnabled: boolean; hasPassword: boolean }): AccountProofKind {
  if (user.mfaEnabled) return "totp";
  if (user.hasPassword) return "password";
  return "none";
}

export const accountProofFields = {
  /** The current password, for an account without two-step verification. */
  currentPassword: z.string().max(128).optional(),
  /** An authenticator code (or, where allowed, a recovery code) for an account with two-step verification. */
  code: z.string().trim().max(32).optional(),
};

export type AccountProofInput = { currentPassword?: string; code?: string };

export type AccountProofResult = { ok: true } | { ok: false; error: string };

export const PASSWORD_REQUIRED = "Enter your current password.";
export const PASSWORD_INCORRECT = "Current password is incorrect.";

/**
 * Checks the proof for `userId`. `allowRecoveryCode` accepts a recovery code
 * in place of an authenticator code (account deletion: the person may have
 * lost the authenticator); a used recovery code is removed and audited in one
 * transaction.
 */
export async function verifyAccountProof(
  userId: string,
  surface: MfaChallengeSurface,
  input: AccountProofInput,
  options: { allowRecoveryCode?: boolean } = {},
): Promise<AccountProofResult> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, passwordHash: true, mfaSecretEncrypted: true } });
  if (!user) return { ok: false, error: "Account not found." };

  if (user.mfaSecretEncrypted) {
    const allowRecovery = options.allowRecoveryCode === true;
    const missing = allowRecovery ? "Enter the code from your authenticator app, or a recovery code." : "Enter the six-digit code from your authenticator app.";
    const code = input.code?.trim() ?? "";
    if (!code || !user.email) return { ok: false, error: missing };
    const email = user.email;
    const seed = user.mfaSecretEncrypted;
    const attempt = await attemptSecondFactor(userId, surface, async () => {
      if (await consumeMfaCode(decryptMfaSecret(seed, { userId, purpose: "seed" }), email, code)) return true;
      if (!allowRecovery) return false;
      return prisma.$transaction(async (tx) => {
        if (!(await consumeRecoveryCode(userId, code, tx))) return false;
        await tx.auditEvent.create({ data: { action: "MFA_RECOVERY_CODE_USED", actorUserId: userId, targetType: "User", targetId: userId, metadata: { context: surface } } });
        return true;
      });
    });
    if (attempt.status === "locked") return { ok: false, error: mfaLockedMessage(attempt.retryAfterSeconds) };
    if (attempt.status !== "ok") return { ok: false, error: allowRecovery ? "Invalid authenticator or recovery code." : "Invalid authenticator code." };
    return { ok: true };
  }

  if (user.passwordHash) {
    const password = input.currentPassword ?? "";
    if (!password) return { ok: false, error: PASSWORD_REQUIRED };
    if (!(await bcrypt.compare(password, user.passwordHash))) return { ok: false, error: PASSWORD_INCORRECT };
    return { ok: true };
  }

  // Google only: the recent sign-in the caller checked is the proof.
  return { ok: true };
}
