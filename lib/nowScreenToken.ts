import "server-only";
import crypto from "node:crypto";

/**
 * Display links for the "Now and next" screen (`/display/{token}`,
 * docs/FEATURES.md). The raw token is 256 random bits in base64url
 * (43 characters), shown to the organiser once; only its SHA-256 digest is
 * stored in `EventNowScreen.displayTokenHash`. Creating a new link replaces
 * the old one, and revoking clears it. Never log, audit or put the raw value
 * in errors, analytics or webhooks.
 */
const DISPLAY_TOKEN_BYTES = 32;

/** Hex SHA-256 of a raw display token, as stored. */
export function hashDisplayToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

/** A fresh display token and the digest to persist. Never store `raw`. */
export function generateDisplayToken(): { raw: string; hash: string } {
  const raw = crypto.randomBytes(DISPLAY_TOKEN_BYTES).toString("base64url");
  return { raw, hash: hashDisplayToken(raw) };
}

/** Shape check before any lookup, so malformed values never reach the database. */
export function isDisplayTokenShape(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

/** Site-relative screen address for a raw token. */
export function displayPath(rawToken: string): string {
  return `/display/${encodeURIComponent(rawToken)}`;
}
