import crypto from "node:crypto";
import { z } from "@/lib/zod";
import { syncOfflineCheckInsForUser } from "@/lib/core/checkin";
import { eventRoute } from "@/lib/mobile/eventRoute";
import { mobileActionError, mobileError, mobileOk, parseJsonBody } from "@/lib/mobile/http";
import { syncDtoSchema } from "@/lib/mobile/schemas";
import { loadDailyEvent } from "@/lib/mobile/dailyCheckIn";

const bodySchema = z.object({
  checkIns: z.array(z.object({
    rsvpId: z.string().min(1).max(128),
    checkedInAt: z.string().datetime(),
    force: z.boolean().default(false),
    clientMutationId: z.string().min(8).max(128).optional(),
    /** Per-day check-in: the day chosen when scanning; omitted means the day the scan time falls on. */
    day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  }).strict()).min(1).max(500),
}).strict();

/** Same operating-window and eligibility rules as the web offline sync. */
export const POST = eventRoute("POST /api/mobile/v1/orgs/:orgSlug/events/:eventId/check-in/sync", null, async (request, _params, { auth, event }) => {
  const body = await parseJsonBody(request, bodySchema);
  if ("response" in body) return body.response;
  const result = await syncOfflineCheckInsForUser(auth.userId, {
    organisationSlug: event.organisation.slug,
    eventId: event.event.id,
    checkIns: body.data.checkIns.map((entry) => ({ ...entry, clientMutationId: entry.clientMutationId ?? crypto.randomUUID() })),
  });
  if (!result.ok) return mobileActionError(result);
  if (!result.data) return mobileError("INTERNAL_ERROR");
  // Responses for events without per-day check-in keep the 1.0.0 shape.
  const daily = await loadDailyEvent(event.event.id);
  const { completedMutationIds, failed, ...rest } = result.data;
  // The apps keep a failed item queued with its reason (contract 1.1.0), so
  // an item that is also in `failed` (one undone after its scan) is not
  // reported as completed here; the web desk drops it.
  const failedIds = new Set(failed.map((item) => item.clientMutationId).filter(Boolean));
  return mobileOk(syncDtoSchema.parse(daily
    ? { ...rest, failed, completedMutationIds: completedMutationIds.filter((id) => !failedIds.has(id)) }
    : { ...rest, failed: failed.map(({ rsvpId, error }) => ({ rsvpId, error })) }));
});
