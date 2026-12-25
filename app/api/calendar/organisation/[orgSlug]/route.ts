import { loadOrganisationFeed } from "@/lib/calendarFeeds";
import { calendarNotFound, calendarResponse } from "@/lib/calendarResponse";
import { getRequestOrigin } from "@/lib/publicUrl";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /{orgSlug}/calendar.ics (rewritten here by the proxy): the
 * organisation page's public listing as a subscribable feed (docs/FEATURES.md,
 * "Calendar feeds"). Public and unauthenticated.
 */
export async function GET(request: Request, context: RouteContext<"/api/calendar/organisation/[orgSlug]">) {
  const { orgSlug } = await context.params;
  const calendar = await loadOrganisationFeed(orgSlug, await getRequestOrigin());
  return calendar ? calendarResponse(request, calendar, "inline") : calendarNotFound();
}
