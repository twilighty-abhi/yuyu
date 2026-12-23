import { z } from "@/lib/zod";
import { lookupAttendeesForCheckInForUser } from "@/lib/core/checkin";
import { lookupRowToGuest } from "@/lib/mobile/checkIn";
import { eventRoute } from "@/lib/mobile/eventRoute";
import { mobileActionError, mobileOk, parseQuery } from "@/lib/mobile/http";
import { lookupDtoSchema } from "@/lib/mobile/schemas";
import { loadDailyEvent, withDayCheckIns } from "@/lib/mobile/dailyCheckIn";

const querySchema = z.object({
  q: z.string().trim().min(2).max(200),
  /** Per-day check-in: the event day (`YYYY-MM-DD`); omitted means today. Ignored for other events. */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
}).strict();

export const GET = eventRoute("GET /api/mobile/v1/orgs/:orgSlug/events/:eventId/check-in/lookup", null, async (request, _params, { auth, event }) => {
  const query = parseQuery(request, querySchema);
  if ("response" in query) return query.response;
  const result = await lookupAttendeesForCheckInForUser(auth.userId, { organisationSlug: event.organisation.slug, eventId: event.event.id, query: query.data.q, ...(query.data.day ? { day: query.data.day } : {}) });
  if (!result.ok) return mobileActionError(result);
  const guests = (result.data?.rows ?? []).map(lookupRowToGuest);
  return mobileOk(lookupDtoSchema.parse({ rows: await withDayCheckIns(event.event.id, await loadDailyEvent(event.event.id), guests) }));
});
