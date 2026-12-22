import "server-only";
import crypto from "crypto";

/*
 * Organisation invite links (/join/org/:token) are single-use bearer
 * capabilities. Only the SHA-256 digest is stored (`OrganisationInvite.tokenHash`),
 * so a database or backup leak yields no usable invite; the raw token exists
 * only in the create action's response, shown once to the admin who made it.
 */
export function hashOrganisationInviteToken(token: string) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

/** 32 characters of base64url (192 bits), no padding. */
export function createOrganisationInviteToken() {
  return crypto.randomBytes(24).toString("base64url");
}
