import { z } from "@/lib/zod";
import { loadDoorQuestionRows, walkInPersonSchema } from "@/lib/core/standaloneWalkIns";
import { addWalkInForUser, loadWalkInFormForUser } from "@/lib/core/standaloneWalkInsDesk";
import { toCheckInResult } from "@/lib/mobile/checkIn";
import { toRegistrationField } from "@/lib/mobile/dto";
import { eventRoute } from "@/lib/mobile/eventRoute";
import { mobileActionError, mobileError, mobileOk, parseJsonBody } from "@/lib/mobile/http";
import { walkInAddedSchema, walkInFormSchema } from "@/lib/mobile/schemas";

/*
 * Add walk-in (contract 1.7.0, docs/FEATURES.md, "On-the-spot registration"):
 * individual events outside an event group that take walk-ins. Both need the
 * CHECK_IN permission; adding past capacity also needs registration
 * management (`canOverride`), and the core decides everything again under
 * the Event row lock. The ticket token is never returned.
 */

const bodySchema = z.object({
  name: walkInPersonSchema.shape.name,
  email: walkInPersonSchema.shape.email,
  answers: walkInPersonSchema.shape.answers,
  overrideCapacity: z.boolean().default(false),
  /** Per-day check-in: the event day (`YYYY-MM-DD`); omitted means today. Ignored for other events. */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
}).strict();

export const GET = eventRoute("GET /api/mobile/v1/orgs/:orgSlug/events/:eventId/check-in/walk-ins", (permissions) => permissions.checkIn, async (_request, _params, { auth, event }) => {
  const form = await loadWalkInFormForUser(auth.userId, { organisationSlug: event.organisation.slug, eventId: event.event.id });
  if (!form.ok) {
    if (/^Too many|permission/i.test(form.error)) return mobileActionError(form);
    return mobileOk(walkInFormSchema.parse({ available: false, questions: [], placesTaken: null, capacity: null, full: false, canOverride: false }));
  }
  const rows = await loadDoorQuestionRows(event.event.id);
  const data = form.data!;
  return mobileOk(walkInFormSchema.parse({ available: true, questions: rows.map(toRegistrationField), placesTaken: data.placesTaken, capacity: data.capacity, full: data.full, canOverride: data.canOverride }));
});

export const POST = eventRoute("POST /api/mobile/v1/orgs/:orgSlug/events/:eventId/check-in/walk-ins", (permissions) => permissions.checkIn, async (request, _params, { auth, event }) => {
  const body = await parseJsonBody(request, bodySchema);
  if ("response" in body) return body.response;
  const { name, email, answers, overrideCapacity, day } = body.data;
  const result = await addWalkInForUser(
    auth.userId,
    { organisationSlug: event.organisation.slug, eventId: event.event.id, person: { name, email, answers }, overrideCapacity, ...(day ? { day } : {}) },
    { source: "mobile-manual" },
  );
  if (!result.ok) return mobileActionError(result);
  if (!result.data) return mobileError("INTERNAL_ERROR");
  return mobileOk(walkInAddedSchema.parse({ result: toCheckInResult(result.data.result), placesTaken: result.data.placesTaken, capacity: result.data.capacity, emailed: result.data.emailed }), 201);
});
