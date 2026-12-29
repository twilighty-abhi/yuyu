"use server";

import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { requireAuth } from "@/lib/permissions";
import { hasRecentAuthentication } from "@/lib/reauth";
import { consumeMfaCode, createMfaEnrollment, decryptMfaSecret, encryptMfaSecret, generateRecoveryCodes, hashRecoveryCode, recoveryCodeHashCandidates } from "@/lib/mfa";
import { accountProofFields, verifyAccountProof } from "@/lib/accountProof";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { attemptSecondFactor, mfaLockedMessage } from "@/lib/mfaLockout";
import type { ActionResult } from "./org";
import { revokeAllSessionsForUser } from "@/lib/core/accountSecurity";
import { revokeUserMobileSessions } from "@/lib/mobileAuth";
import { revokeMcpGrantsForUser } from "@/lib/core/mcpConnections";

const codeSchema = z.object({ code: z.string().trim().min(6).max(32) });

const beginSchema = z.object({ currentPassword: accountProofFields.currentPassword }).strict();

/**
 * Starts authenticator setup. Needs a recent sign-in and, for a password
 * account, the current password (lib/accountProof.ts): otherwise a fresh
 * session cookie alone could add an authenticator the owner doesn't hold.
 */
export async function beginMfaEnrollment(input: unknown = {}): Promise<ActionResult<{ secret: string; uri: string }>> {
  const session = await requireAuth();
  if (!(await hasRecentAuthentication())) return { ok: false, error: "Sign in again before enabling MFA." };
  if (!session.user.email) return { ok: false, error: "An email address is required to enable MFA." };
  if (await isActionRateLimited("auth", session.user.id)) return { ok: false, error: "Too many attempts. Please try again later." };
  const parsed = beginSchema.safeParse(input ?? {});
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const current = await prisma.user.findUnique({ where: { id: session.user.id }, select: { mfaSecretEncrypted: true, sessionVersion: true } });
  if (!current || current.mfaSecretEncrypted) return { ok: false, error: "Disable existing MFA before starting a new setup." };
  const proven = await verifyAccountProof(session.user.id, "enable_mfa", parsed.data);
  if (!proven.ok) return { ok: false, error: proven.error };
  const enrollment = createMfaEnrollment(session.user.email);
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${session.user.id} FOR UPDATE`;
    await tx.verificationToken.deleteMany({ where: { identifier: `mfa:${session.user.id}` } });
    await tx.verificationToken.create({
      data: {
        identifier: `mfa:${session.user.id}`,
        token: encryptMfaSecret(JSON.stringify({ secret: enrollment.secret, sessionVersion: current.sessionVersion }), { userId: session.user.id, purpose: "enrolment" }),
        expires: new Date(Date.now() + 10 * 60_000),
      },
    });
  });
  return { ok: true, data: enrollment };
}

export async function confirmMfaEnrollment(input: unknown): Promise<ActionResult<{ recoveryCodes: string[] }>> {
  const session = await requireAuth();
  if (await isActionRateLimited("auth", session.user.id)) {
    return { ok: false, error: "Too many attempts. Please try again later." };
  }
  const parsed = codeSchema.safeParse(input);
  if (!parsed.success || !session.user.email) return { ok: false, error: "Enter a valid authenticator code." };
  if (!(await hasRecentAuthentication())) return { ok: false, error: "Sign in again before enabling MFA." };
  const pending = await prisma.verificationToken.findFirst({
    where: { identifier: `mfa:${session.user.id}`, expires: { gt: new Date() } },
    orderBy: { expires: "desc" },
  });
  if (!pending) return { ok: false, error: "MFA setup expired. Start again." };
  let setup: { secret: string; sessionVersion: number };
  try {
    setup = JSON.parse(decryptMfaSecret(pending.token, { userId: session.user.id, purpose: "enrolment" }));
    if (typeof setup.secret !== "string" || !Number.isSafeInteger(setup.sessionVersion)) throw new Error("Invalid setup");
  } catch { return { ok: false, error: "MFA setup expired. Start again." }; }
  const { secret } = setup;
  // Claimed like any other authenticator code, so the code that turned MFA on can't be used again (for example to sign in).
  if (!(await consumeMfaCode(secret, session.user.email, parsed.data.code))) return { ok: false, error: "Invalid authenticator code." };
  const recoveryCodes = generateRecoveryCodes();
  const enabled = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${session.user.id} FOR UPDATE`;
    const consumed = await tx.verificationToken.deleteMany({ where: { identifier: `mfa:${session.user.id}`, token: pending.token, expires: { gt: new Date() } } });
    if (consumed.count !== 1) return false;
    const updated = await tx.user.updateMany({
      where: { id: session.user.id, mfaSecretEncrypted: null, sessionVersion: setup.sessionVersion },
      data: {
        mfaSecretEncrypted: encryptMfaSecret(secret, { userId: session.user.id, purpose: "seed" }),
        mfaEnabledAt: new Date(),
        recoveryCodeHashes: recoveryCodes.map((recoveryCode) => hashRecoveryCode(session.user.id, recoveryCode)),
        sessionVersion: { increment: 1 },
      },
    });
    if (updated.count !== 1) return false;
    await tx.verificationToken.deleteMany({ where: { identifier: `mfa:${session.user.id}` } });
    await revokeUserMobileSessions(tx, session.user.id);
    await revokeMcpGrantsForUser(tx, session.user.id);
    await tx.auditEvent.create({ data: { action: "MFA_ENABLED", actorUserId: session.user.id, targetType: "User", targetId: session.user.id } });
    return true;
  });
  if (!enabled) return { ok: false, error: "MFA setup changed or expired. Start again." };
  return { ok: true, data: { recoveryCodes } };
}

export async function disableMfa(input: unknown): Promise<ActionResult> {
  const session = await requireAuth();
  if (await isActionRateLimited("auth", session.user.id)) {
    return { ok: false, error: "Too many attempts. Please try again later." };
  }
  const parsed = codeSchema.safeParse(input);
  if (!parsed.success || !session.user.email) return { ok: false, error: "Enter an authenticator or recovery code." };
  if (!(await hasRecentAuthentication())) return { ok: false, error: "Sign in again before disabling MFA." };
  const user = await prisma.user.findUnique({ where: { id: session.user.id }, select: { mfaSecretEncrypted: true, recoveryCodeHashes: true, sessionVersion: true } });
  if (!user?.mfaSecretEncrypted) return { ok: false, error: "MFA is not enabled." };
  const email = session.user.email;
  const mfaSecretEncrypted = user.mfaSecretEncrypted;
  const proof = { validTotp: false };
  // The current hash, or the one stored before recovery codes were keyed from MFA_ENCRYPTION_KEY.
  const recoveryHashes = recoveryCodeHashCandidates(session.user.id, parsed.data.code);
  // Shares the per-account count of wrong codes with sign-in (lib/mfaLockout.ts).
  const attempt = await attemptSecondFactor(session.user.id, "disable_mfa", async () => {
    proof.validTotp = await consumeMfaCode(decryptMfaSecret(mfaSecretEncrypted, { userId: session.user.id, purpose: "seed" }), email, parsed.data.code);
    return proof.validTotp || recoveryHashes.some((hash) => user.recoveryCodeHashes.includes(hash));
  });
  if (attempt.status === "locked") return { ok: false, error: mfaLockedMessage(attempt.retryAfterSeconds) };
  if (attempt.status !== "ok") return { ok: false, error: "Invalid authenticator or recovery code." };
  const { validTotp } = proof;
  const disabled = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${session.user.id} FOR UPDATE`;
    const updated = await tx.user.updateMany({ where: { id: session.user.id, mfaSecretEncrypted: user.mfaSecretEncrypted, sessionVersion: user.sessionVersion, ...(!validTotp ? { recoveryCodeHashes: { hasSome: recoveryHashes } } : {}) }, data: { mfaSecretEncrypted: null, mfaEnabledAt: null, recoveryCodeHashes: [], sessionVersion: { increment: 1 } } });
    if (updated.count !== 1) return false;
    await tx.verificationToken.deleteMany({ where: { identifier: `mfa:${session.user.id}` } });
    await revokeUserMobileSessions(tx, session.user.id);
    await revokeMcpGrantsForUser(tx, session.user.id);
    if (!validTotp) await tx.auditEvent.create({ data: { action: "MFA_RECOVERY_CODE_USED", actorUserId: session.user.id, targetType: "User", targetId: session.user.id, metadata: { context: "disable_mfa" } } });
    await tx.auditEvent.create({ data: { action: "MFA_DISABLED", actorUserId: session.user.id, targetType: "User", targetId: session.user.id } });
    return true;
  });
  if (!disabled) return { ok: false, error: "Account security changed. Sign in again and retry." };
  return { ok: true };
}

const totpSchema = z.object({ code: z.string().trim().regex(/^\d{6}$/) });

/**
 * Replace every recovery code with a new set, shown once. Needs a recent
 * sign-in and a current authenticator code. A recovery code is not accepted
 * as proof, so one leaked code cannot be turned into ten new ones.
 */
export async function regenerateRecoveryCodes(input: unknown): Promise<ActionResult<{ recoveryCodes: string[] }>> {
  const session = await requireAuth();
  if (await isActionRateLimited("auth", session.user.id)) {
    return { ok: false, error: "Too many attempts. Please try again later." };
  }
  const parsed = totpSchema.safeParse(input);
  if (!parsed.success || !session.user.email) return { ok: false, error: "Enter the six-digit code from your authenticator app." };
  if (!(await hasRecentAuthentication())) return { ok: false, error: "Sign in again before replacing recovery codes." };
  const user = await prisma.user.findUnique({ where: { id: session.user.id }, select: { mfaSecretEncrypted: true, sessionVersion: true } });
  if (!user?.mfaSecretEncrypted) return { ok: false, error: "MFA is not enabled." };
  const email = session.user.email;
  const mfaSecretEncrypted = user.mfaSecretEncrypted;
  // Claimed like a sign-in code, so the same code cannot be replayed here, and
  // counted with the account's other second-factor attempts (lib/mfaLockout.ts).
  const attempt = await attemptSecondFactor(session.user.id, "regenerate_recovery_codes", async () =>
    consumeMfaCode(decryptMfaSecret(mfaSecretEncrypted, { userId: session.user.id, purpose: "seed" }), email, parsed.data.code));
  if (attempt.status === "locked") return { ok: false, error: mfaLockedMessage(attempt.retryAfterSeconds) };
  if (attempt.status !== "ok") return { ok: false, error: "Invalid authenticator code." };
  const recoveryCodes = generateRecoveryCodes();
  const replaced = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${session.user.id} FOR UPDATE`;
    const updated = await tx.user.updateMany({
      where: { id: session.user.id, mfaSecretEncrypted: user.mfaSecretEncrypted, sessionVersion: user.sessionVersion },
      data: { recoveryCodeHashes: recoveryCodes.map((recoveryCode) => hashRecoveryCode(session.user.id, recoveryCode)) },
    });
    if (updated.count !== 1) return false;
    // No metadata: the new codes and their hashes never reach the audit log.
    await tx.auditEvent.create({ data: { action: "MFA_RECOVERY_CODES_REGENERATED", actorUserId: session.user.id, targetType: "User", targetId: session.user.id } });
    return true;
  });
  if (!replaced) return { ok: false, error: "Account security changed. Sign in again and retry." };
  return { ok: true, data: { recoveryCodes } };
}

export async function revokeAllSessions(): Promise<ActionResult> {
  const session = await requireAuth();
  if (!(await hasRecentAuthentication())) return { ok: false, error: "Sign in again before revoking sessions." };
  if (await isActionRateLimited("auth", session.user.id)) return { ok: false, error: "Too many attempts. Please try again later." };
  // Shared with the mobile API's "sign out everywhere" (lib/core/accountSecurity.ts).
  await revokeAllSessionsForUser(session.user.id);
  return { ok: true };
}
