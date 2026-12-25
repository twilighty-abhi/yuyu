import crypto from "node:crypto";
import { SPONSOR_PORTAL_TOKEN_BYTES } from "@/lib/sponsorPortal";

/*
 * Sponsor portal link tokens (docs/SPONSOR_PORTAL.md). The raw token is 256
 * random bits in base64url (43 characters), emailed once to the contact; only
 * its SHA-256 digest is stored (`EventSponsorContact.portalTokenHash`). Never
 * log, audit, webhook or show the raw value in an error.
 */

/** Hex SHA-256 of a raw portal token, as stored. */
export function hashSponsorPortalToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

/** A fresh portal token and the digest to persist. */
export function generateSponsorPortalToken(): { raw: string; hash: string } {
  const raw = crypto.randomBytes(SPONSOR_PORTAL_TOKEN_BYTES).toString("base64url");
  return { raw, hash: hashSponsorPortalToken(raw) };
}
