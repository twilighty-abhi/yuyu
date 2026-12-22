import crypto from "node:crypto";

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
 *   SHA-256 digest; a lost one is replaced, never recovered.
 *
 * None of these may be logged, audited, sent to analytics or webhooks.
 */
export const SCAN_CODE_PREFIX = "yyp_";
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

/** A fresh manage token and the digest to persist. Never store `raw`. */
export function generatePassManageToken(): { raw: string; hash: string } {
  const raw = crypto.randomBytes(TOKEN_BYTES).toString("base64url");
  return { raw, hash: hashPassManageToken(raw) };
}

/** Shape checks before any lookup, so malformed values never reach the database. */
export function isScanCodeShape(value: unknown): value is string {
  return typeof value === "string" && /^yyp_[A-Za-z0-9_-]{26,40}$/.test(value);
}

export function isPassTokenShape(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{40,64}$/.test(value);
}

export function passViewPath(viewToken: string): string {
  return `/pass/${encodeURIComponent(viewToken)}`;
}

export function passManagePath(rawManageToken: string): string {
  return `/pass/manage/${encodeURIComponent(rawManageToken)}`;
}

export function groupPagePath(orgSlug: string, groupSlug: string): string {
  return `/${encodeURIComponent(orgSlug)}/g/${encodeURIComponent(groupSlug)}`;
}
