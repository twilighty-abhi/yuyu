import { loadInstanceCalendar } from "@/lib/calendarFeeds";
import { calendarNotFound, calendarResponse } from "@/lib/calendarResponse";
import { getRequestOrigin } from "@/lib/publicUrl";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /{orgSlug}/i/{instanceId}/event.ics (rewritten here by the proxy): a
 * series date's "Add to calendar" download, with the occurrence page's access rule.
 */
export async function GET(request: Request, context: RouteContext<"/api/calendar/instance/[orgSlug]/[instanceId]">) {
  const { orgSlug, instanceId } = await context.params;
  const calendar = await loadInstanceCalendar(orgSlug, instanceId, await getRequestOrigin());
  return calendar ? calendarResponse(request, calendar, "attachment") : calendarNotFound();
}
