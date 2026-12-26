import { z } from "@/lib/zod";
import { listRosterPageForUser } from "@/lib/core/checkinLists";
import { toListRosterDto } from "@/lib/mobile/checkInLists";
import { eventRoute } from "@/lib/mobile/eventRoute";
import { decodeTimeCursor } from "@/lib/keysetCursor";
import { mobileActionError, mobileError, mobileOk, parseQuery } from "@/lib/mobile/http";

type Params = { orgSlug: string; eventId: string; listId: string };

const querySchema = z.object({
  filter: z.enum(["all", "collected", "notCollected"]).default("all"),
  q: z.string().trim().max(100).optional(),
  cursor: z.string().min(1).max(160).optional(),
}).strict();

/**
 * Contract 1.9.0: "Guests for <list>": confirmed guests plus anyone already
 * in the list, in registration order, 100 a page, with filter counts on the
 * first page. Read-only, the same access as the list desk.
 */
export const GET = eventRoute<Params>("GET /api/mobile/v1/orgs/:orgSlug/events/:eventId/check-in/lists/:listId/guests", (permissions) => permissions.checkIn, async (request, { listId }, { auth, event }) => {
  const query = parseQuery(request, querySchema);
  if ("response" in query) return query.response;
  if (query.data.cursor && !decodeTimeCursor(query.data.cursor)) return mobileError("INVALID_REQUEST", "Invalid cursor.");
  const result = await listRosterPageForUser(auth.userId, {
    organisationSlug: event.organisation.slug,
    eventId: event.event.id,
    listId,
    filter: query.data.filter,
    ...(query.data.q ? { query: query.data.q } : {}),
    ...(query.data.cursor ? { cursor: query.data.cursor } : {}),
  });
  if (!result.ok) return mobileActionError(result);
  if (!result.data) return mobileError("INTERNAL_ERROR");
  return mobileOk(toListRosterDto(result.data));
});
