import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { z } from "@/lib/zod";
import { getMembership, orgPermissionsFor } from "@/lib/permissions";
import { isUserRateLimited } from "@/lib/actionRateLimit";
import { eventCapabilities } from "@/lib/eventDashboard/capabilities";
import { loadLiveDoor } from "@/lib/eventDashboard/doorOps";
import type { LiveDoor } from "@/components/event-dashboard/analytics/doorOps";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
 * The event Analytics tab's "Live now" card polls this while the tab is
 * visible (components/event-dashboard/analytics/LiveDoorCard.tsx). Session
 * only; the organisation comes from the event row, and access is the
 * Analytics tab's own `canViewAnalytics` (organisation owner/admin, or the
 * exact MANAGE_REGISTRATIONS grant on this event), derived on the server by
 * `eventCapabilities`. Every refusal, an unknown event and another
 * organisation's event share one empty 404. Counts only, never stored by a
 * cache, and limited per user (`analyticsLive`).
 */

const HEADERS = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };

const eventIdParam = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);

function notFound() {
  return new Response(null, { status: 404, headers: HEADERS });
}

type RouteContext = { params: Promise<{ eventId: string }> };

export async function GET(_request: Request, context: RouteContext) {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return notFound();

  const parsed = eventIdParam.safeParse((await context.params).eventId);
  if (!parsed.success) return notFound();

  // Per user before any lookup, so a refused poll costs no query and says nothing about the event.
  if (await isUserRateLimited("analyticsLive", userId)) {
    return new Response(null, { status: 429, headers: { ...HEADERS, "Retry-After": "60" } });
  }

  const event = await prisma.event.findUnique({
    where: { id: parsed.data },
    select: { id: true, organisationId: true, dailyCheckIn: true, startDateTime: true, endDateTime: true, timezone: true, checkInDayStartMinute: true },
  });
  if (!event) return notFound();

  const membership = await getMembership(userId, event.organisationId);
  const orgPermissions = membership ? orgPermissionsFor(membership) : null;
  const grant = orgPermissions?.has("events.manage") ? null : await prisma.eventCollaborator.findFirst({ where: { eventId: event.id, userId }, select: { permissions: true } });
  if (!eventCapabilities(orgPermissions, grant?.permissions ?? []).canViewAnalytics) return notFound();

  const live = await loadLiveDoor(event, new Date());
  // An explicit object, so nothing beyond the documented counts can reach the browser.
  const body: LiveDoor = {
    asOf: live.asOf,
    going: live.going,
    checkedIn: live.checkedIn,
    day: live.day,
    arrivalsLast15Minutes: live.arrivalsLast15Minutes,
    arrivalsLastHour: live.arrivalsLastHour,
    lists: live.lists.map((list) => ({ id: list.id, collected: list.collected, eligible: list.eligible })),
  };
  return Response.json(body, { headers: HEADERS });
}
