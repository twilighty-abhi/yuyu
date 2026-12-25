import "server-only";
import crypto from "node:crypto";

/**
 * Door registration link keys (`/{org}/{event}/door?k={key}`,
 * docs/FEATURES.md, "On-the-spot registration"). The raw key is 256 random
 * bits in base64url (43 characters), shown to the organiser once as a link
 * and QR code; only its SHA-256 digest is stored in
 * `EventDoorRegistration.keyHash`. Replacing the link makes the old QR stop
 * working; turning it off deletes the row. Never log, audit or put the raw
 * key in errors, analytics or webhooks.
 */
const DOOR_KEY_BYTES = 32;

/** Hex SHA-256 of a raw door key, as stored. */
export function hashDoorKey(rawKey: string): string {
  return crypto.createHash("sha256").update(rawKey, "utf8").digest("hex");
}

/** A fresh door key and the digest to persist. Never store `raw`. */
export function generateDoorKey(): { raw: string; hash: string } {
  const raw = crypto.randomBytes(DOOR_KEY_BYTES).toString("base64url");
  return { raw, hash: hashDoorKey(raw) };
}

/** Shape check before any lookup, so malformed values never reach the database. */
export function isDoorKeyShape(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

/** Site-relative door registration address for a raw key. */
export function doorRegistrationPath(orgSlug: string, eventSlug: string, rawKey: string): string {
  return `/${encodeURIComponent(orgSlug)}/${encodeURIComponent(eventSlug)}/door?k=${encodeURIComponent(rawKey)}`;
}

/** Random attendee key for a walk-in added without an email (`walkin:<128 bits>`); never shown. */
export function walkInAttendeeKey(): string {
  return `walkin:${crypto.randomBytes(16).toString("base64url")}`;
}
