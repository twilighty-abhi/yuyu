import "server-only";
import { prisma } from "@/lib/db";
import { isScanCodeShape } from "@/lib/passTokens";

/**
 * The one resolver for event-group pass QR codes (docs/EVENT_GROUPS.md,
 * "Scanning"), used by every place that reads a ticket code: the check-in
 * desk and mobile API (lib/core/checkin.ts), the PIN venue station
 * (app/api/check-in/station/route.ts), check-in lists
 * (lib/core/checkinLists.ts) and the offline roster.
 *
 * Callers first try the scanned value as an ordinary RSVP ticket token, so
 * existing tickets behave exactly as before. Only when no ticket matches do
 * they ask here. A pass resolves to this event's own RSVP for that pass; the
 * check-in itself still goes through the normal status gate and
 * `commitCheckInProjection`, so it is recorded for this event only.
 *
 * An unknown code and a pass from another group or organisation give the same
 * "unknown" answer as an unknown ticket, so a scan never reveals whether a
 * pass exists elsewhere. Never log the scanned value.
 */

export type PassScanEvent = { id: string; organisationId: string; eventGroupId: string | null };

export type PassScanResult =
  /** The pass belongs to this event's group and is registered for this event. */
  | { kind: "registered"; rsvpId: string }
  /** A valid pass of this event's group with no registration for this event. */
  | { kind: "not-registered" }
  /** Not a pass of this event's group: answer exactly like an unknown ticket. */
  | { kind: "unknown" };

export const NOT_REGISTERED_MESSAGE = "Not registered for this event.";

export function looksLikePassScanCode(value: string): boolean {
  return isScanCodeShape(value);
}

export async function resolvePassScanCode(event: PassScanEvent, code: string): Promise<PassScanResult> {
  if (!event.eventGroupId || !isScanCodeShape(code)) return { kind: "unknown" };
  const pass = await prisma.pass.findUnique({
    where: { scanCode: code },
    select: { id: true, eventGroupId: true, eventGroup: { select: { organisationId: true } } },
  });
  if (!pass || pass.eventGroupId !== event.eventGroupId || pass.eventGroup.organisationId !== event.organisationId) return { kind: "unknown" };
  const rsvp = await prisma.rSVP.findUnique({ where: { eventId_passId: { eventId: event.id, passId: pass.id } }, select: { id: true } });
  return rsvp ? { kind: "registered", rsvpId: rsvp.id } : { kind: "not-registered" };
}

/**
 * The QR content to print on a badge or show at the desk for a registration:
 * the pass's scan code for a pass registration (one QR per person for the
 * whole group), otherwise the RSVP's own ticket token. A bearer value for the
 * authorised print flow only.
 */
export function badgeQrValue(rsvp: { checkInToken: string; pass?: { scanCode: string } | null }): string {
  return rsvp.pass?.scanCode ?? rsvp.checkInToken;
}
