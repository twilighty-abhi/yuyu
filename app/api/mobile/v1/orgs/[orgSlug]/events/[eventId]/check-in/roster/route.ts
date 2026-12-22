import { downloadOfflineCheckInRosterForUser } from "@/lib/core/checkin";
import { eventRoute } from "@/lib/mobile/eventRoute";
import { mobileActionError, mobileError, mobileOk } from "@/lib/mobile/http";
import { rosterDtoSchema } from "@/lib/mobile/schemas";

/** The earliest per-day check-in (ISO strings sort chronologically), or null. */
function firstEntry(dayCheckIns: Record<string, string>): string | null {
  const times = Object.values(dayCheckIns).sort();
  return times[0] ?? null;
}

/** The offline roster includes ticket tokens; it requires the exact CHECK_IN permission (checked in the core). */
export const GET = eventRoute("GET /api/mobile/v1/orgs/:orgSlug/events/:eventId/check-in/roster", null, async (_request, _params, { auth, event }) => {
  const result = await downloadOfflineCheckInRosterForUser(auth.userId, { organisationSlug: event.organisation.slug, eventId: event.event.id });
  if (!result.ok) return mobileActionError(result);
  if (!result.data) return mobileError("INTERNAL_ERROR");
  const data = result.data;
  return mobileOk(rosterDtoSchema.parse({
    generatedAt: data.generatedAt,
    ...(data.dailyCheckIn
      ? { dailyCheckIn: true, checkInDays: data.checkInDays, rosterDay: data.rosterDay, timezone: data.timezone, checkInDayStartMinute: data.checkInDayStartMinute }
      : {}),
    // Only for events in a group, so other rosters are unchanged.
    ...(data.isGrouped ? { isGrouped: true } : {}),
    rows: data.rows.map((row) => ({
      rsvpId: row.rsvpId,
      displayName: row.displayName,
      email: row.email,
      status: row.status,
      checkedInAt: row.checkedInAt,
      registeredAt: row.registeredAt,
      isGuest: row.isGuest ?? false,
      ...(row.teamName ? { teamName: row.teamName } : {}),
      ...(row.dayCheckIns ? { dayCheckIns: row.dayCheckIns, firstCheckedInAt: firstEntry(row.dayCheckIns) } : {}),
      ticketToken: row.ticketToken,
      ...(row.passScanCode ? { passScanCode: row.passScanCode } : {}),
      checkInDetails: row.checkInDetails,
      registrationDetails: row.registrationDetails.map(({ label, value }) => ({ label, value })),
    })),
  }));
});
