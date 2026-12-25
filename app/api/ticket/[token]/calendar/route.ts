import { loadTicketCalendar } from "@/lib/calendarFeeds";
import { calendarNotFound, calendarResponse } from "@/lib/calendarResponse";
import { getRequestOrigin } from "@/lib/publicUrl";
import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/ticket/{token}/calendar: the ticket page's .ics download for a
 * confirmed registration. The file links to the event page, never back to
 * the ticket, and is never stored by caches. Limited per client address with
 * the ticket download bucket before the token is looked up, like the other
 * ticket-token routes.
 */
export async function GET(request: Request, context: RouteContext<"/api/ticket/[token]/calendar">) {
  if (!(await checkRateLimitById("ticketDownload", `ip:${getClientIpFromHeaders(request.headers)}`))) {
    return new Response("Too many calendar downloads. Try again shortly.", { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": "60", "X-Content-Type-Options": "nosniff" } });
  }
  const { token } = await context.params;
  const calendar = await loadTicketCalendar(token.trim(), await getRequestOrigin());
  return calendar ? calendarResponse(request, calendar, "attachment") : calendarNotFound();
}
