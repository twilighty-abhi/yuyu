import "server-only";

import { prisma } from "@/lib/db";
import { MAX_CHECK_IN_DAYS, checkInDayFromDbDate, currentCheckInDay, eventCheckInDays, type CheckInDay, type CheckInDayDate } from "@/lib/checkInDays";

/** Same opaque-token shape check as the ticket page and ticket download. */
const TICKET_TOKEN_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

export const TICKET_STATE_BASE_HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
} as const;

export function parseTicketToken(raw: string): string | null {
  const token = raw.trim();
  return TICKET_TOKEN_PATTERN.test(token) ? token : null;
}

/**
 * Check-in state only. For events with per-day check-in
 * (docs/DAILY_CHECK_IN.md) `checkedIn`/`checkedInAt` describe today's
 * operating day, and `day` plus `days` are added; other events return exactly
 * `{ checkedIn, checkedInAt }` as before.
 */
export type TicketCheckInState = {
  checkedIn: boolean;
  checkedInAt: string | null;
  day?: { date: string; number: number; label: string };
  days?: Array<{ date: string; number: number; checkedInAt: string | null }>;
};

export type TicketCheckIn = {
  rsvpId: string;
  checkedInAt: Date | null;
  /** Null for events without per-day check-in. */
  daily: { days: CheckInDay[]; today: CheckInDay; dayCheckIns: Map<CheckInDayDate, Date> } | null;
};

const ticketSelect = {
  id: true,
  checkedInAt: true,
  event: { select: { dailyCheckIn: true, startDateTime: true, endDateTime: true, timezone: true, checkInDayStartMinute: true } },
} as const;

type TicketRow = { id: string; checkedInAt: Date | null; event: { dailyCheckIn: boolean; startDateTime: Date; endDateTime: Date; timezone: string; checkInDayStartMinute: number } | null };

/** Day check-ins are read only for per-day events, so other tickets keep their single query. */
async function toTicketCheckIn(rsvp: TicketRow, now: Date): Promise<TicketCheckIn> {
  if (!rsvp.event?.dailyCheckIn) return { rsvpId: rsvp.id, checkedInAt: rsvp.checkedInAt, daily: null };
  const dayCheckIns = await prisma.rsvpDayCheckIn.findMany({ where: { rsvpId: rsvp.id }, select: { day: true, checkedInAt: true }, take: MAX_CHECK_IN_DAYS });
  return {
    rsvpId: rsvp.id,
    checkedInAt: rsvp.checkedInAt,
    daily: {
      days: eventCheckInDays(rsvp.event),
      today: currentCheckInDay(rsvp.event, now),
      dayCheckIns: new Map(dayCheckIns.map((row) => [checkInDayFromDbDate(row.day), row.checkedInAt])),
    },
  };
}

/** Resolve a validated ticket token to the minimum needed for check-in state. */
export async function findTicketCheckIn(token: string, now: Date = new Date()): Promise<TicketCheckIn | null> {
  const rsvp = await prisma.rSVP.findUnique({ where: { checkInToken: token }, select: ticketSelect });
  return rsvp ? toTicketCheckIn(rsvp, now) : null;
}

/** The same state by RSVP id, for re-reads after subscribing (the token is not needed again). */
export async function findTicketCheckInById(rsvpId: string, now: Date = new Date()): Promise<TicketCheckIn | null> {
  const rsvp = await prisma.rSVP.findUnique({ where: { id: rsvpId }, select: ticketSelect });
  return rsvp ? toTicketCheckIn(rsvp, now) : null;
}

/** When the ticket counts as checked in for the state shown now (today, for per-day events). */
export function ticketCheckedInAt(ticket: TicketCheckIn): Date | null {
  if (!ticket.daily) return ticket.checkedInAt;
  return ticket.daily.dayCheckIns.get(ticket.daily.today.date) ?? null;
}

export function toTicketCheckInState(ticket: TicketCheckIn | Date | null): TicketCheckInState {
  if (ticket === null || ticket instanceof Date) return { checkedIn: ticket !== null, checkedInAt: ticket?.toISOString() ?? null };
  const at = ticketCheckedInAt(ticket);
  const base = { checkedIn: at !== null, checkedInAt: at?.toISOString() ?? null };
  if (!ticket.daily) return base;
  const { today, days, dayCheckIns } = ticket.daily;
  return {
    ...base,
    day: { date: today.date, number: today.number, label: today.label },
    days: days.map((day) => ({ date: day.date, number: day.number, checkedInAt: dayCheckIns.get(day.date)?.toISOString() ?? null })),
  };
}

export function emptyTicketResponse(status: 404 | 429 | 503): Response {
  return new Response(null, {
    status,
    headers: status === 404 ? TICKET_STATE_BASE_HEADERS : { ...TICKET_STATE_BASE_HEADERS, "Retry-After": "60" },
  });
}
