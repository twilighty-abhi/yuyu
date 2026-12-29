import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { z } from "@/lib/zod";
import { EventPermission, type Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { auth } from "@/lib/auth";
import { canAccessEvent } from "@/lib/eventAccess";
import { readBoundedJson } from "@/lib/boundedBody";
import { refuseCrossSiteJsonMutation } from "@/lib/sameOriginGuard";
import { attendanceStateOf, type AttendanceResponseValue } from "@/lib/attendanceCheck";
import { getClientIpFromHeaders, checkRateLimitById, recordRateLimitHit, releaseRateLimitHit } from "@/lib/rateLimit";
import { recordAuditEvent } from "@/lib/audit";
import { reportOpsAlert } from "@/lib/opsAlerts";
import { maskNameForStation, maskOptionalEmail, maskRecentRowsForStation, stationDisplayName } from "@/lib/stationPrivacy";
import { CHECK_IN_STATION_COOKIE, createCheckInStationProof, earlierStationUnlockKey, hasValidCheckInStationProof, isStationExpired, STATION_UNDO_REFUSED, stationProofCookieExpiresAt, stationUndoSince, verifyStationPin } from "@/lib/checkInStation";
import { gateCheckInForStatus, parseCheckInPayload, type CheckInGate } from "@/lib/checkIn";
import { getCheckInDetails, getRegistrationDetails } from "@/lib/checkInDetails";
import { CHECK_IN_SETTINGS_CHANGED, CheckInSettingsChangedError, commitCheckInProjection, commitUndoCheckInProjectionDetailed, StationUndoRefusedError } from "@/lib/checkInMutations";
import { admitWalkIn, previewWalkIn, WALK_IN_CLOSED } from "@/lib/core/walkInEntry";
import { addStandaloneWalkIn, walkInPersonSchema, walkInRefusalMessage } from "@/lib/core/standaloneWalkIns";
import { allowsWalkIns, walkInFullMessage } from "@/lib/walkInRules";
import { isPassScanCodeShape } from "@/lib/passPaths";
import { listRecentCheckIns, withStationUndo } from "@/lib/checkInRecent";
import { readSignedStationProof, stationRateLimitKey } from "@/lib/stationProofSignature";
import { badgeQrValue, isOwnScannedCode, NOT_REGISTERED_MESSAGE, resolvePassScanCode, scannedTicketWhere } from "@/lib/core/passScan";
import { mainEntryNoteFields } from "@/lib/core/mainEntryNote";
import { checkInBookingInContext, loadBookingCompanions } from "@/lib/core/checkin";
import { dayCheckInTime, dayCheckInTimes, loadCheckInStats, stationCheckInDay } from "@/lib/checkInDayState";
import type { CheckInDay } from "@/lib/checkInDays";

const bodySchema = z.object({
  organisationSlug: z.string().trim().min(1).max(120), eventSlug: z.string().trim().min(1).max(160),
  action: z.enum(["unlock", "bootstrap", "recent", "previewToken", "previewRsvp", "checkInRsvp", "lookup", "undo", "previewWalkIn", "admitWalkIn", "fastScan", "checkInBooking", "addWalkIn"]),
  pin: z.string().trim().regex(/^\d{8}$/).optional(), rawInput: z.string().trim().min(1).max(2048).optional(),
  rsvpId: z.string().trim().min(1).max(128).optional(), query: z.string().trim().min(2).max(200).optional(), force: z.boolean().optional(),
  /** "recent": the keyset cursor from the previous page of Recent check-ins. */
  cursor: z.string().trim().min(1).max(160).optional(),
  /** "admitWalkIn" and "addWalkIn": add the walk-in although the event is full (only with the station's override setting; audited). */
  overrideCapacity: z.boolean().optional(),
  /** "addWalkIn" (docs/FEATURES.md, "On-the-spot registration"): the person typed at the station. */
  person: walkInPersonSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.action === "addWalkIn" && !value.person) ctx.addIssue({ code: "custom", path: ["person"], message: "The walk-in's name is required." });
  if (value.action === "unlock" && !value.pin) ctx.addIssue({ code: "custom", path: ["pin"], message: "PIN is required." });
  if (["previewToken", "previewWalkIn", "admitWalkIn", "fastScan", "checkInBooking"].includes(value.action) && !value.rawInput) ctx.addIssue({ code: "custom", path: ["rawInput"], message: "Ticket input is required." });
  if (["previewRsvp", "checkInRsvp", "undo"].includes(value.action) && !value.rsvpId) ctx.addIssue({ code: "custom", path: ["rsvpId"], message: "RSVP is required." });
  if (value.action === "lookup" && !value.query) ctx.addIssue({ code: "custom", path: ["query"], message: "Search query is required." });
});

/** Both station limiters use one-minute windows; a 429 says when to try again. */
function failure(error = "Station access is unavailable.", status = 400) { return NextResponse.json({ ok: false, error }, { status, headers: status === 429 ? { "Retry-After": "60", "Cache-Control": "no-store" } : undefined }); }
const WRONG_PIN = "Unable to open this check-in station.";
const NO_ACCESS = "Station access has expired.";
const STATION_NO_OVERRIDE = "Guest is on the waitlist. This door station can't check in waitlisted guests; ask an organiser to check them in.";
/**
 * The station's waitlist override follows the organiser's "Door station can
 * add walk-ins when full" switch (`stationCanOverrideCapacity`): without it a
 * waitlisted guest is refused with no Override offered.
 */
function stationGate(status: StationRsvp["status"], force: boolean, canOverride: boolean): CheckInGate {
  const gate = gateCheckInForStatus(status, canOverride && force);
  if (!gate.ok && gate.needsForce && !canOverride) return { ok: false, reason: STATION_NO_OVERRIDE, needsForce: false, blocked: true };
  return gate;
}
/**
 * Station privacy (lib/stationPrivacy.ts): full email only for a guest whose
 * ticket or pass this request scanned; everyone found by search or listed in
 * Recent check-ins shows a masked email.
 */
function attendeeLabel(r: { user: { name: string | null; email: string | null } | null; guestName: string | null; guestEmail: string | null }, scanned = false) {
  return stationDisplayName(r.user?.name?.trim() || r.guestName, r.user?.email ?? r.guestEmail, scanned);
}
function attendeeEmail(r: { user: { email: string | null } | null; guestEmail: string | null }, scanned = false) {
  const email = r.user?.email ?? r.guestEmail;
  return scanned ? email : maskOptionalEmail(email);
}
const rsvpInclude = { user: { select: { name: true, email: true } }, team: { select: { name: true } }, attendanceCheck: { select: { response: true } }, answers: { include: { field: { select: { key: true, label: true } } } }, pass: { select: { scanCode: true, bookingId: true } } } as const;
/** The attendance confirmation badge, only for guests who were asked (never the note). */
function stationAttendance(check: { response: AttendanceResponseValue | null } | null) {
  return check ? attendanceStateOf(check) : null;
}
type StationRsvp = Prisma.RSVPGetPayload<{ include: typeof rsvpInclude }>;
/**
 * Whether this request itself carried one of the guest's own codes (their
 * check-in code, the ticket token of an older QR, or their pass scan code:
 * a scan or typed code), as opposed to an id from search or Recent.
 */
function wasScanned(rsvp: StationRsvp, supplied: string | null) {
  return isOwnScannedCode(rsvp, supplied);
}
/**
 * The badge QR the station may print: always a check-in code
 * (`badgeQrValue`), never the ticket token, which is the guest's bearer link
 * to their ticket page (cancel, team and submission links). A scanned older
 * QR that held the token therefore prints a badge with the check-in code.
 * Pass holders always get their pass code; for an ordinary ticket the
 * station returns the code only when this request supplied one of that
 * guest's codes, never for a guest found by search.
 */
function stationBadgeQrValue(rsvp: StationRsvp, supplied: string | null): string | null {
  if (rsvp.pass) return badgeQrValue(rsvp);
  return wasScanned(rsvp, supplied) ? badgeQrValue(rsvp) : null;
}
/**
 * `shown` is the check-in the station reports: for events with per-day
 * check-in (docs/DAILY_CHECK_IN.md) today's, otherwise `RSVP.checkedInAt`.
 * `supplied` is the ticket code this request carried, if any. Door details
 * (the organiser's "show at check-in" answers) always; every other
 * registration answer only for the guest this request scanned, never for
 * one found by search or Recent.
 */
function toData(rsvp: StationRsvp, shown: Date | null, day: CheckInDay | null, supplied: string | null, force = false, canOverride = false) {
  const scanned = wasScanned(rsvp, supplied);
  return { rsvpId: rsvp.id, displayName: attendeeLabel(rsvp, scanned), email: attendeeEmail(rsvp, scanned), status: rsvp.status, alreadyCheckedIn: Boolean(shown), checkedInAt: shown?.toISOString() ?? null, checkInQrToken: stationBadgeQrValue(rsvp, supplied), checkInDetails: getCheckInDetails(rsvp.answers), registrationDetails: scanned ? getRegistrationDetails(rsvp.answers) : [], teamName: rsvp.team?.name ?? null, attendance: stationAttendance(rsvp.attendanceCheck), ...(day ? { checkInDay: day, firstCheckedInAt: rsvp.checkedInAt?.toISOString() ?? null } : {}), gate: stationGate(rsvp.status, force, canOverride) };
}

/**
 * Station search: names (contains), or one exact, whole email address. A
 * part of an email never matches, so the masked emails the station shows
 * can't be rebuilt one character at a time.
 */
function stationLookupWhere(query: string): Prisma.RSVPWhereInput[] {
  if (query.includes("@")) {
    const email = query.trim().toLowerCase();
    return [{ guestEmail: { equals: email, mode: "insensitive" } }, { user: { email: { equals: email, mode: "insensitive" } } }];
  }
  return [{ guestName: { contains: query, mode: "insensitive" } }, { user: { name: { contains: query, mode: "insensitive" } } }];
}

const STATION_LOCKED_MESSAGE = "This check-in station is locked for up to an hour after too many wrong PINs. Devices that are already open keep working.";

/**
 * Wrong-PIN buckets are keyed by the PIN version, so an organiser's PIN
 * rotation (audited, recent sign-in) reopens a locked station at once: the
 * new PIN is unknown to whoever locked it.
 */
function pinFailureKey(event: { id: string; checkInStationSecretVersion: number }) {
  return `event:${event.id}:v${event.checkInStationSecretVersion}`;
}

const PIN_ATTEMPTS_FROM_ADDRESS = "Too many wrong PINs from this network. Try again later, or ask an organiser to set a new PIN.";
const PIN_ATTEMPTS_FROM_KNOWN = "Too many wrong PINs. Try again later, or ask an organiser to set a new PIN.";

type PinReservation = { eventCount: number; eventMax: number; release: () => Promise<void> };

/**
 * The limiters an unlock attempt from an unknown requester passes after
 * `checkinStationUnlockIp` (checked first for every unlock, in `POST`), in
 * the same order and with the same answers whether or not the station
 * exists (`subject` is the event id, or a digest of the requested slugs when
 * there is no station):
 * - `checkinStationPin`: attempts per address and event, per minute;
 * - the two wrong-PIN caps for this PIN version, per address (a fifth of the
 *   event ceiling) and per event from all addresses together, each reserved
 *   atomically before the PIN is compared (parallel guesses can't overshoot)
 *   and given back by `release` when the PIN is right.
 * Returns the refusal, or the reservation.
 */
async function reservePinAttempt(ip: string, subject: string, failureKey: string): Promise<NextResponse | PinReservation> {
  if (!(await checkRateLimitById("checkinStationPin", `ip:${ip}:event:${subject}`))) return failure("Too many attempts. Please try again shortly.", 429);
  const ipFailureKey = `ip:${ip}:${failureKey}`;
  const [eventHit, ipHit] = await Promise.all([recordRateLimitHit("checkinStationPinFailures", failureKey), recordRateLimitHit("checkinStationPinIpFailures", ipFailureKey)]);
  if (!eventHit || eventHit.count > eventHit.max) {
    if (ipHit) await releaseRateLimitHit("checkinStationPinIpFailures", ipFailureKey);
    return failure(STATION_LOCKED_MESSAGE, 429);
  }
  if (!ipHit || ipHit.count > ipHit.max) {
    await releaseRateLimitHit("checkinStationPinFailures", failureKey);
    return failure(PIN_ATTEMPTS_FROM_ADDRESS, 429);
  }
  return {
    eventCount: eventHit.count,
    eventMax: eventHit.max,
    release: async () => { await Promise.all([releaseRateLimitHit("checkinStationPinFailures", failureKey), releaseRateLimitHit("checkinStationPinIpFailures", ipFailureKey)]); },
  };
}

/**
 * The limiters for a requester the station already knows (`knownKey`, from
 * `knownUnlockRequester`): a device that unlocked this event with this PIN
 * before, or signed-in check-in staff. They are keyed by that device or
 * account instead of the address, and neither count towards nor are refused
 * by the event's wrong-PIN ceiling, so strangers sending wrong PINs (from the
 * venue network too) cannot lock them out. Their own allowance is the same
 * as one address's: 5 attempts a minute and 10 wrong PINs an hour per PIN
 * version, reserved before the PIN is compared.
 */
async function reserveKnownPinAttempt(knownKey: string, failureKey: string): Promise<NextResponse | PinReservation> {
  if (!(await checkRateLimitById("checkinStationPin", `${knownKey}:${failureKey}`))) return failure("Too many attempts. Please try again shortly.", 429);
  const ownFailureKey = `${knownKey}:${failureKey}`;
  const hit = await recordRateLimitHit("checkinStationPinIpFailures", ownFailureKey);
  if (!hit || hit.count > hit.max) {
    if (hit) await releaseRateLimitHit("checkinStationPinIpFailures", ownFailureKey);
    return failure(PIN_ATTEMPTS_FROM_KNOWN, 429);
  }
  // Never the event's lock: `eventCount` can't reach `eventMax`.
  return { eventCount: 0, eventMax: Number.POSITIVE_INFINITY, release: async () => { await releaseRateLimitHit("checkinStationPinIpFailures", ownFailureKey); } };
}

/**
 * Who is asking to unlock, when the station already knows them: the device
 * key of an earlier proof for this event and PIN version (in date or
 * expired, `earlierStationUnlockKey`), else a signed-in account with the
 * event's `CHECK_IN` access (owners, admins and check-in co-organisers, who
 * can run the desk anyway). Null for everyone else. Only picks the limiters.
 *
 * Also run, with the result ignored, for an address without a station
 * (`event` is then whatever row the slugs found, or null), so a signed-in
 * caller's unlock costs the same session read and access check either way.
 */
async function knownUnlockRequester(event: { id: string; organisationId: string; checkInStationSecretVersion: number } | null): Promise<string | null> {
  const device = event ? earlierStationUnlockKey((await cookies()).get(CHECK_IN_STATION_COOKIE)?.value, event.id, event.checkInStationSecretVersion) : null;
  if (device) return `device:${device}`;
  const userId = (await auth())?.user?.id;
  if (userId && (await canAccessEvent({ userId, organisationId: event?.organisationId ?? "", eventId: event?.id ?? "-", permission: EventPermission.CHECK_IN }))) return `user:${userId}`;
  return null;
}

/** The moment an event's station locks: an audit record for the organisation and a warning for the operator. */
async function reportStationLocked(event: { id: string; organisationId: string; checkInStationSecretVersion: number }) {
  try {
    // `version` lets the Check-in tab say "rotate the PIN to reopen" only while this PIN is the one locked.
    await recordAuditEvent({ action: "CHECK_IN_STATION_PIN_LOCKED", organisationId: event.organisationId, targetType: "Event", targetId: event.id, metadata: { version: event.checkInStationSecretVersion } });
  } catch {
    console.warn("[check-in station] could not record the PIN lock");
  }
  reportOpsAlert({ level: "warning", source: "check-in", title: "A venue check-in station was locked after too many wrong PINs.", context: { eventId: event.id } });
}

export async function POST(request: Request) {
  // The station proof is a cookie: refuse requests another site started (lib/sameOriginGuard.ts).
  const refused = refuseCrossSiteJsonMutation(request);
  if (refused) return refused;
  let input: z.infer<typeof bodySchema>;
  // 64 KiB: the largest valid request is an Add walk-in with its Ask at the
  // door answers; a pasted 2,048-character ticket input is far below it.
  const body = await readBoundedJson(request, 64 * 1024);
  if ("tooLarge" in body) return failure("Request is too large.", 413);
  try { input = bodySchema.parse("value" in body ? body.value : undefined); } catch { return failure("Invalid request."); }
  const event = await prisma.event.findFirst({ where: { slug: input.eventSlug, organisation: { slug: input.organisationSlug } }, select: { id: true, title: true, slug: true, organisationId: true, eventGroupId: true, groupRole: true, registrationMode: true, startDateTime: true, endDateTime: true, timezone: true, dailyCheckIn: true, checkInDayStartMinute: true, capacity: true, status: true, entryMode: true, stationCanAdmitWalkIns: true, stationCanOverrideCapacity: true, checkInStationPinHash: true, checkInStationSecretVersion: true, organisation: { select: { slug: true, name: true, logoUrl: true } } } });
  const ip = getClientIpFromHeaders(request.headers);
  // Every unlock attempt first counts against its address across all events
  // (`checkinStationUnlockIp`), which bounds the database and bcrypt work one
  // address can cause, before anything else is looked up.
  if (input.action === "unlock" && !(await checkRateLimitById("checkinStationUnlockIp", `ip:${ip}`))) return failure("Too many attempts. Please try again shortly.", 429);
  // No station: unknown event, station off, switched off automatically 7
  // days after the event ended, or an event that isn't published (draft,
  // offline or cancelled). Answered exactly like a wrong PIN or a missing
  // proof: the same limiters, keyed the same way (by a digest of the
  // requested slugs instead of the event id), and one bcrypt comparison, so
  // a caller can't tell which events have a station.
  if (!event || !event.checkInStationPinHash || event.status !== "PUBLISHED" || isStationExpired(event)) {
    if (input.action !== "unlock") return failure(NO_ACCESS, 401);
    const subject = `s${createHash("sha256").update(`${input.organisationSlug}/${input.eventSlug}`).digest("hex").slice(0, 24)}`;
    // The same requester lookup as at a real station; its answer is not used here.
    await knownUnlockRequester(event);
    const attempt = await reservePinAttempt(ip, subject, `event:${subject}:v0`);
    if (attempt instanceof NextResponse) return attempt;
    await verifyStationPin(input.pin ?? "", null);
    return failure(WRONG_PIN, 401);
  }
  if (input.action === "unlock") {
    const known = await knownUnlockRequester(event);
    const attempt = known ? await reserveKnownPinAttempt(known, pinFailureKey(event)) : await reservePinAttempt(ip, event.id, pinFailureKey(event));
    if (attempt instanceof NextResponse) return attempt;
    if (!input.pin || !(await verifyStationPin(input.pin, event.checkInStationPinHash))) {
      if (attempt.eventCount === attempt.eventMax) await reportStationLocked(event);
      return failure(WRONG_PIN, 401);
    }
    await attempt.release();
    // A station has no user: the unlock is audited for the event (no PIN, no
    // address) before the proof is handed out.
    await recordAuditEvent({ action: "CHECK_IN_STATION_UNLOCKED", organisationId: event.organisationId, targetType: "Event", targetId: event.id });
    // No opening hours: the PIN works whenever the station is on.
    const now = Date.now();
    const proof = createCheckInStationProof(event.id, event.checkInStationSecretVersion, now);
    const response = NextResponse.json({ ok: true });
    // The station UI calls /api/check-in/station, so this must be available to
    // both the public page and its protected API. The signed proof itself is
    // still bound to one event and its current secret version.
    // The cookie outlives the proof (which stops working after 24 hours) so
    // the device is still recognised at its next unlock (`earlierStationUnlockKey`).
    response.cookies.set(CHECK_IN_STATION_COOKIE, proof, { httpOnly: true, sameSite: "strict", secure: process.env.NODE_ENV === "production", path: "/", expires: stationProofCookieExpiresAt(now), priority: "high" });
    return response;
  }
  // Match the same cookie-selection behavior used by the server-rendered
  // station page rather than manually parsing a duplicate-cookie header.
  const proof = (await cookies()).get(CHECK_IN_STATION_COOKIE)?.value;
  if (!hasValidCheckInStationProof(proof, event.id, event.checkInStationSecretVersion)) return failure(NO_ACCESS, 401);
  // Per unlocked device, not per venue IP (docs/SECURITY.md). The proof is
  // valid for this event, so its device key is too.
  const signed = readSignedStationProof(proof);
  if (!signed || !(await checkRateLimitById("checkinStation", stationRateLimitKey(signed)))) return failure("Too many check-in requests. Please try again shortly.", 429);
  // Per-day check-in: the station always works on today's event day, decided
  // here on the server; it never takes a day from the client.
  const day = stationCheckInDay(event);
  if (input.action === "bootstrap") {
    const [stats, recent, form] = await Promise.all([
      loadCheckInStats(event, day),
      listRecentCheckIns(event.id, null, day?.date ?? null),
      prisma.eventRegistrationForm.findUnique({ where: { eventId: event.id }, select: { fields: { select: { key: true, label: true }, orderBy: { sortOrder: "asc" } } } }),
    ]);
    return NextResponse.json({ ok: true, data: { organisationName: event.organisation.name, organisationLogoUrl: event.organisation.logoUrl, eventId: event.id, eventTitle: event.title, registrationFields: form?.fields ?? [], stats, ...(day ? { checkInDay: day } : {}), recent: await withStationUndo(event.id, maskRecentRowsForStation(recent.rows), day?.date ?? null, stationUndoSince()), recentNextCursor: recent.nextCursor } });
  }
  // Fast scan mode (no confirm tap): a pass at an event this station may add
  // walk-ins to goes through admitWalkIn, never overriding capacity; anything
  // else is checked in like a confirmed preview, never with the waitlist override.
  const fastWalkIn = input.action === "fastScan" && Boolean(event.eventGroupId) && allowsWalkIns(event) && event.stationCanAdmitWalkIns && isPassScanCodeShape(parseCheckInPayload(input.rawInput!));
  if (input.action === "previewWalkIn" || input.action === "admitWalkIn" || fastWalkIn) {
    // Walk-in entry (docs/EVENT_GROUPS.md): only when the event takes walk-ins
    // and an admin allowed this station to add them; otherwise the same
    // "Not registered" answer as the ordinary preview.
    const token = parseCheckInPayload(input.rawInput!);
    if (!token) return failure("Could not read a ticket code from that input.");
    const notRegistered = () => NextResponse.json({ ok: false, error: NOT_REGISTERED_MESSAGE, code: "NOT_REGISTERED" }, { status: 409 });
    if (!allowsWalkIns(event) || !event.stationCanAdmitWalkIns) return notRegistered();
    if (input.action === "previewWalkIn") {
      const preview = await previewWalkIn(event, token, { kind: "station" });
      return preview ? NextResponse.json({ ok: true, data: preview }) : notRegistered();
    }
    const outcome = await admitWalkIn(event.id, token, { kind: "station" }, { overrideCapacity: input.action === "admitWalkIn" && Boolean(input.overrideCapacity), day: day?.date ?? null, source: "venue-station" });
    switch (outcome.state) {
      case "full": return NextResponse.json({ ok: false, error: walkInFullMessage(outcome.placesTaken, outcome.capacity), code: "CAPACITY_FULL", placesTaken: outcome.placesTaken, capacity: outcome.capacity }, { status: 409 });
      case "not-allowed": return notRegistered();
      case "unknown": return failure("RSVP not found.", 404);
      case "closed": return failure(WALK_IN_CLOSED, 409);
      case "settings-changed": return failure(CHECK_IN_SETTINGS_CHANGED, 409);
      case "ineligible": {
        const gate = stationGate(outcome.status, false, event.stationCanOverrideCapacity);
        return failure(gate.ok ? "Check-in could not be completed." : gate.reason, 409);
      }
    }
    const admitted = await prisma.rSVP.findFirst({ where: { id: outcome.rsvpId, eventId: event.id }, include: rsvpInclude });
    if (!admitted) return failure("RSVP not found.", 404);
    const walkIn = outcome.state === "added" ? "added" : outcome.state === "promoted" ? "promoted" : null;
    const data = toData(admitted, outcome.checkedInAt, day, token);
    data.alreadyCheckedIn = outcome.state === "already-checked-in";
    revalidatePath(`/${event.organisation.slug}/${event.slug}/check-in`);
    return NextResponse.json({ ok: true, data: { ...data, ...(await mainEntryNoteFields(event, admitted.passId)), gate: undefined, walkIn, placesTaken: outcome.state === "added" || outcome.state === "promoted" ? outcome.placesTaken : null, capacity: event.capacity } });
  }
  if (input.action === "addWalkIn") {
    // Add walk-in (docs/FEATURES.md, "On-the-spot registration"): only at an
    // individual event outside a group that takes walk-ins, and only when an
    // admin allowed this station to add them. The core decides under the lock.
    const outcome = await addStandaloneWalkIn(event.id, { kind: "station" }, input.person!, { overrideCapacity: Boolean(input.overrideCapacity), day: day?.date ?? null, source: "venue-station" });
    if (outcome.state !== "added") {
      const refusal = walkInRefusalMessage(outcome);
      // The station may search by an exact email anyway; it never gets the existing registration's id or ticket here.
      return NextResponse.json({ ok: false, error: refusal.error, ...(refusal.code ? { code: refusal.code } : {}), ...(outcome.state === "full" ? { placesTaken: outcome.placesTaken, capacity: outcome.capacity } : {}) }, { status: outcome.state === "busy" ? 503 : 409, ...(outcome.state === "busy" ? { headers: { "Retry-After": "5" } } : {}) });
    }
    const added = await prisma.rSVP.findFirst({ where: { id: outcome.rsvpId, eventId: event.id }, include: rsvpInclude });
    if (!added) return failure("RSVP not found.", 404);
    // This request created the walk-in from what the station typed, so it
    // gets their full name and email and, for the badge, their check-in code.
    const data = toData(added, outcome.checkedInAt, day, added.scanCode);
    revalidatePath(`/${event.organisation.slug}/${event.slug}/check-in`);
    return NextResponse.json({ ok: true, data: { ...data, gate: undefined, walkIn: "added", placesTaken: outcome.placesTaken, capacity: event.capacity } });
  }
  if (input.action === "recent") {
    // The next page of Recent check-ins for this station's event (and day) only.
    const page = await listRecentCheckIns(event.id, input.cursor ?? null, day?.date ?? null);
    return NextResponse.json({ ok: true, data: { ...page, rows: await withStationUndo(event.id, maskRecentRowsForStation(page.rows), day?.date ?? null, stationUndoSince()) } });
  }
  let rsvp: StationRsvp | null = null;
  /** The ticket code this request carried (scan or typed), never one looked up. */
  let supplied: string | null = null;
  if (input.action === "previewToken" || input.action === "fastScan" || input.action === "checkInBooking") {
    const token = input.rawInput ? parseCheckInPayload(input.rawInput) : null;
    if (!token) return failure("Could not read a ticket code from that input.");
    supplied = token;
    // A ticket's check-in code, or the ticket token an older QR carries; this event's registrations only.
    rsvp = await prisma.rSVP.findFirst({ where: { eventId: event.id, ...scannedTicketWhere(token) }, include: rsvpInclude });
    if (!rsvp) {
      // An event-group pass QR (lib/core/passScan.ts): this event's registration for that pass.
      const scanned = await resolvePassScanCode(event, token);
      if (scanned.kind === "not-registered") return NextResponse.json({ ok: false, error: NOT_REGISTERED_MESSAGE, code: "NOT_REGISTERED" }, { status: 409 });
      if (scanned.kind === "registered") rsvp = await prisma.rSVP.findFirst({ where: { id: scanned.rsvpId, eventId: event.id }, include: rsvpInclude });
    }
  } else if (["previewRsvp", "checkInRsvp", "undo"].includes(input.action)) {
    rsvp = await prisma.rSVP.findFirst({ where: { id: input.rsvpId, eventId: event.id }, include: rsvpInclude });
  }
  if (input.action === "lookup") {
    const rows = await prisma.rSVP.findMany({ where: { eventId: event.id, OR: stationLookupWhere(input.query!) }, take: 12, orderBy: { createdAt: "desc" }, include: { user: { select: { name: true, email: true } }, team: { select: { name: true } }, attendanceCheck: { select: { response: true } } } });
    const dayTimes = day ? await dayCheckInTimes(event.id, rows.map((r) => r.id), day.date) : null;
    const found = rows.map((r) => ({ rsvpId: r.id, displayName: attendeeLabel(r), email: attendeeEmail(r), status: r.status, checkedInAt: (dayTimes ? dayTimes.get(r.id) ?? null : r.checkedInAt)?.toISOString() ?? null, teamName: r.team?.name ?? null, attendance: stationAttendance(r.attendanceCheck) }));
    return NextResponse.json({ ok: true, data: { rows: await withStationUndo(event.id, found, day?.date ?? null, stationUndoSince()) } });
  }
  if (!rsvp) return failure("RSVP not found.");
  if (input.action === "checkInBooking") {
    // "Check in all" (docs/EVENT_GROUPS.md, "Check in a whole booking"): the
    // booking comes only from the ticket or pass code this request carried,
    // never from an RSVP id, so the station can't walk bookings by id.
    if (!rsvp.pass) return failure("This registration isn't part of a group booking.", 409);
    const scannedHere = wasScanned(rsvp, supplied);
    const outcome = await checkInBookingInContext(
      { event, orgSlug: event.organisation.slug, actorUserId: null },
      rsvp.id,
      rsvp.pass.bookingId,
      day,
      "venue-station",
      // Station privacy: a companion named only by an email shows it masked.
      (row) => attendeeLabel({ user: row.user, guestName: row.guestName ?? null, guestEmail: row.guestEmail }, scannedHere && row.id === rsvp!.id),
    );
    let scanned = null;
    if (outcome.scanned) {
      const fresh = await prisma.rSVP.findFirst({ where: { id: rsvp.id, eventId: event.id }, include: rsvpInclude });
      if (fresh) {
        const at = await dayCheckInTime(event.id, fresh, day);
        scanned = { ...toData(fresh, at, day, supplied), alreadyCheckedIn: outcome.scanned.alreadyCheckedIn, ...(outcome.scanned.notAtMainEntryToday ? { notAtMainEntryToday: true as const } : {}), gate: undefined };
      }
    }
    revalidatePath(`/${event.organisation.slug}/${event.slug}/check-in`);
    // Per person: id, (masked) name, outcome and reason; no emails, tokens or scan codes.
    return NextResponse.json({ ok: true, data: { people: outcome.people.map(({ rsvpId, displayName, outcome: result, reason }) => ({ rsvpId, displayName, outcome: result, ...(reason ? { reason } : {}) })), scanned } });
  }
  if (input.action === "undo") {
    let undone: { undone: boolean; walkInRemoved: boolean };
    try {
      // Only a check-in a station made in the last few minutes; undoing a
      // walk-in a station added in that time also removes its registration,
      // freeing the place (lib/checkInMutations.ts, `stationSince`).
      undone = await commitUndoCheckInProjectionDetailed({ rsvpId: rsvp.id, actorUserId: null, source: "venue-station", day: day?.date ?? null, stationSince: stationUndoSince() });
    } catch (error) {
      if (error instanceof CheckInSettingsChangedError) return failure(CHECK_IN_SETTINGS_CHANGED, 409);
      if (error instanceof StationUndoRefusedError) return failure(STATION_UNDO_REFUSED, 409);
      throw error;
    }
    if (!undone.undone) return failure(day ? `This attendee is not checked in on ${day.label}.` : "This attendee is not currently checked in.", 409);
    revalidatePath(`/${event.organisation.slug}/${event.slug}/check-in`);
    return NextResponse.json({ ok: true, data: { walkInRemoved: undone.walkInRemoved } });
  }
  const shown = await dayCheckInTime(event.id, rsvp, day);
  // Event-group activities: one boolean about today's main entry, nothing else about other events.
  // The waitlist override only with the organiser's station override switch.
  const force = Boolean(input.force) && event.stationCanOverrideCapacity;
  const data = { ...toData(rsvp, shown, day, supplied, force, event.stationCanOverrideCapacity), ...(await mainEntryNoteFields(event, rsvp.passId)) };
  if (input.action.startsWith("preview")) {
    // A waitlisted pass at an event that takes walk-ins: the station can confirm them at the door.
    const walkInPromotion = input.action === "previewToken" && rsvp.status === "WAITLISTED" && rsvp.pass && event.stationCanAdmitWalkIns ? await previewWalkIn(event, rsvp.pass.scanCode, { kind: "station" }) : null;
    // "Also in this booking", only for a pass this request scanned (never for
    // a guest found by search): names, statuses and today's check-in state.
    const companions = input.action === "previewToken" ? await loadBookingCompanions(event.id, rsvp, day) : [];
    const bookingCompanions = companions.map((person) => ({ rsvpId: person.rsvpId, displayName: maskNameForStation(person.displayName), status: person.status, alreadyCheckedIn: person.alreadyCheckedIn }));
    return NextResponse.json({ ok: true, data: { ...data, ...(bookingCompanions.length ? { bookingCompanions } : {}), ...(walkInPromotion ? { walkInPromotion } : {}) } });
  }
  const gate = data.gate;
  if (!gate.ok) return NextResponse.json({ ok: false, error: gate.reason, needsForce: !gate.blocked });
  if (!shown) {
    const now = new Date();
    const updated = await commitCheckInProjection({ rsvpId: rsvp.id, actorUserId: null, source: "venue-station", checkedInAt: now, force, day: day?.date ?? null });
    if (updated.state === "checked-in") {
      data.checkedInAt = updated.checkedInAt.toISOString(); data.alreadyCheckedIn = false;
      if (day && !data.firstCheckedInAt) data.firstCheckedInAt = data.checkedInAt;
    }
    else {
      if (updated.state === "missing") return failure("RSVP not found.", 404);
      if (updated.state === "settings-changed") return failure(CHECK_IN_SETTINGS_CHANGED, 409);
      if (updated.state === "ineligible") {
        const currentGate = stationGate(updated.status, force, event.stationCanOverrideCapacity);
        return failure(currentGate.ok ? "Check-in could not be completed." : currentGate.reason, 409);
      }
      data.checkedInAt = updated.checkedInAt.toISOString(); data.alreadyCheckedIn = true;
    }
  }
  revalidatePath(`/${event.organisation.slug}/${event.slug}/check-in`);
  return NextResponse.json({ ok: true, data: { ...data, gate: undefined } });
}
