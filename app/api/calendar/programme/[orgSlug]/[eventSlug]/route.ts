import { loadProgrammeFeed } from "@/lib/calendarFeeds";
import { calendarNotFound, calendarResponse } from "@/lib/calendarResponse";
import { getRequestOrigin } from "@/lib/publicUrl";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /{orgSlug}/{eventSlug}/schedule.ics (rewritten here by the proxy): the
 * event's published sessions at their live times (docs/FEATURES.md,
 * "Calendar feeds"). Public; invite-only, draft and unreleased events 404.
 */
export async function GET(request: Request, context: RouteContext<"/api/calendar/programme/[orgSlug]/[eventSlug]">) {
  const { orgSlug, eventSlug } = await context.params;
  const calendar = await loadProgrammeFeed(orgSlug, eventSlug, await getRequestOrigin());
  return calendar ? calendarResponse(request, calendar, "inline") : calendarNotFound();
}
