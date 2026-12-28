import { downloadOfflineCheckInRosterForUser } from "@/lib/core/checkin";
import { eventRoute } from "@/lib/mobile/eventRoute";
import { mobileActionError, mobileError, mobileOk } from "@/lib/mobile/http";
import { rosterDtoSchema } from "@/lib/mobile/schemas";

/** The earliest per-day check-in (ISO strings sort chronologically), or null. */
function firstEntry(dayCheckIns: Record<string, string>): string | null {
  const times = Object.values(dayCheckIns).sort();
  return times[0] ?? null;
}

/**
 * The offline roster holds hashes of every code a scan can carry, and never
 * the ticket token (contract 1.12.0, docs/MOBILE_API.md). It requires the
 * exact CHECK_IN permission (checked in the core).
 */
export const GET = eventRoute("GET /api/mobile/v1/orgs/:orgSlug/events/:eventId/check-in/roster", null, async (_request, _params, { auth, event }) => {
  // The raw check-in code and pass QR stay for apps that match raw values
  // offline; both only let staff check their holder in.
  const result = await downloadOfflineCheckInRosterForUser(auth.userId, { organisationSlug: event.organisation.slug, eventId: event.event.id }, { includeRawScanCodes: true });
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
      // 1.12.0: the deprecated `ticketToken` field carries the check-in code
      // (what the QR holds), never the ticket token, so an app that matches
      // this raw value still finds new QR codes and holds no ticket link.
      ticketToken: row.scanCode!,
      scanCodeHash: row.scanCodeHash,
      // Matches QR codes issued before check-in codes existed.
      ticketTokenHash: row.ticketTokenHash,
      ...(row.passScanCode ? { passScanCode: row.passScanCode } : {}),
      // For an ordinary registration this is the check-in code's hash again:
      // apps released before 1.12.0 look a `yyp_`-shaped scan up here.
      passScanCodeHash: row.passScanCodeHash ?? row.scanCodeHash,
      checkInDetails: row.checkInDetails,
      registrationDetails: row.registrationDetails.map(({ label, value }) => ({ label, value })),
    })),
  }));
});
