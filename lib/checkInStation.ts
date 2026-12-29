import "server-only";

import crypto from "crypto";
import bcrypt from "bcryptjs";
import { formatGcmValue, gcmDecrypt, gcmEncrypt, parseGcmValue } from "@/lib/aesGcm";

import { readSignedStationProof, signStationProofPayload, stationRateLimitKey, type StationProofPayload } from "@/lib/stationProofSignature";

// v2 intentionally avoids browsers retaining the old page-scoped v1 cookie,
// which could not be sent to the station API endpoint.
export { CHECK_IN_STATION_COOKIE } from "@/lib/stationProofSignature";
/**
 * How long one PIN entry keeps a device unlocked. The station has no opening
 * hours: it works whenever the organiser has a PIN set, before and during the
 * event and for a week afterwards (see `isStationExpired`), and a new PIN or
 * turning the station off locks every device at once (the proof is bound to
 * the PIN version). The limit only means a forgotten device asks again.
 */
export const CHECK_IN_STATION_SESSION_MS = 24 * 60 * 60 * 1000;

/**
 * The door station switches itself off this long after the event ends, so a
 * forgotten PIN does not keep a public check-in page open for good. Derived,
 * never written: moving the event's end date later turns it back on.
 */
export const STATION_AUTO_OFF_AFTER_END_MS = 7 * 24 * 60 * 60 * 1000;

/** The moment the door station turns itself off: 7 days after the event ends. */
export function stationAutoOffAt(event: { endDateTime: Date }): Date {
  return new Date(event.endDateTime.getTime() + STATION_AUTO_OFF_AFTER_END_MS);
}

/**
 * Whether the door station is off because the event ended more than 7 days
 * ago. An expired station answers exactly like a turned-off one: the page is
 * an unknown page, unlock is refused, and existing proofs stop working.
 */
export function isStationExpired(event: { endDateTime: Date }, now: Date | number = Date.now()): boolean {
  return new Date(now).getTime() > stationAutoOffAt(event).getTime();
}

/**
 * How long the door station can take back a check-in it made itself
 * (`UndoParams.stationSince` in lib/checkInMutations.ts). Anything older, or
 * made at a desk, in the app or offline, is undone by signed-in staff.
 */
export const STATION_UNDO_WINDOW_MS = 10 * 60 * 1000;

/** The start of that window: check-ins a station made at or after it can be undone there. */
export function stationUndoSince(now = Date.now()): Date {
  return new Date(now - STATION_UNDO_WINDOW_MS);
}

/** The station's answer to an undo outside that rule. */
export const STATION_UNDO_REFUSED = "The door station can only undo check-ins it made in the last 10 minutes. Ask an organiser to undo this one at the check-in desk.";

/** Why an admin cannot turn the station on or give it a new PIN after the cutoff. */
export const STATION_EXPIRED_MESSAGE = "The door station turned off automatically 7 days after the event ended, so it can't be turned on again. Move the event's end date later to use it again.";


function rootEncryptionKey() {
  const raw = process.env.MFA_ENCRYPTION_KEY ?? "";
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32 || key.toString("base64").replace(/=+$/, "") !== raw.replace(/=+$/, "")) {
    throw new Error("MFA_ENCRYPTION_KEY must be valid base64 for a 32-byte key.");
  }
  return key;
}

function encryptionKey() {
  return Buffer.from(crypto.hkdfSync(
    "sha256",
    rootEncryptionKey(),
    Buffer.alloc(0),
    "yuyu-check-in-station-pin-v2",
    32,
  ));
}


/**
 * How long after its proof stopped working a device still counts as one
 * that unlocked this station before, for the wrong-PIN limits only
 * (`earlierStationUnlockKey`). The cookie is kept this much longer than the
 * proof so the browser still sends it.
 */
export const STATION_DEVICE_REMEMBERED_MS = 30 * 24 * 60 * 60 * 1000;

/** When a proof created at `now` stops working. */
export function stationProofExpiresAt(now = Date.now()) {
  return new Date(now + CHECK_IN_STATION_SESSION_MS);
}

/** The station cookie's expiry: the proof's, plus `STATION_DEVICE_REMEMBERED_MS`. */
export function stationProofCookieExpiresAt(now = Date.now()) {
  return new Date(now + CHECK_IN_STATION_SESSION_MS + STATION_DEVICE_REMEMBERED_MS);
}

/**
 * The rate-limit key of a device that unlocked this event's station with
 * its current PIN before: a correctly signed proof for the same event and
 * PIN version, in date or expired up to `STATION_DEVICE_REMEMBERED_MS` ago.
 * Null otherwise. It only chooses which wrong-PIN allowance an unlock
 * attempt uses (app/api/check-in/station/route.ts), so strangers who send
 * wrong PINs cannot lock out door staff whose devices opened the station
 * before; it never grants access, and the PIN is still required. A new PIN
 * (a new version) forgets every device.
 */
export function earlierStationUnlockKey(value: string | undefined, eventId: string, version: number, now = Date.now()): string | null {
  const signed = readSignedStationProof(value, now - STATION_DEVICE_REMEMBERED_MS);
  if (!signed) return null;
  if (signed.proof.eventId !== eventId || signed.proof.version !== version) return null;
  // Never trust a proof dated further ahead than one session.
  if (signed.proof.expiresAt > now + CHECK_IN_STATION_SESSION_MS) return null;
  return stationRateLimitKey(signed);
}

export function createCheckInStationProof(eventId: string, version: number, now = Date.now()) {
  const expiresAt = stationProofExpiresAt(now).getTime();
  // `device` is random per unlock: each unlocked device gets its own check-in
  // rate-limit bucket instead of sharing the venue's IP (docs/SECURITY.md).
  const device = crypto.randomBytes(12).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ eventId, version, expiresAt, device } satisfies StationProofPayload)).toString("base64url");
  return `${payload}.${signStationProofPayload(payload)}`;
}

export function hasValidCheckInStationProof(value: string | undefined, eventId: string, version: number, now = Date.now()) {
  if (!value) return false;
  // A short AUTH_SECRET is a configuration error, not an invalid proof.
  signStationProofPayload("");
  const signed = readSignedStationProof(value, now);
  if (!signed) return false;
  return signed.proof.eventId === eventId
    && signed.proof.version === version
    // A proof never outlives one session, even if the signing rules change.
    && signed.proof.expiresAt <= now + CHECK_IN_STATION_SESSION_MS;
}

export function createStationPin() {
  return String(crypto.randomInt(0, 100_000_000)).padStart(8, "0");
}

export async function hashStationPin(pin: string) {
  return bcrypt.hash(pin, 12);
}

/** A fixed, non-secret bcrypt hash (cost 12, like real PIN hashes) for stations without a PIN. */
const NO_STATION_PIN_HASH = "$2b$12$R9h/cIPz0gi.URNNX3kh2OPST9/PgBkqquzi.Ss7KIUgO2t0jWMUW";

/**
 * Always performs one bcrypt comparison, also when there is no station, so
 * the time an unlock attempt takes does not show whether a station is on.
 */
export async function verifyStationPin(pin: string, hash: string | null) {
  const matches = await bcrypt.compare(pin, hash ?? NO_STATION_PIN_HASH);
  return Boolean(hash) && matches;
}

function stationPinAssociatedData(eventId: string) {
  return `yuyu-check-in-station-pin:v3:${eventId}`;
}

/**
 * Encrypt separately from MFA values; only organisation admins may decrypt
 * it. "v3" binds the ciphertext to its event (associated data), so a PIN
 * ciphertext copied onto another event does not decrypt there.
 */
export function encryptStationPin(pin: string, eventId: string) {
  return formatGcmValue("v3", gcmEncrypt(encryptionKey(), pin, stationPinAssociatedData(eventId)));
}

export function decryptStationPin(value: string, eventId: string) {
  const parsed = parseGcmValue(value);
  if (!parsed || !["v1", "v2", "v3"].includes(parsed.version)) throw new Error("Invalid encrypted check-in station PIN.");
  // v1 used the root key directly and v2 the subkey without binding. Retain
  // read compatibility so existing stations can be revealed and then
  // naturally upgraded to v3 on their next rotation.
  const key = parsed.version === "v1" ? rootEncryptionKey() : encryptionKey();
  return gcmDecrypt(key, parsed.parts, parsed.version === "v3" ? stationPinAssociatedData(eventId) : undefined).toString("utf8");
}
