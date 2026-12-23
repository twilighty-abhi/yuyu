import { z } from "@/lib/zod";
import { undoCheckInForUser } from "@/lib/core/checkin";
import { eventRoute } from "@/lib/mobile/eventRoute";
import { mobileActionError, mobileOk, parseJsonBody } from "@/lib/mobile/http";

const bodySchema = z.object({
  rsvpId: z.string().min(1).max(128),
  /** Per-day check-in: the event day (`YYYY-MM-DD`); omitted means today. Ignored for other events. */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
}).strict();

export const POST = eventRoute("POST /api/mobile/v1/orgs/:orgSlug/events/:eventId/check-in/undo", null, async (request, _params, { auth, event }) => {
  const body = await parseJsonBody(request, bodySchema);
  if ("response" in body) return body.response;
  const result = await undoCheckInForUser(auth.userId, { organisationSlug: event.organisation.slug, eventId: event.event.id, rsvpId: body.data.rsvpId, ...(body.data.day ? { day: body.data.day } : {}) }, { source: "mobile-manual" });
  if (!result.ok) return mobileActionError(result);
  return mobileOk(null);
});
