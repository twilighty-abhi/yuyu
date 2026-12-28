import "server-only";
import { prisma } from "@/lib/db";
import { isPassScanCodeShape, isTicketScanCodeShape } from "@/lib/passPaths";

/**
 * The one resolver for event-group pass QR codes (docs/EVENT_GROUPS.md,
 * "Scanning"), used by every place that reads a ticket code: the check-in
 * desk and mobile API (lib/core/checkin.ts), the PIN venue station
 * (app/api/check-in/station/route.ts), check-in lists
 * (lib/core/checkinLists.ts) and the offline roster.
 *
 * Callers first try the scanned value as an ordinary registration's code
 * (`scannedTicketWhere` below), so tickets behave exactly as before. Only
 * when no ticket matches do they ask here. A pass resolves to this event's own RSVP for that pass; the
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

export async function resolvePassScanCode(event: PassScanEvent, code: string): Promise<PassScanResult> {
  if (!event.eventGroupId || !isPassScanCodeShape(code)) return { kind: "unknown" };
  const pass = await prisma.pass.findUnique({
    where: { scanCode: code },
    select: { id: true, eventGroupId: true, eventGroup: { select: { organisationId: true } } },
  });
  if (!pass || pass.eventGroupId !== event.eventGroupId || pass.eventGroup.organisationId !== event.organisationId) return { kind: "unknown" };
  const rsvp = await prisma.rSVP.findUnique({ where: { eventId_passId: { eventId: event.id, passId: pass.id } }, select: { id: true } });
  return rsvp ? { kind: "registered", rsvpId: rsvp.id } : { kind: "not-registered" };
}

/**
 * How a scanned or typed code names an ordinary registration
 * (docs/SECURITY.md, "Ticket check-in codes"), as a unique `where`:
 *
 * - a check-in code (`RSVP.scanCode`), the only thing a ticket's QR holds;
 * - otherwise the ticket token, which QR codes issued before check-in codes
 *   existed carry. It stays accepted so tickets already printed, downloaded
 *   or saved to a wallet keep working at the door.
 *
 * The two shapes never overlap, so one lookup is enough. Use this only where
 * staff check someone in (desk, PIN station, lists, rooms, crew shifts). The
 * ticket page and every ticket action look up `checkInToken` alone, so a
 * check-in code opens and changes nothing. Callers still bind the result to
 * their own event. Never log the scanned value.
 */
export function scannedTicketWhere(code: string): { scanCode: string } | { checkInToken: string } {
  return isTicketScanCodeShape(code) ? { scanCode: code } : { checkInToken: code };
}

/** Whether `supplied` (what a request scanned or typed) is one of this registration's own codes. */
export function isOwnScannedCode(rsvp: { checkInToken: string; scanCode: string; pass?: { scanCode: string } | null }, supplied: string | null | undefined): boolean {
  return Boolean(supplied) && (supplied === rsvp.scanCode || supplied === rsvp.checkInToken || supplied === rsvp.pass?.scanCode);
}

/**
 * The QR content for a registration, wherever it is shown or printed (ticket
 * page, downloaded image, wallet pass, badge, desk result): the pass's scan
 * code for a pass registration (one QR per person for the whole group),
 * otherwise the registration's own check-in code. Never the ticket token:
 * a check-in code only lets authorised staff check its holder in.
 */
export function badgeQrValue(rsvp: { scanCode: string; pass?: { scanCode: string } | null }): string {
  return rsvp.pass?.scanCode ?? rsvp.scanCode;
}
