import "server-only";

import { cache } from "react";
import { prisma } from "@/lib/db";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";
import type { CancellationRow, HistoryDay, StatusHistorySummary } from "@/components/event-dashboard/analytics/statusHistory";

/*
 * Loader for the "Sign-ups, cancellations and the waitlist" section of the
 * event Analytics tab, read from the registration status history
 * (`RsvpStatusChange`, written by the `rsvp_status_history` trigger; see
 * lib/rsvpStatusHistory.ts). The event has already been resolved inside its
 * organisation and the caller holds `canViewAnalytics`. Every query is
 * scoped to that event id and aggregated in PostgreSQL; only counts, medians
 * and times leave this module (no names, emails, tokens or answers, and no
 * registration ids). Crew tickets and walk-ins are left out, as elsewhere on
 * the tab.
 */

type StepsRow = {
  firstChangeAt: Date | null;
  waitlistJoined: number;
  promoted: number;
  autoPromoted: number;
  leftWaitlist: number;
  medianWaitSeconds: number | null;
  approvalRequests: number;
  approved: number;
  declined: number;
  withdrawn: number;
  medianDecisionSeconds: number | null;
};

type RegistrationsRow = {
  current: number;
  untracked: number;
  waitingNow: number;
  pendingNow: number;
  medianPendingSeconds: number | null;
  oldestPendingSeconds: number | null;
  confirmed: number;
  noShows: number;
  confirmedFromWaitlist: number;
  noShowsFromWaitlist: number;
  confirmedApproved: number;
  noShowsApproved: number;
};

export const loadStatusHistory = cache(
  async (event: { id: string; timezone: string; startDateTime: Date; endDateTime: Date }, now: Date): Promise<StatusHistorySummary | null> => {
    const eventId = event.id;
    const [days, cancellations, steps, registrations] = await Promise.all([
      // Sign-ups (creations, not Undo restores) and cancellations or removals per local day.
      prisma.$queryRaw<HistoryDay[]>`
        SELECT to_char((c."occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE ${event.timezone}, 'YYYY-MM-DD') AS "day",
               COUNT(*) FILTER (WHERE c."fromStatus" IS NULL AND c."reason" <> 'restore')::int AS "signUps",
               COUNT(*) FILTER (WHERE c."toStatus" IS NULL)::int AS "removed"
        FROM "RsvpStatusChange" c
        WHERE c."eventId" = ${eventId} AND NOT c."isCrew" AND NOT c."isWalkIn"
        GROUP BY 1
        ORDER BY 1
      `,
      // Cancellations and removals by reason and by how long before the start.
      prisma.$queryRaw<CancellationRow[]>`
        SELECT c."reason",
               CASE
                 WHEN c."occurredAt" >= e."startDateTime" THEN 'after-start'
                 WHEN e."startDateTime" - c."occurredAt" < interval '1 day' THEN 'last-day'
                 WHEN e."startDateTime" - c."occurredAt" < interval '3 days' THEN '1-2'
                 WHEN e."startDateTime" - c."occurredAt" < interval '8 days' THEN '3-7'
                 WHEN e."startDateTime" - c."occurredAt" < interval '15 days' THEN '8-14'
                 ELSE '15-plus'
               END AS "bucket",
               COUNT(*)::int AS "count"
        FROM "RsvpStatusChange" c
        INNER JOIN "Event" e ON e."id" = c."eventId"
        WHERE c."eventId" = ${eventId} AND c."toStatus" IS NULL AND NOT c."isCrew" AND NOT c."isWalkIn"
        GROUP BY 1, 2
      `,
      // Waitlist and approval flow: each change paired with the next one for the same registration.
      prisma.$queryRaw<StepsRow[]>`
        WITH steps AS (
          SELECT c."fromStatus", c."toStatus", c."reason", c."occurredAt",
                 lead(c."toStatus") OVER w AS "nextStatus",
                 lead(c."occurredAt") OVER w AS "nextAt"
          FROM "RsvpStatusChange" c
          WHERE c."eventId" = ${eventId} AND NOT c."isCrew" AND NOT c."isWalkIn"
          WINDOW w AS (PARTITION BY c."rsvpId" ORDER BY c."occurredAt", c."id")
        )
        SELECT MIN("occurredAt") AS "firstChangeAt",
               COUNT(*) FILTER (WHERE "toStatus" = 'WAITLISTED')::int AS "waitlistJoined",
               COUNT(*) FILTER (WHERE "fromStatus" = 'WAITLISTED' AND "toStatus" = 'CONFIRMED')::int AS "promoted",
               COUNT(*) FILTER (WHERE "fromStatus" = 'WAITLISTED' AND "toStatus" = 'CONFIRMED' AND "reason" = 'auto-promote')::int AS "autoPromoted",
               COUNT(*) FILTER (WHERE "fromStatus" = 'WAITLISTED' AND ("toStatus" IS NULL OR "toStatus" = 'REJECTED'))::int AS "leftWaitlist",
               (percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM ("nextAt" - "occurredAt"))::float8)
                 FILTER (WHERE "toStatus" = 'WAITLISTED' AND "nextStatus" = 'CONFIRMED'))::float8 AS "medianWaitSeconds",
               COUNT(*) FILTER (WHERE "toStatus" = 'PENDING_APPROVAL')::int AS "approvalRequests",
               COUNT(*) FILTER (WHERE "fromStatus" = 'PENDING_APPROVAL' AND "toStatus" = 'CONFIRMED')::int AS "approved",
               COUNT(*) FILTER (WHERE "fromStatus" = 'PENDING_APPROVAL' AND "toStatus" = 'REJECTED')::int AS "declined",
               COUNT(*) FILTER (WHERE "fromStatus" = 'PENDING_APPROVAL' AND "toStatus" IS NULL)::int AS "withdrawn",
               (percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM ("nextAt" - "occurredAt"))::float8)
                 FILTER (WHERE "toStatus" = 'PENDING_APPROVAL' AND "nextStatus" IN ('CONFIRMED', 'REJECTED')))::float8 AS "medianDecisionSeconds"
        FROM steps
      `,
      // Today's registrations against the history: made before recording began,
      // waiting now, and (after the event) who came by how they got their place.
      prisma.$queryRaw<RegistrationsRow[]>`
        WITH paths AS (
          SELECT c."rsvpId",
                 bool_or(c."fromStatus" IS NULL) AS "tracked",
                 bool_or(c."fromStatus" = 'WAITLISTED' AND c."toStatus" = 'CONFIRMED') AS "viaWaitlist",
                 bool_or(c."fromStatus" = 'PENDING_APPROVAL' AND c."toStatus" = 'CONFIRMED') AS "viaApproval"
          FROM "RsvpStatusChange" c
          WHERE c."eventId" = ${eventId}
          GROUP BY c."rsvpId"
        )
        SELECT COUNT(*)::int AS "current",
               COUNT(*) FILTER (WHERE p."tracked" IS NOT TRUE)::int AS "untracked",
               COUNT(*) FILTER (WHERE r."status" = 'WAITLISTED')::int AS "waitingNow",
               COUNT(*) FILTER (WHERE r."status" = 'PENDING_APPROVAL')::int AS "pendingNow",
               (percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (${sqlUtcTimestamp(now)} - r."createdAt"))::float8)
                 FILTER (WHERE r."status" = 'PENDING_APPROVAL'))::float8 AS "medianPendingSeconds",
               (MAX(EXTRACT(EPOCH FROM (${sqlUtcTimestamp(now)} - r."createdAt"))) FILTER (WHERE r."status" = 'PENDING_APPROVAL'))::float8 AS "oldestPendingSeconds",
               COUNT(*) FILTER (WHERE r."status" = 'CONFIRMED')::int AS "confirmed",
               COUNT(*) FILTER (WHERE r."status" = 'CONFIRMED' AND r."checkedInAt" IS NULL)::int AS "noShows",
               COUNT(*) FILTER (WHERE r."status" = 'CONFIRMED' AND p."viaWaitlist")::int AS "confirmedFromWaitlist",
               COUNT(*) FILTER (WHERE r."status" = 'CONFIRMED' AND p."viaWaitlist" AND r."checkedInAt" IS NULL)::int AS "noShowsFromWaitlist",
               COUNT(*) FILTER (WHERE r."status" = 'CONFIRMED' AND p."viaApproval" AND p."viaWaitlist" IS NOT TRUE)::int AS "confirmedApproved",
               COUNT(*) FILTER (WHERE r."status" = 'CONFIRMED' AND p."viaApproval" AND p."viaWaitlist" IS NOT TRUE AND r."checkedInAt" IS NULL)::int AS "noShowsApproved"
        FROM "RSVP" r
        LEFT JOIN paths p ON p."rsvpId" = r."id"
        WHERE r."eventId" = ${eventId} AND NOT r."isCrew" AND NOT r."isWalkIn"
      `,
    ]);
    const flow = steps[0];
    if (!flow?.firstChangeAt) return null;
    const regs = registrations[0]!;
    const ended = event.endDateTime < now;
    return {
      trackedSince: flow.firstChangeAt,
      days,
      cancellations,
      current: regs.current,
      untracked: regs.untracked,
      waitlist: {
        joined: flow.waitlistJoined,
        promoted: flow.promoted,
        autoPromoted: flow.autoPromoted,
        left: flow.leftWaitlist,
        medianWaitSeconds: flow.medianWaitSeconds,
        waitingNow: regs.waitingNow,
      },
      approvals: {
        requests: flow.approvalRequests,
        approved: flow.approved,
        declined: flow.declined,
        withdrawn: flow.withdrawn,
        medianDecisionSeconds: flow.medianDecisionSeconds,
        pendingNow: regs.pendingNow,
        medianPendingSeconds: regs.medianPendingSeconds,
        oldestPendingSeconds: regs.oldestPendingSeconds,
      },
      noShows: ended
        ? {
            confirmed: regs.confirmed,
            noShows: regs.noShows,
            fromWaitlist: { confirmed: regs.confirmedFromWaitlist, noShows: regs.noShowsFromWaitlist },
            approved: { confirmed: regs.confirmedApproved, noShows: regs.noShowsApproved },
          }
        : null,
    };
  },
);
