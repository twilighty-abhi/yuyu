import { RsvpStatus } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { submitRsvpCore } from "@/lib/rsvpCore";
import { mobileActionError, mobileError, mobileOk, readJsonBody } from "@/lib/mobile/http";
import { mobileRoute } from "@/lib/mobile/route";
import { rsvpResultDtoSchema } from "@/lib/mobile/schemas";
import { getClientIpFromHeaders, recordGuestConfirmation, registrationRateLimit } from "@/lib/rateLimit";

function stringField(body: unknown, key: string) {
  return typeof body === "object" && body !== null && key in body && typeof (body as Record<string, unknown>)[key] === "string"
    ? (body as Record<string, string>)[key]!
    : null;
}

/**
 * Same body, service and limits as POST /api/rsvp. A valid bearer identifies
 * the attendee (the signed-in RSVP flow); otherwise the guest flow applies.
 */
export const POST = mobileRoute("POST /api/mobile/v1/rsvp", async (request, _params, { auth }) => {
  const body = await readJsonBody(request, 128 * 1024);
  if ("response" in body) return body.response;

  const guestEmail = stringField(body.value, "guestEmail")?.trim().toLowerCase() ?? null;
  const limit = await registrationRateLimit(getClientIpFromHeaders(request.headers), guestEmail);
  if (!limit.ok) return mobileError("RATE_LIMITED", limit.message, { retryAfter: limit.retryAfterSeconds });

  // No team intent: the app always registers solo (docs/TEAMS.md). A team
  // event that registers teams only fails with code TEAM_REQUIRED, which
  // mobileActionError maps to the TEAM_REQUIRED error code. An event in an
  // event group fails with PASS_REQUIRED (register on the group page).
  const emailReport = { queuedEmail: false };
  const result = await submitRsvpCore(body.value, { userId: auth?.userId ?? null, emailReport });
  if (!result.ok) return mobileActionError(result);
  // Count the mailbox only when an email was queued to the typed address; the answer is the same either way.
  if (!auth && emailReport.queuedEmail) await recordGuestConfirmation(guestEmail);
  if (!result.data) return mobileError("INTERNAL_ERROR");

  const orgSlug = stringField(body.value, "orgSlug");
  const eventSlug = stringField(body.value, "eventSlug");
  const eventInstanceId = stringField(body.value, "eventInstanceId");
  if (orgSlug) {
    if (eventSlug) revalidatePath(`/${orgSlug}/${eventSlug}`);
    if (eventInstanceId) revalidatePath(`/${orgSlug}/i/${eventInstanceId}`);
    revalidatePath(`/${orgSlug}`);
  }

  const status = result.data.status;
  if (status === RsvpStatus.REJECTED) return mobileError("CONFLICT");
  if (!auth) {
    // A guest's ticket goes only to the email address, and a new registration,
    // an address that is already registered and one that belongs to an account
    // get the same answer (lib/rsvpPublicResult.ts): no registration
    // id and no ticket.
    return mobileOk(rsvpResultDtoSchema.parse({ rsvpId: "", status, ticketToken: null, scanCode: null }));
  }
  const ticketToken = result.data.ticketToken;
  const rsvp = ticketToken ? await prisma.rSVP.findUnique({ where: { checkInToken: ticketToken }, select: { id: true, scanCode: true } }) : null;
  if (!rsvp) return mobileError("INTERNAL_ERROR");
  return mobileOk(rsvpResultDtoSchema.parse({
    rsvpId: rsvp.id,
    status,
    ticketToken: status === RsvpStatus.CONFIRMED ? ticketToken : null,
    // What the app draws as the ticket's QR (contract 1.12.0): it only checks the holder in.
    scanCode: status === RsvpStatus.CONFIRMED ? rsvp.scanCode : null,
  }));
}, { optionalAuth: true });
