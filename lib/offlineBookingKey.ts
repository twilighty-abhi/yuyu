import crypto from "node:crypto";

/**
 * The offline roster's booking key (docs/EVENT_GROUPS.md, "Check in a whole
 * booking"): one opaque value per booking, the same for everyone in it, so
 * the offline desk can list the others in a booking and queue "Check in all"
 * as separate check-ins. It is a hash of the booking id with the event id, so
 * it is not the booking id, it is different at every event (two rosters
 * can't be joined on it), and it says nothing a roster row doesn't already.
 */
export function offlineBookingKey(eventId: string, bookingId: string): string {
  return crypto.createHash("sha256").update(`yuyu-offline-booking-v1\0${eventId}\0${bookingId}`, "utf8").digest("base64url").slice(0, 22);
}
