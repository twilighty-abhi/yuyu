import "server-only";

import { prisma } from "@/lib/db";
import { enqueueMfaLockoutNotice } from "@/lib/outbox";

/*
 * Per-account limit on second-factor guesses, kept in PostgreSQL so every
 * replica sees the same count. The request rate limiter alone allowed about
 * 14,000 authenticator-code guesses a day against an account whose password
 * was known.
 *
 * Only a caller who has already proven the first factor reaches this module:
 * the correct password at sign-in (web and mobile), or a signed-in session of
 * the account (super-admin step-up, disabling MFA). Someone who knows only the
 * email address can never add to the count, so the delay is not a way for a
 * stranger to keep the owner out.
 */

/** Consecutive wrong codes accepted before the next attempt has to wait. */
export const MFA_FREE_FAILED_ATTEMPTS = 5;
/** Delay after the fifth wrong code; it doubles with each further one. */
const MFA_BASE_DELAY_MS = 60_000;
/** Ceiling of the delay. From here on a guesser gets 96 attempts a day. */
export const MFA_MAX_DELAY_MS = 15 * 60_000;
/** A count with no attempt for this long starts again from zero. */
export const MFA_FAILURE_MEMORY_MS = 24 * 60 * 60_000;

/** Wait imposed once `failedAttempts` consecutive wrong codes are on record. */
export function mfaLockoutDelayMs(failedAttempts: number) {
  if (!Number.isFinite(failedAttempts) || failedAttempts < MFA_FREE_FAILED_ATTEMPTS) return 0;
  return Math.min(MFA_MAX_DELAY_MS, MFA_BASE_DELAY_MS * 2 ** (failedAttempts - MFA_FREE_FAILED_ATTEMPTS));
}

/** UI-safe text for a refused attempt. It starts with "Too many", like the other limits. */
export function mfaLockedMessage(retryAfterSeconds: number) {
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  return `Too many incorrect codes. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
}

/** Where the code was asked for. Stored in audit metadata; never holds the code. */
export type MfaChallengeSurface = "sign_in" | "super_admin_step_up" | "disable_mfa" | "regenerate_recovery_codes" | "delete_account" | "connect_assistant" | "change_email" | "enable_mfa";

export type SecondFactorOutcome =
  | { status: "ok" }
  | { status: "invalid" }
  /** Refused without looking at the code. */
  | { status: "locked"; retryAfterSeconds: number };

type AttemptState = { mfaFailedAttempts: number; mfaLastFailedAt: Date | null };

type Reservation =
  | { locked: true; retryAfterSeconds: number }
  | { locked: false; before: AttemptState; failedAttempts: number; at: Date; email: string | null };

/**
 * Count the attempt as failed before the code is looked at, under a lock on
 * the user row. Parallel guesses therefore cannot all pass an unlocked check:
 * the sixth request waits for the fifth and then sees the delay.
 */
async function reserveAttempt(userId: string): Promise<Reservation> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    const before = await tx.user.findUniqueOrThrow({
      where: { id: userId },
      select: { mfaFailedAttempts: true, mfaLastFailedAt: true, email: true },
    });
    const at = new Date();
    const sinceLast = before.mfaLastFailedAt ? at.getTime() - before.mfaLastFailedAt.getTime() : Infinity;
    const remembered = sinceLast < MFA_FAILURE_MEMORY_MS ? before.mfaFailedAttempts : 0;
    const waitMs = mfaLockoutDelayMs(remembered) - sinceLast;
    if (waitMs > 0) return { locked: true, retryAfterSeconds: Math.ceil(waitMs / 1000) };
    const failedAttempts = remembered + 1;
    await tx.user.update({ where: { id: userId }, data: { mfaFailedAttempts: failedAttempts, mfaLastFailedAt: at } });
    return { locked: false, before: { mfaFailedAttempts: before.mfaFailedAttempts, mfaLastFailedAt: before.mfaLastFailedAt }, failedAttempts, at, email: before.email };
  });
}

/**
 * Run one second-factor check for an account that has already passed its
 * first factor. `verify` looks at the code only when no delay is running. A
 * correct code clears the count. A wrong code keeps the reserved count and
 * writes an `MFA_CHALLENGE_FAILED` audit event; when the count starts or
 * extends a delay it also writes `MFA_CHALLENGE_LOCKED`, and the first delay
 * of a run queues an email to the account owner.
 */
export async function attemptSecondFactor(
  userId: string,
  surface: MfaChallengeSurface,
  verify: () => Promise<boolean>,
): Promise<SecondFactorOutcome> {
  const reservation = await reserveAttempt(userId);
  if (reservation.locked) return { status: "locked", retryAfterSeconds: reservation.retryAfterSeconds };

  let valid: boolean;
  try {
    valid = await verify();
  } catch (error) {
    // An unreadable seed or a database fault is not a guess. Give the attempt
    // back, unless another request has changed the count in the meantime.
    await prisma.user.updateMany({
      where: { id: userId, mfaFailedAttempts: reservation.failedAttempts, mfaLastFailedAt: reservation.at },
      data: reservation.before,
    }).catch(() => undefined);
    throw error;
  }

  if (valid) {
    await prisma.user.updateMany({ where: { id: userId }, data: { mfaFailedAttempts: 0, mfaLastFailedAt: null } });
    return { status: "ok" };
  }

  const delayMs = mfaLockoutDelayMs(reservation.failedAttempts);
  const metadata = { surface, failedAttempts: reservation.failedAttempts };
  // Counts and the surface only: never the code that was tried.
  await prisma.$transaction(async (tx) => {
    await tx.auditEvent.create({ data: { action: "MFA_CHALLENGE_FAILED", actorUserId: userId, targetType: "User", targetId: userId, metadata } });
    if (delayMs <= 0) return;
    await tx.auditEvent.create({
      data: { action: "MFA_CHALLENGE_LOCKED", actorUserId: userId, targetType: "User", targetId: userId, metadata: { ...metadata, lockSeconds: delayMs / 1000 } },
    });
    // One notice when a run of wrong codes first pauses entry, not one per further code.
    if (reservation.failedAttempts === MFA_FREE_FAILED_ATTEMPTS && reservation.email) {
      await enqueueMfaLockoutNotice(tx, { to: reservation.email, surface });
    }
  });
  return { status: "invalid" };
}
