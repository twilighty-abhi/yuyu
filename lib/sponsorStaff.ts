import { z } from "@/lib/zod";
import { plainText, recordId, sponsorEventTarget } from "@/lib/sponsorPortal";

/*
 * Sponsor staff passes (docs/SPONSOR_PORTAL.md, "Staff passes"; roadmap 6.2,
 * part 2). Pure and client-safe, so the dashboard, the portal page and the
 * server cores share one set of limits, keys and validators.
 *
 * An organiser sets how many staff passes a sponsor may name (0, the
 * default, means none). A sponsor contact names each person in the portal;
 * each gets a confirmed registration of its own (`RSVP.sponsorId`) that never
 * counts against the event's capacity, with the usual ticket by email.
 */

/** The most staff passes an organiser can give one sponsor (CHECK EventSponsor_staff_pass_limit_range). */
export const SPONSOR_STAFF_PASSES_MAX = 100;
export const SPONSOR_STAFF_NAME_MAX = 120;
export const SPONSOR_STAFF_EMAIL_MAX = 254;
const KEY_PREFIX = "sponsor:";

/**
 * The registration's dedupe key: `sponsor:<sponsorId>:<email>`. It never
 * equals a guest or account key, so naming someone who is already
 * registered never touches (or reveals) their own registration, and the
 * unique (eventId, attendeeKey) index stops one sponsor naming an address
 * twice.
 */
export function sponsorStaffAttendeeKey(sponsorId: string, email: string): string {
  return `${KEY_PREFIX}${sponsorId}:${email.trim().toLowerCase()}`;
}

export function isSponsorStaffAttendeeKey(value: unknown): boolean {
  return typeof value === "string" && value.startsWith(KEY_PREFIX);
}

/**
 * An address as the portal shows it: the first character of the local part
 * and the domain. The portal link is a bearer capability, so a leaked link
 * does not hand out the staff's full addresses; the sponsor typed them and
 * recognises them.
 */
export function maskStaffEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0) return "•••";
  return `${email.slice(0, 1)}•••${email.slice(at)}`;
}

/** Whether a sponsor can still name or remove staff: until the event ends, and never on a cancelled event. */
export function sponsorStaffOpen(event: { status: string; endDateTime: Date | string }, now: Date = new Date()): boolean {
  const end = typeof event.endDateTime === "string" ? new Date(event.endDateTime) : event.endDateTime;
  return event.status !== "CANCELLED" && end.getTime() > now.getTime();
}

/**
 * Staff passes a sponsor may send in 24 hours, removals included: twice its
 * limit, and at least 20. Each pass emails a ticket to an address the sponsor
 * typed, so removing and naming again must not become a way to send mail.
 */
export function dailyStaffPassCap(limit: number): number {
  return Math.max(20, limit * 2);
}

/** "2 of 5 staff passes used". */
export function staffPassUsage(used: number, limit: number): string {
  return `${used} of ${limit} staff ${limit === 1 ? "pass" : "passes"} used`;
}

export const sponsorStaffPersonSchema = z
  .object({
    name: plainText(SPONSOR_STAFF_NAME_MAX).pipe(z.string().min(1, "Enter the person's name.")),
    email: z.string().trim().toLowerCase().max(SPONSOR_STAFF_EMAIL_MAX).email("Enter a valid email address."),
  })
  .strict();

/** Portal → Staff passes: name one person. */
export const addSponsorStaffSchema = sponsorStaffPersonSchema;

/** Portal → Staff passes: remove one of the sponsor's own staff passes. */
export const removeSponsorStaffSchema = z.object({ staffId: recordId }).strict();

/** Event page → Sponsors: the organiser sets a sponsor's limit. */
export const setSponsorStaffLimitSchema = sponsorEventTarget
  .extend({
    sponsorId: recordId,
    limit: z.coerce.number().int("Enter a whole number.").min(0, "Enter 0 or more.").max(SPONSOR_STAFF_PASSES_MAX, `A sponsor can have at most ${SPONSOR_STAFF_PASSES_MAX} staff passes.`),
  })
  .strict();

/** Event page → Sponsors: the organiser removes a staff pass. */
export const organiserRemoveSponsorStaffSchema = sponsorEventTarget.extend({ staffId: recordId }).strict();
