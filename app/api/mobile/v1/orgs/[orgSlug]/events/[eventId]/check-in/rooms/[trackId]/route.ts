import { z } from "@/lib/zod";
import { checkInToRoomForUser } from "@/lib/core/sessionCheckIn";
import { toListCheckInResult } from "@/lib/mobile/checkInLists";
import { eventRoute } from "@/lib/mobile/eventRoute";
import { mobileActionError, mobileError, mobileOk, parseJsonBody } from "@/lib/mobile/http";

type Params = { orgSlug: string; eventId: string; trackId: string };

const bodySchema = z.object({
  rawInput: z.string().max(2048).optional(),
  rsvpId: z.string().max(128).optional(),
  force: z.boolean().default(false),
}).strict().refine((value) => Boolean(value.rawInput) !== Boolean(value.rsvpId), { message: "Send exactly one of rawInput or rsvpId." });

/**
 * Contract 1.9.0, room mode: check a guest in to whichever session is open in
 * the room (programme track) now. The server picks the session from its own
 * clock and the live programme on every request; `NO_SESSION` when nothing
 * is open there.
 */
export const POST = eventRoute<Params>("POST /api/mobile/v1/orgs/:orgSlug/events/:eventId/check-in/rooms/:trackId", (permissions) => permissions.checkIn, async (request, { trackId }, { auth, event }) => {
  const body = await parseJsonBody(request, bodySchema);
  if ("response" in body) return body.response;
  const target = { organisationSlug: event.organisation.slug, eventId: event.event.id, trackId, force: body.data.force };
  const result = body.data.rawInput
    ? await checkInToRoomForUser(auth.userId, { ...target, rawInput: body.data.rawInput }, { source: "mobile-scan" })
    : await checkInToRoomForUser(auth.userId, { ...target, rsvpId: body.data.rsvpId }, { source: "mobile-manual" });
  if (!result.ok) return mobileActionError(result);
  return result.data ? mobileOk(toListCheckInResult(result.data)) : mobileError("INTERNAL_ERROR");
});
