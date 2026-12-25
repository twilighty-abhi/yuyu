import { loadTicketCalendar } from "@/lib/calendarFeeds";
import { calendarNotFound, calendarResponse } from "@/lib/calendarResponse";
import { getRequestOrigin } from "@/lib/publicUrl";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/ticket/{token}/calendar: the ticket page's .ics download for a
 * confirmed registration. The file links to the event page, never back to
 * the ticket, and is never stored by caches.
 */
export async function GET(request: Request, context: RouteContext<"/api/ticket/[token]/calendar">) {
  const { token } = await context.params;
  const calendar = await loadTicketCalendar(token.trim(), await getRequestOrigin());
  return calendar ? calendarResponse(request, calendar, "attachment") : calendarNotFound();
}
