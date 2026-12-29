import "server-only";

import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { decodeTimeCursor, encodeTimeCursor } from "@/lib/keysetCursor";
import { checkInDayToDbDate, isCheckInDayDate } from "@/lib/checkInDays";

/*
 * "Recent check-ins" on the check-in desk and the PIN-unlocked venue station:
 * newest first, keyset-paged on (checkedInAt, id). Names, emails and times
 * only (never ticket tokens). Callers must already have authorised the event
 * (CHECK_IN for the desk, a valid station proof for the station).
 */

export const RECENT_CHECK_INS_PAGE_SIZE = 25;

export const recentCheckInsCursorSchema = z.string().trim().max(160).nullable().optional();

export type RecentCheckInRow = {
  rsvpId: string;
  displayName: string;
  email: string | null;
  checkedInAt: string;
  /** The PIN door station only: whether it may undo this check-in (`stationUndoableIds`), so it shows **Undo** only then. */
  stationMayUndo?: boolean;
};
export type RecentCheckInsPage = { rows: RecentCheckInRow[]; nextCursor: string | null };

function label(r: { user: { name: string | null; email: string | null } | null; guestName: string | null; guestEmail: string | null }) {
  return r.user?.name?.trim() || r.guestName?.trim() || r.user?.email || r.guestEmail || "Guest";
}

/**
 * One page of the event's check-ins, newest first. A malformed cursor returns
 * an empty page. With `day` (events with per-day check-in,
 * docs/DAILY_CHECK_IN.md) it lists that day's check-ins, keyset-paged on the
 * day rows' (checkedInAt, id) with the `RsvpDayCheckIn_eventId_day_…` index.
 */
export async function listRecentCheckIns(eventId: string, cursor?: string | null, day?: string | null): Promise<RecentCheckInsPage> {
  const after = cursor ? decodeTimeCursor(cursor) : null;
  if (cursor && !after) return { rows: [], nextCursor: null };
  if (day) {
    if (!isCheckInDayDate(day)) return { rows: [], nextCursor: null };
    const dayRows = await prisma.rsvpDayCheckIn.findMany({
      where: {
        eventId,
        day: checkInDayToDbDate(day),
        ...(after ? { OR: [{ checkedInAt: { lt: after.at } }, { checkedInAt: after.at, id: { lt: after.id } }] } : {}),
      },
      orderBy: [{ checkedInAt: "desc" }, { id: "desc" }],
      take: RECENT_CHECK_INS_PAGE_SIZE + 1,
      select: { id: true, checkedInAt: true, rsvp: { select: { id: true, guestName: true, guestEmail: true, user: { select: { name: true, email: true } } } } },
    });
    const dayPage = dayRows.slice(0, RECENT_CHECK_INS_PAGE_SIZE);
    const lastRow = dayPage[dayPage.length - 1];
    return {
      rows: dayPage.map((row) => ({ rsvpId: row.rsvp.id, displayName: label(row.rsvp), email: row.rsvp.user?.email ?? row.rsvp.guestEmail, checkedInAt: row.checkedInAt.toISOString() })),
      nextCursor: dayRows.length > RECENT_CHECK_INS_PAGE_SIZE && lastRow ? encodeTimeCursor({ at: lastRow.checkedInAt, id: lastRow.id }) : null,
    };
  }
  const rsvps = await prisma.rSVP.findMany({
    where: {
      eventId,
      checkedInAt: { not: null },
      ...(after ? { OR: [{ checkedInAt: { lt: after.at } }, { checkedInAt: after.at, id: { lt: after.id } }] } : {}),
    },
    orderBy: [{ checkedInAt: "desc" }, { id: "desc" }],
    take: RECENT_CHECK_INS_PAGE_SIZE + 1,
    select: { id: true, checkedInAt: true, guestName: true, guestEmail: true, user: { select: { name: true, email: true } } },
  });
  const page = rsvps.slice(0, RECENT_CHECK_INS_PAGE_SIZE);
  const last = page[page.length - 1];
  return {
    rows: page.map((r) => ({ rsvpId: r.id, displayName: label(r), email: r.user?.email ?? r.guestEmail, checkedInAt: r.checkedInAt!.toISOString() })),
    nextCursor: rsvps.length > RECENT_CHECK_INS_PAGE_SIZE && last?.checkedInAt ? encodeTimeCursor({ at: last.checkedInAt, id: last.id }) : null,
  };
}

/**
 * Which of these check-ins the PIN door station may undo: those a door
 * station made at or after `since` (the station's undo rule,
 * `UndoParams.stationSince` in lib/checkInMutations.ts). Only tells the
 * station where to show **Undo**; the undo itself checks again under the
 * row lock. For a whole-event check-in, the station's history row of that
 * check-in has the same time as `RSVP.checkedInAt`; a per-day one is read
 * from its day row.
 */
export async function stationUndoableIds(eventId: string, rows: readonly { rsvpId: string; checkedInAt: string | null }[], day: string | null, since: Date): Promise<Set<string>> {
  const recent = rows.filter((row) => row.checkedInAt && new Date(row.checkedInAt).getTime() >= since.getTime());
  if (recent.length === 0) return new Set();
  const ids = recent.map((row) => row.rsvpId);
  if (day) {
    if (!isCheckInDayDate(day)) return new Set();
    const dayRows = await prisma.rsvpDayCheckIn.findMany({
      where: { eventId, rsvpId: { in: ids }, day: checkInDayToDbDate(day), source: "venue-station", checkedInAt: { gte: since } },
      select: { rsvpId: true },
    });
    return new Set(dayRows.map((row) => row.rsvpId));
  }
  const made = await prisma.checkInEvent.findMany({
    where: { rsvpId: { in: ids }, rsvp: { eventId }, action: "CHECKED_IN", source: "venue-station", day: null, occurredAt: { gte: since } },
    select: { rsvpId: true, occurredAt: true },
  });
  const current = new Map(recent.map((row) => [row.rsvpId, new Date(row.checkedInAt!).getTime()]));
  return new Set(made.filter((row) => row.rsvpId && current.get(row.rsvpId) === row.occurredAt.getTime()).map((row) => row.rsvpId!));
}

/** Recent check-in or search rows with the station's `stationMayUndo` set. */
export async function withStationUndo<R extends { rsvpId: string; checkedInAt: string | null }>(eventId: string, rows: R[], day: string | null, since: Date): Promise<Array<R & { stationMayUndo: boolean }>> {
  const allowed = await stationUndoableIds(eventId, rows, day, since);
  return rows.map((row) => ({ ...row, stationMayUndo: allowed.has(row.rsvpId) }));
}
