import { loadPersonalFeed } from "@/lib/calendarFeeds";
import { calendarNotFound, calendarResponse } from "@/lib/calendarResponse";
import { getRequestOrigin } from "@/lib/publicUrl";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /cal/{token}.ics (rewritten here by the proxy): a person's own
 * confirmed registrations (docs/FEATURES.md, "Calendar feeds"). The token is
 * the only credential: a malformed, unknown, replaced or turned-off link gets
 * the same empty 404. Never stored by caches; never logged.
 */
export async function GET(request: Request, context: RouteContext<"/api/calendar/personal/[token]">) {
  const { token } = await context.params;
  const calendar = await loadPersonalFeed(token, await getRequestOrigin());
  return calendar ? calendarResponse(request, calendar, "inline") : calendarNotFound();
}
