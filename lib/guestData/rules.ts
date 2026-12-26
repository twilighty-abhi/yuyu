import crypto from "node:crypto";
import { RsvpStatus } from "@prisma/client";

/*
 * Pure rules for guests' data requests (roadmap 2.2, "Guests without an
 * account"; docs/ACCOUNT_DELETION.md#guests-without-an-account), shared by the
 * core, the outbox worker, the pages and the tests.
 *
 * Someone who registered without an account asks at /my-data for a link to
 * the registrations made with their email address. The emailed link works for
 * one hour and lets them cancel upcoming registrations and remove their
 * details from past ones. It is a bearer value: only its SHA-256 digest is
 * stored, in `VerificationToken` under `guest-data:<address>`.
 */

/** How long an emailed link works. */
export const GUEST_DATA_LINK_TTL_MS = 60 * 60_000;

/**
 * A repeated request for the same address within this time sends no new
 * email (the earlier link still works), so the form cannot fill an inbox.
 */
export const GUEST_DATA_RESEND_MS = 5 * 60_000;

/** At most this many registrations and bookings are listed (newest first). */
export const GUEST_DATA_LIST_LIMIT = 200;

export const GUEST_DATA_PREFIX = "guest-data:";

const TOKEN_BYTES = 32;

/**
 * The address as registrations store it: guest registrations use the
 * attendee key `guest:<trimmed, lower-case address>` (lib/rsvpCore.ts), and
 * event-group bookings store `contactEmail` the same way.
 */
export function normaliseGuestAddress(value: string): string {
  return value.trim().toLowerCase();
}

export function guestDataIdentifier(address: string): string {
  return `${GUEST_DATA_PREFIX}${normaliseGuestAddress(address)}`;
}

/** The attendee key of a registration made without an account with this address. */
export function guestAttendeeKey(address: string): string {
  return `guest:${normaliseGuestAddress(address)}`;
}

/** Hex SHA-256 of a raw link token, as stored in `VerificationToken.token`. */
export function hashGuestDataToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

/** A fresh link token (256 random bits) and the digest to store. Never store or log `raw`. */
export function generateGuestDataToken(): { raw: string; hash: string } {
  const raw = crypto.randomBytes(TOKEN_BYTES).toString("base64url");
  return { raw, hash: hashGuestDataToken(raw) };
}

/** Shape check before any lookup, so malformed values never reach the database. */
export function isGuestDataTokenShape(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

/** Site-relative page the link opens. */
export function guestDataPath(rawToken: string): string {
  return `/my-data/${encodeURIComponent(rawToken)}`;
}

/** The uniform answer to every valid request, whether or not the address has registrations. */
export const GUEST_DATA_REQUEST_REPLY =
  "If there are registrations made with that address, we’ve sent it a link to them. The link works for one hour. Check your spam folder if it doesn’t arrive in a few minutes.";

/** One answer for every link that does not work: unknown, expired or malformed. */
export const GUEST_DATA_LINK_INVALID = "This link has expired or doesn’t work. Ask for a new one at /my-data.";

export type GuestRegistrationFacts = {
  status: RsvpStatus;
  checkedInAt: Date | null;
  isCrew: boolean;
  /** A sponsor staff pass (`RSVP.sponsorId`): issued by the sponsor, like a crew place. */
  sponsorStaff?: boolean;
  /** A speaker ticket (`RSVP.speakerId`): issued through the speaker portal, like a crew place. */
  speakerTicket?: boolean;
  /** The event (or series date) end. */
  endsAt: Date;
};

/**
 * What the person may do with one of their registrations.
 *
 * - `cancel`: an upcoming registration not yet checked in, not declined by
 *   the organiser and not a crew place. Cancelling deletes it, like the
 *   ticket page's Cancel (lib/core/rsvpCancel.ts).
 * - `remove`: the event has ended. The registration stays for the event's
 *   numbers and the person is anonymised through the personal data registry.
 * - otherwise a reason the page explains: a crew place or declined
 *   registration is the organiser's to change, a sponsor staff pass is the
 *   sponsor's (or the organiser's), a speaker ticket the organiser's, and a
 *   checked-in registration can have
 *   its details removed once the event ends.
 */
export type GuestRegistrationAction = "cancel" | "remove" | "crew" | "staff_pass" | "speaker_ticket" | "declined" | "checked_in";

export function guestRegistrationAction(facts: GuestRegistrationFacts, now: Date): GuestRegistrationAction {
  if (facts.endsAt.getTime() <= now.getTime()) return "remove";
  if (facts.isCrew) return "crew";
  if (facts.sponsorStaff) return "staff_pass";
  if (facts.speakerTicket) return "speaker_ticket";
  if (facts.status === RsvpStatus.REJECTED) return "declined";
  if (facts.checkedInAt) return "checked_in";
  return "cancel";
}

/** An event-group booking: cancel its registrations while the group runs, remove details once it has ended. */
export type GuestBookingAction = "cancel" | "remove";

export function guestBookingAction(groupEndsAt: Date, now: Date): GuestBookingAction {
  return groupEndsAt.getTime() <= now.getTime() ? "remove" : "cancel";
}
