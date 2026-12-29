import "server-only";
import crypto from "node:crypto";
import { SCAN_CODE_PREFIX } from "@/lib/passPaths";

/**
 * Event-group pass secrets (docs/EVENT_GROUPS.md, "Why there are three
 * separate secrets"). Each is random and independent of the others:
 *
 * - `scanCode` is the only thing in the QR. It is photographed and shown to
 *   strangers, so it opens and changes nothing: only authorised check-in
 *   staff can act on it. A short prefix plus 160 random bits.
 * - `viewToken` opens one pass read-only at /pass/{viewToken}. 256 bits,
 *   stored as-is so the contact's emails can always link to it.
 * - The manage token opens /pass/manage/{token}, which adds and cancels events
 *   for everyone in the booking. 256 bits, emailed once and stored only as its
 *   SHA-256 digest; a lost one is reissued, never recovered.
 *
 * None of these may be logged, audited, sent to analytics or webhooks.
 */
const SCAN_CODE_BYTES = 20;
const TOKEN_BYTES = 32;

export function generateScanCode(): string {
  return `${SCAN_CODE_PREFIX}${crypto.randomBytes(SCAN_CODE_BYTES).toString("base64url")}`;
}

export function generateViewToken(): string {
  return crypto.randomBytes(TOKEN_BYTES).toString("base64url");
}

/** Hex SHA-256 of a raw manage token, as stored in `PassBooking.manageTokenHash`. */
export function hashPassManageToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

/**
 * A reissued manage link (a lost-pass request or a repeat registration) is
 * kept pending beside the booking's current one, as a `VerificationToken`
 * row with this identifier and the new link's digest, instead of replacing
 * it: whoever asks for a new link (anyone who knows the address) never
 * breaks the link the contact already has. Opening a pending link only reads;
 * the first change made through it makes it the booking's link and retires
 * the old one and every other pending link (lib/core/groupPasses.ts).
 */
export const PENDING_PASS_MANAGE_PREFIX = "pass-manage:";

export function pendingPassManageIdentifier(bookingId: string): string {
  return `${PENDING_PASS_MANAGE_PREFIX}${bookingId}`;
}

/** How long a reissued link stays usable before the first change made through it. */
export const PENDING_PASS_MANAGE_TTL_MS = 30 * 24 * 60 * 60_000;

/** At most this many reissued links wait per booking; older ones are dropped. */
export const PENDING_PASS_MANAGE_KEPT = 5;

/** A fresh manage token and the digest to persist. Never store `raw`. */
export function generatePassManageToken(): { raw: string; hash: string } {
  const raw = crypto.randomBytes(TOKEN_BYTES).toString("base64url");
  return { raw, hash: hashPassManageToken(raw) };
}

// Shape checks and paths are pure and safe for client code; they live in
// lib/passPaths.ts so importing them never pulls node:crypto into a bundle.
export { SCAN_CODE_PREFIX, TICKET_SCAN_CODE_PREFIX, groupPagePath, isPassScanCodeShape, isPassTokenShape, isScanCodeShape, isTicketScanCodeShape, passManagePath, passPrintPath, passViewPath } from "@/lib/passPaths";
