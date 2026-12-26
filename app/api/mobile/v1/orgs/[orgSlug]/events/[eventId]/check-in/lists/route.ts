import { loadCheckInDeskListsForUser } from "@/lib/core/sessionCheckIn";
import { toCheckInListsDto } from "@/lib/mobile/checkInLists";
import { eventRoute } from "@/lib/mobile/eventRoute";
import { mobileActionError, mobileError, mobileOk } from "@/lib/mobile/http";

/**
 * Contract 1.9.0: the open check-in lists (the organiser's own, then session
 * lists) and the rooms with tracked sessions, with counts and live times.
 * The shared core re-checks the event's CHECK_IN access.
 */
export const GET = eventRoute("GET /api/mobile/v1/orgs/:orgSlug/events/:eventId/check-in/lists", (permissions) => permissions.checkIn, async (_request, _params, { auth, event }) => {
  const result = await loadCheckInDeskListsForUser(auth.userId, { organisationSlug: event.organisation.slug, eventId: event.event.id });
  if (!result.ok) return mobileActionError(result);
  return result.data ? mobileOk(toCheckInListsDto(result.data)) : mobileError("INTERNAL_ERROR");
});
