import { Prisma } from "@prisma/client";

/**
 * Capacity-critical transactions (sign-ups, group bookings) queue on an
 * Event row lock. Under a burst they may wait for a pool connection longer
 * than Prisma's 2 s default `maxWait`, so they get explicit, longer limits.
 * The pool itself is sized with `connection_limit` / `pool_timeout` on
 * DATABASE_URL (docs/CONFIGURATION.md).
 */
export const CAPACITY_TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 15_000 } as const;

/** Shown when a registration could not get a turn in time; nothing was saved. */
export const REGISTRATION_BUSY_MESSAGE = "Registration is busy right now. Nothing was saved, so please try again in a moment.";

/** UI-safe message for a check-in or undo that raced a change to the event's check-in settings. */
export const CHECK_IN_SETTINGS_CHANGED = "Check-in settings changed. Try again.";

/** An approval, decline or promotion found the registration already changed by someone else; nothing was saved. */
export const RSVP_CHANGED_CONCURRENTLY_MESSAGE = "This RSVP was changed by another organiser.";

/**
 * Refusals that mean "nothing was saved because of a race; the same request
 * may succeed if sent again". The machine API answers them with a retryable
 * `503 BUSY` that does not use up the request's Idempotency-Key
 * (lib/api/v1/writeResults.ts).
 */
export const RETRYABLE_REFUSAL_MESSAGES: ReadonlySet<string> = new Set([
  REGISTRATION_BUSY_MESSAGE,
  CHECK_IN_SETTINGS_CHANGED,
  RSVP_CHANGED_CONCURRENTLY_MESSAGE,
]);

/**
 * Prisma's "could not start the transaction in time" (P2028, also used for an
 * expired interactive transaction) and "write conflict or deadlock, retry"
 * (P2034). Either way the transaction rolled back, so a retry is safe.
 */
export function isTransactionBusyError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && (error.code === "P2028" || error.code === "P2034");
}
