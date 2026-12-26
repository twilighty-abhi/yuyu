import { z } from "@/lib/zod";
import { undoListCheckInForUser } from "@/lib/core/checkinLists";
import { eventRoute } from "@/lib/mobile/eventRoute";
import { mobileActionError, mobileOk, parseJsonBody } from "@/lib/mobile/http";

type Params = { orgSlug: string; eventId: string; listId: string };

const bodySchema = z.object({ rsvpId: z.string().min(1).max(128) }).strict();

/** Contract 1.9.0: undo one guest's check-in to a list (not archived), as the web list desk's Undo. */
export const POST = eventRoute<Params>("POST /api/mobile/v1/orgs/:orgSlug/events/:eventId/check-in/lists/:listId/undo", (permissions) => permissions.checkIn, async (request, { listId }, { auth, event }) => {
  const body = await parseJsonBody(request, bodySchema);
  if ("response" in body) return body.response;
  const result = await undoListCheckInForUser(auth.userId, { organisationSlug: event.organisation.slug, eventId: event.event.id, listId, rsvpId: body.data.rsvpId }, { source: "mobile-manual" });
  if (!result.ok) return mobileActionError(result);
  return mobileOk(null);
});
