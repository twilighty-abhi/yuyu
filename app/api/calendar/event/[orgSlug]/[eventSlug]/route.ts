import { loadEventCalendar } from "@/lib/calendarFeeds";
import { calendarNotFound, calendarResponse } from "@/lib/calendarResponse";
import { getRequestOrigin } from "@/lib/publicUrl";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /{orgSlug}/{eventSlug}/event.ics (rewritten here by the proxy): the
 * event page's "Add to calendar" download, with the page's own access rule.
 */
export async function GET(request: Request, context: RouteContext<"/api/calendar/event/[orgSlug]/[eventSlug]">) {
  const { orgSlug, eventSlug } = await context.params;
  const calendar = await loadEventCalendar(orgSlug, eventSlug, await getRequestOrigin());
  return calendar ? calendarResponse(request, calendar, "attachment") : calendarNotFound();
}
