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

/**
 * Prisma's "could not start the transaction in time" (P2028, also used for an
 * expired interactive transaction) and "write conflict or deadlock, retry"
 * (P2034). Either way the transaction rolled back, so a retry is safe.
 */
export function isTransactionBusyError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && (error.code === "P2028" || error.code === "P2034");
}
