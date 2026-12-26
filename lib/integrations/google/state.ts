import "server-only";

import crypto from "node:crypto";
import { z } from "@/lib/zod";

/*
 * The short-lived OAuth state of a Google Sheets connection
 * (docs/INTEGRATIONS.md, "Google Sheets"). The start route puts a random
 * `state` (256 bits) in Google's URL and keeps, in an HttpOnly cookie scoped
 * to the Google Sheets routes, an AES-256-GCM sealed record of that state, the
 * PKCE verifier, the member, the organisation, the connection being replaced
 * and when it was issued. The callback accepts Google's answer only for the
 * same browser, the same signed-in member and the same state within ten
 * minutes; the cookie is cleared on every callback, so it works once.
 *
 * Sealed under a key derived from MFA_ENCRYPTION_KEY with its own HKDF label,
 * so it is never interchangeable with stored credentials or other ciphertext.
 */

export const GOOGLE_SHEETS_STATE_COOKIE = "yuyu-gsheets-oauth";
export const GOOGLE_SHEETS_STATE_COOKIE_PATH = "/api/integrations/google-sheets";
export const GOOGLE_SHEETS_STATE_MAX_AGE_SECONDS = 600;

const recordSchema = z
  .object({
    v: z.literal(1),
    state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    verifier: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    userId: z.string().min(1).max(128),
    organisationId: z.string().min(1).max(128),
    reconnectId: z.string().min(1).max(128).nullable(),
    issuedAt: z.number().int().nonnegative(),
  })
  .strict();

export type GoogleSheetsOAuthState = z.infer<typeof recordSchema>;

function key() {
  const raw = process.env.MFA_ENCRYPTION_KEY ?? "";
  const material = Buffer.from(raw, "base64");
  if (material.length !== 32 || material.toString("base64").replace(/=+$/, "") !== raw.replace(/=+$/, "")) {
    throw new Error("MFA_ENCRYPTION_KEY must be valid base64 for a 32-byte key.");
  }
  return Buffer.from(crypto.hkdfSync("sha256", material, Buffer.alloc(0), "yuyu-google-sheets-oauth-state-v1", 32));
}

/** A fresh random state value for Google's URL. */
export function newOAuthState() {
  return crypto.randomBytes(32).toString("base64url");
}

export function sealOAuthState(record: GoogleSheetsOAuthState): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(recordSchema.parse(record)), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), encrypted.toString("base64url")].join(".");
}

/** The sealed record, or null when the cookie is missing, altered or unreadable. */
export function openOAuthState(value: string | undefined | null): GoogleSheetsOAuthState | null {
  if (!value || value.length > 2048) return null;
  const [version, iv, tag, encrypted, ...rest] = value.split(".");
  if (version !== "v1" || !iv || !tag || !encrypted || rest.length > 0) return null;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    const plain = Buffer.concat([decipher.update(Buffer.from(encrypted, "base64url")), decipher.final()]).toString("utf8");
    const parsed = recordSchema.safeParse(JSON.parse(plain));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Constant-time comparison of the state Google sent back with the sealed one. */
export function stateMatches(expected: string, received: string | null | undefined) {
  if (typeof received !== "string" || received.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(received));
}

export function isStateFresh(record: GoogleSheetsOAuthState, now = Date.now()) {
  const age = now - record.issuedAt;
  return age >= 0 && age <= GOOGLE_SHEETS_STATE_MAX_AGE_SECONDS * 1000;
}
