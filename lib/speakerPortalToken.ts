import crypto from "node:crypto";
import { SPEAKER_PORTAL_TOKEN_BYTES } from "@/lib/speakerPortal";

/*
 * Speaker portal link tokens (docs/SPEAKER_PORTAL.md). The raw token is 256
 * random bits in base64url (43 characters), emailed once to the speaker; only
 * its SHA-256 digest is stored (`EventSpeaker.portalTokenHash`). Never log,
 * audit, webhook or show the raw value in an error.
 */

/** Hex SHA-256 of a raw portal token, as stored. */
export function hashSpeakerPortalToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

/** A fresh portal token and the digest to persist. */
export function generateSpeakerPortalToken(): { raw: string; hash: string } {
  const raw = crypto.randomBytes(SPEAKER_PORTAL_TOKEN_BYTES).toString("base64url");
  return { raw, hash: hashSpeakerPortalToken(raw) };
}
