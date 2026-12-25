import "server-only";
import crypto from "node:crypto";

/*
 * Personal calendar feed tokens (docs/FEATURES.md, "Calendar feeds";
 * docs/SECURITY.md). 32 random bytes (256 bits), base64url, shown to their
 * owner once and stored only as the hex SHA-256 digest in
 * `PersonalCalendarFeed.tokenHash`. A lost link is replaced, never recovered.
 * Never log, audit, put in webhooks or show a token in an error.
 */
const TOKEN_BYTES = 32;

export function hashPersonalFeedToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

/** A fresh token and the digest to persist. Never store `raw`. */
export function generatePersonalFeedToken(): { raw: string; hash: string } {
  const raw = crypto.randomBytes(TOKEN_BYTES).toString("base64url");
  return { raw, hash: hashPersonalFeedToken(raw) };
}
