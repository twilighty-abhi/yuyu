import { z } from "@/lib/zod";
import { lookupListAttendeesForUser } from "@/lib/core/checkinLists";
import { toListLookupDto } from "@/lib/mobile/checkInLists";
import { eventRoute } from "@/lib/mobile/eventRoute";
import { mobileActionError, mobileOk, parseQuery } from "@/lib/mobile/http";

type Params = { orgSlug: string; eventId: string; listId: string };

const querySchema = z.object({ q: z.string().trim().min(2).max(200) }).strict();

/** Contract 1.9.0: search guests for a list desk (12 rows at most), with each guest's entry and list check-in. */
export const GET = eventRoute<Params>("GET /api/mobile/v1/orgs/:orgSlug/events/:eventId/check-in/lists/:listId/lookup", (permissions) => permissions.checkIn, async (request, { listId }, { auth, event }) => {
  const query = parseQuery(request, querySchema);
  if ("response" in query) return query.response;
  const result = await lookupListAttendeesForUser(auth.userId, { organisationSlug: event.organisation.slug, eventId: event.event.id, listId, query: query.data.q });
  if (!result.ok) return mobileActionError(result);
  return mobileOk(toListLookupDto(result.data?.rows ?? []));
});
