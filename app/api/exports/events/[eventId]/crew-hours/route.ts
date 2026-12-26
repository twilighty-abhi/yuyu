import { auth } from "@/lib/auth";
import { recordAuditEvent } from "@/lib/audit";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { loadCrewHours, resolveVolunteerEvent } from "@/lib/core/crewShifts";
import { CREW_HOURS_CSV_HEADER, crewHoursCsvRow } from "@/lib/crewShifts";
import { csvStreamResponse, exportFilename, exportNotFound } from "@/lib/csvExport";
import { prisma } from "@/lib/db";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type RouteContext = { params: Promise<{ eventId: string }> };

/**
 * Guests · Shifts → "Download hours (CSV)" (docs/VOLUNTEER_SHIFTS.md): one
 * row per crew member with a shift, with scheduled and recorded hours. The
 * same access as the shift board (OWNER/ADMIN or the event's
 * MANAGE_VOLUNTEERS grant); every denial and a malformed request are the
 * same empty 404. Names, emails and crew roles only; never ticket tokens.
 */
export async function GET(_request: Request, context: RouteContext) {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return exportNotFound();
  const { eventId } = await context.params;
  if (!eventId || eventId.length > 128) return exportNotFound();
  if (await isActionRateLimited("action", userId)) return exportNotFound();

  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { id: true, title: true, organisation: { select: { slug: true } } } });
  if (!event) return exportNotFound();
  const resolved = await resolveVolunteerEvent(userId, event.organisation.slug, event.id, "manage");
  if (!resolved.ok) return exportNotFound();
  const ctx = resolved.data;

  const rows = await loadCrewHours(ctx);
  await recordAuditEvent({
    action: "EVENT_CREW_HOURS_EXPORTED",
    actorUserId: userId,
    organisationId: ctx.organisationId,
    targetType: "Event",
    targetId: ctx.eventId,
    metadata: { rows: rows.length },
  });
  return csvStreamResponse({
    header: [...CREW_HOURS_CSV_HEADER],
    filename: exportFilename("crew_hours", event.title),
    errorMessage: "Unable to export crew hours.",
    batches: async function* () {
      yield rows.map(crewHoursCsvRow);
    },
  });
}
