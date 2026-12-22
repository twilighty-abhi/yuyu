import type { CheckInPreviewData, CheckInResultData, LookupRow } from "@/lib/core/checkin";
import type { CheckInDay } from "@/lib/checkInDays";
import { checkInPreviewSchema, checkInResultSchema, guestSchema } from "@/lib/mobile/schemas";

/* Mobile check-in DTOs. The QR token used by the web print flow is never returned here. */

/** Fields the desk core adds for events with per-day check-in (docs/DAILY_CHECK_IN.md). */
type DayFields = { checkInDay?: CheckInDay | null; firstCheckedInAt?: string | null };

export function toCheckInResult(data: CheckInResultData) {
  const day = data as CheckInResultData & DayFields;
  return checkInResultSchema.parse({
    rsvpId: data.rsvpId,
    displayName: data.displayName,
    email: data.email,
    status: data.status,
    alreadyCheckedIn: data.alreadyCheckedIn,
    checkedInAt: data.checkedInAt,
    checkInDetails: data.checkInDetails,
    registrationDetails: data.registrationDetails.map(({ label, value }) => ({ label, value })),
    ...(data.teamName ? { teamName: data.teamName } : {}),
    ...(day.checkInDay ? { checkInDay: { date: day.checkInDay.date, number: day.checkInDay.number, label: day.checkInDay.label }, firstCheckedInAt: day.firstCheckedInAt ?? null } : {}),
    // Contract 1.2.0: event-group activities only, never blocks entry.
    ...(data.notAtMainEntryToday ? { notAtMainEntryToday: true } : {}),
  });
}

export function toCheckInPreview(data: CheckInPreviewData) {
  return checkInPreviewSchema.parse({ ...toCheckInResult(data), gate: data.gate });
}

export function lookupRowToGuest(row: LookupRow) {
  return guestSchema.parse({
    rsvpId: row.rsvpId,
    displayName: row.displayName,
    email: row.email,
    status: row.status,
    checkedInAt: row.checkedInAt,
    registeredAt: row.registeredAt,
    isGuest: row.isGuest ?? false,
    ...(row.teamName ? { teamName: row.teamName } : {}),
    // Per-day events: `checkedInAt` is the chosen day's; this is the first entry on any day.
    ...(row.firstCheckedInAt !== undefined ? { firstCheckedInAt: row.firstCheckedInAt } : {}),
  });
}
