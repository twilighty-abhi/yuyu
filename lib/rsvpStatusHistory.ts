import "server-only";

import type { Prisma } from "@prisma/client";

/*
 * Registration status history (docs/ARCHITECTURE.md, "Registration status
 * history"). The `rsvp_status_history` trigger on "RSVP" writes one
 * `RsvpStatusChange` row for every creation, status change and deletion,
 * whatever code path made it. Application code never inserts history rows;
 * it only says *why*, once per transaction (or per step), with
 * `setRsvpChangeReason`. The value is transaction-local
 * (`set_config(..., true)`), so it can never leak into another request on a
 * pooled connection, and a path that does not set it is recorded as
 * 'unknown', which is still a correct row.
 */

/** Every reason the trigger accepts. Keep in step with the CHECK and the trigger in 20270113000000_rsvp_status_changes. */
export const RSVP_CHANGE_REASONS = [
  /** A sign-up: the public form, the mobile app, an organiser's manual add, a pass booking. */
  "register",
  /**
   * The guest cancelled (their ticket link, account, or the mobile app), or
   * left their team; or an organiser or machine API client cancelled on the
   * guest's behalf (cancelRegistrationForActor; the audit log names who).
   */
  "guest-cancel",
  /** Released after the guest answered "No" to "Are you still coming?". */
  "attendance-decline",
  /** Cancelled through an event-group booking's manage link. */
  "pass-cancel",
  /** Removed by an organiser (Guests, or deleting a team). */
  "organiser-remove",
  /** Brought back by an organiser's Undo. */
  "restore",
  "approve",
  "decline",
  /** An organiser gave a waitlisted person a place. */
  "promote",
  /** An organiser reversed a decline (confirmed, or waitlisted when full). */
  "reaccept",
  /** Moved off the waitlist automatically when a place was freed. */
  "auto-promote",
  /** A team change: joining, leaving, moving or disbanding a team. */
  "team",
  /** Admitted at the door by a pass scan. */
  "walk-in",
  /** A walk-in's only check-in was undone, which deletes the registration. */
  "walk-in-undo",
  /** Added to the event crew, or a registration converted to a crew ticket. */
  "crew",
  "unknown",
] as const;

export type RsvpChangeReason = (typeof RSVP_CHANGE_REASONS)[number];

const SETTING = "yuyu.rsvp_change_reason";

/**
 * Name the reason for the registration changes the rest of this transaction
 * makes (until another call changes it). One cheap statement; call it right
 * before the writes it describes, inside the same `prisma.$transaction`.
 */
export async function setRsvpChangeReason(tx: Prisma.TransactionClient, reason: RsvpChangeReason): Promise<void> {
  await tx.$queryRaw`SELECT set_config(${SETTING}, ${reason}, true)::text AS "reason"`;
}

/**
 * Run `fn` with `reason` and put the previous reason back afterwards. For a
 * helper that runs inside other paths' transactions (the automatic waitlist
 * promotion after a cancellation), so the caller's later writes keep the
 * caller's reason.
 */
export async function withRsvpChangeReason<T>(tx: Prisma.TransactionClient, reason: RsvpChangeReason, fn: () => Promise<T>): Promise<T> {
  // OFFSET 0 keeps the subquery from being flattened, so the old value is read before it is replaced.
  const rows = await tx.$queryRaw<Array<{ previous: string | null }>>`
    SELECT p."previous", set_config(${SETTING}, ${reason}, true)::text AS "reason"
    FROM (SELECT current_setting(${SETTING}, true) AS "previous" OFFSET 0) p
  `;
  const previous = rows?.[0]?.previous ?? "";
  const result = await fn();
  await tx.$queryRaw`SELECT set_config(${SETTING}, ${previous}, true)::text AS "reason"`;
  return result;
}
