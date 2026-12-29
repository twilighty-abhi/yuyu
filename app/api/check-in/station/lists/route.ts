import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { readBoundedJson } from "@/lib/boundedBody";
import { refuseCrossSiteJsonMutation } from "@/lib/sameOriginGuard";
import { checkRateLimitById } from "@/lib/rateLimit";
import { CHECK_IN_STATION_COOKIE, hasValidCheckInStationProof, isStationExpired, STATION_UNDO_REFUSED, stationUndoSince } from "@/lib/checkInStation";
import { readSignedStationProof, stationRateLimitKey } from "@/lib/stationProofSignature";
import { commitUndoListCheckIn } from "@/lib/checkInListMutations";
import { stationListCheckIn, stationMayUseList } from "@/lib/core/sessionCheckIn";

/*
 * Check-in lists and room mode at the PIN door station
 * (docs/SESSION_CHECK_IN.md). The same station proof, published-event and
 * auto-off rules, and per-device rate limit as /api/check-in/station; every
 * refusal before the proof is checked is the same generic 401.
 *
 * The station reaches only what an organisation admin allowed: organisers'
 * own lists with "Allow at the door station", and, with "Door station can
 * check in to sessions", the session running in a room. It checks in only a
 * ticket or pass code it scanned or typed, never an RSVP id, and undoes only
 * on a list it may use, and only a check-in a station made in the last 10
 * minutes.
 */

const id = z.string().trim().min(1).max(128);
const bodySchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(120),
    eventSlug: z.string().trim().min(1).max(160),
    action: z.enum(["checkIn", "undo"]),
    listId: id.optional(),
    trackId: id.optional(),
    rawInput: z.string().trim().min(1).max(2048).optional(),
    rsvpId: id.optional(),
    force: z.boolean().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.action === "checkIn") {
      if (Boolean(value.listId) === Boolean(value.trackId)) ctx.addIssue({ code: "custom", path: ["listId"], message: "Choose a list or a room." });
      if (!value.rawInput) ctx.addIssue({ code: "custom", path: ["rawInput"], message: "Ticket input is required." });
      if (value.rsvpId) ctx.addIssue({ code: "custom", path: ["rsvpId"], message: "Scan a ticket." });
    } else {
      if (!value.listId || !value.rsvpId) ctx.addIssue({ code: "custom", path: ["listId"], message: "List and RSVP are required." });
      if (value.trackId || value.rawInput) ctx.addIssue({ code: "custom", path: ["rawInput"], message: "Unexpected field." });
    }
  });

const NO_ACCESS = "Station access has expired.";
function failure(error: string, status = 400) {
  return NextResponse.json({ ok: false, error }, { status, headers: { "Cache-Control": "no-store", ...(status === 429 ? { "Retry-After": "60" } : {}) } });
}

export async function POST(request: Request) {
  // The station proof is a cookie: refuse requests another site started (lib/sameOriginGuard.ts).
  const refused = refuseCrossSiteJsonMutation(request);
  if (refused) return refused;
  const body = await readBoundedJson(request, 8 * 1024);
  if ("tooLarge" in body) return failure("Request is too large.", 413);
  const parsed = bodySchema.safeParse("value" in body ? body.value : undefined);
  if (!parsed.success) return failure("Invalid request.");
  const input = parsed.data;

  const event = await prisma.event.findFirst({
    where: { slug: input.eventSlug, organisation: { slug: input.organisationSlug } },
    select: {
      id: true, organisationId: true, slug: true, status: true, endDateTime: true, startDateTime: true, timezone: true, dailyCheckIn: true, checkInDayStartMinute: true, eventGroupId: true,
      checkInStationPinHash: true, checkInStationSecretVersion: true, stationSessionCheckIn: true, stationCanOverrideCapacity: true,
      organisation: { select: { slug: true } },
    },
  });
  // No station (unknown event, station off or switched off, unpublished) and
  // a missing or stale proof all get the same answer.
  if (!event || !event.checkInStationPinHash || event.status !== "PUBLISHED" || isStationExpired(event)) return failure(NO_ACCESS, 401);
  const proof = (await cookies()).get(CHECK_IN_STATION_COOKIE)?.value;
  if (!hasValidCheckInStationProof(proof, event.id, event.checkInStationSecretVersion)) return failure(NO_ACCESS, 401);
  const signed = readSignedStationProof(proof);
  if (!signed || !(await checkRateLimitById("checkinStation", stationRateLimitKey(signed)))) return failure("Too many check-in requests. Please try again shortly.", 429);

  const stationPath = `/${event.organisation.slug}/${event.slug}/check-in`;
  if (input.action === "undo") {
    if (!(await stationMayUseList(event, input.listId!))) return failure("This list isn't open at the door station.", 409);
    const rsvp = await prisma.rSVP.findFirst({ where: { id: input.rsvpId, eventId: event.id }, select: { id: true } });
    if (!rsvp) return failure("RSVP not found.", 404);
    // Like the entry undo: only a list or room check-in a station made in the last 10 minutes.
    const result = await commitUndoListCheckIn({ listId: input.listId!, rsvpId: rsvp.id, actorUserId: null, source: "venue-station", stationSince: stationUndoSince() });
    if (result === "missing") return failure("List not found.", 404);
    if (result === "station-refused") return failure(STATION_UNDO_REFUSED, 409);
    if (result === "archived") return failure("This list is archived and read-only.", 409);
    if (result === "not-checked-in") return failure("This guest is not checked in to this list.", 409);
    revalidatePath(stationPath);
    return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  }

  const outcome = await stationListCheckIn(event, input.listId ? { listId: input.listId } : { trackId: input.trackId! }, { rawInput: input.rawInput!, force: Boolean(input.force) });
  if (!outcome.ok) {
    return NextResponse.json(
      { ok: false, error: outcome.error, ...(outcome.needsForce ? { needsForce: true } : {}), ...("code" in outcome && outcome.code ? { code: outcome.code } : {}) },
      { status: 409, headers: { "Cache-Control": "no-store" } },
    );
  }
  if (!outcome.data.alreadyCheckedIn) revalidatePath(stationPath);
  return NextResponse.json({ ok: true, data: outcome.data }, { headers: { "Cache-Control": "no-store" } });
}
