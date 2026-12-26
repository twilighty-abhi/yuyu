import { z } from "@/lib/zod";
import { checkInToListForUser } from "@/lib/core/checkinLists";
import { toListCheckInResult } from "@/lib/mobile/checkInLists";
import { eventRoute } from "@/lib/mobile/eventRoute";
import { mobileActionError, mobileError, mobileOk, parseJsonBody } from "@/lib/mobile/http";

type Params = { orgSlug: string; eventId: string; listId: string };

const bodySchema = z.object({
  rawInput: z.string().max(2048).optional(),
  rsvpId: z.string().max(128).optional(),
  force: z.boolean().default(false),
}).strict().refine((value) => Boolean(value.rawInput) !== Boolean(value.rsvpId), { message: "Send exactly one of rawInput or rsvpId." });

/**
 * Contract 1.9.0: check a guest in to one list (an organiser's own or a
 * session list) through the same core as the web list desk. Never touches
 * entry check-in or the live ticket.
 */
export const POST = eventRoute<Params>("POST /api/mobile/v1/orgs/:orgSlug/events/:eventId/check-in/lists/:listId", (permissions) => permissions.checkIn, async (request, { listId }, { auth, event }) => {
  const body = await parseJsonBody(request, bodySchema);
  if ("response" in body) return body.response;
  const target = { organisationSlug: event.organisation.slug, eventId: event.event.id, listId, force: body.data.force };
  const result = body.data.rawInput
    ? await checkInToListForUser(auth.userId, { ...target, rawInput: body.data.rawInput }, { source: "mobile-scan" })
    : await checkInToListForUser(auth.userId, { ...target, rsvpId: body.data.rsvpId }, { source: "mobile-manual" });
  if (!result.ok) return mobileActionError(result);
  return result.data ? mobileOk(toListCheckInResult(result.data)) : mobileError("INTERNAL_ERROR");
});
