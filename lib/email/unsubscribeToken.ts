import "server-only";

import crypto from "crypto";
import { z } from "@/lib/zod";
import { ORGANISATION_WIDE_CATEGORIES, type OptOutCategory } from "@/lib/email/categories";
import { emailSubkey, isEmailKeyShape } from "@/lib/email/emailKey";

/*
 * Unsubscribe tokens (docs/EMAIL_PREFERENCES.md). Every non-essential email
 * carries one in its List-Unsubscribe header and footer link. The token says
 * whose preference it changes and for what: the recipient's email key, the
 * organisation, the event (absent for organisation-wide mail) and the
 * category, plus when it was issued.
 *
 * - Authenticated encryption (AES-256-GCM under its own HKDF subkey of
 *   MFA_ENCRYPTION_KEY): a token cannot be forged or altered, and it reveals
 *   nothing, not even the ids, to whoever holds it.
 * - Versioned: "u1." names the format and key label, so a later format can
 *   be read alongside it.
 * - Never expires: unsubscribing must always work, however old the email.
 *   It only ever lets its holder change one address's preferences for one
 *   organisation, so its lifetime is not a risk worth an expiry.
 * - No row is stored per email: the token itself is the record.
 *
 * Tokens are bearer values: never log, audit or show them in errors.
 */

const TOKEN_VERSION = "u1";
const TOKEN_LABEL = "yuyu-email-unsubscribe-token-v1";
const ASSOCIATED_DATA = Buffer.from(`yuyu-unsubscribe-token:${TOKEN_VERSION}`, "utf8");
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** "u1." and 40 to 600 base64url characters; anything else is refused before decrypting. */
const TOKEN_SHAPE = /^u1\.[A-Za-z0-9_-]{40,600}$/;

const CATEGORY_CODES: Record<OptOutCategory, string> = { event_messages: "e", org_announcements: "o" };
const CATEGORY_BY_CODE = new Map(Object.entries(CATEGORY_CODES).map(([category, code]) => [code, category as OptOutCategory]));

const ID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

const payloadSchema = z
  .object({
    k: z.string().refine(isEmailKeyShape),
    o: ID,
    e: ID.optional(),
    c: z.string().max(2),
    t: z.number().int().nonnegative(),
  })
  .strict();

/** What an unsubscribe token lets its holder change. `eventId` null means the whole organisation. */
export type UnsubscribeScope = {
  emailKey: string;
  organisationId: string;
  eventId: string | null;
  category: OptOutCategory;
};

export type UnsubscribeTokenContent = UnsubscribeScope & { issuedAt: Date };

export function isUnsubscribeTokenShape(value: unknown): value is string {
  return typeof value === "string" && TOKEN_SHAPE.test(value);
}

/** A new token for this scope. Each call gives a different token (random IV); every one stays valid. */
export function createUnsubscribeToken(scope: UnsubscribeScope, now: Date = new Date()): string {
  if (!isEmailKeyShape(scope.emailKey)) throw new Error("Invalid email key.");
  const organisationWide = ORGANISATION_WIDE_CATEGORIES.includes(scope.category);
  const payload = {
    k: scope.emailKey,
    o: scope.organisationId,
    ...(scope.eventId && !organisationWide ? { e: scope.eventId } : {}),
    c: CATEGORY_CODES[scope.category],
    t: Math.floor(now.getTime() / 1000),
  };
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", emailSubkey(TOKEN_LABEL), iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(ASSOCIATED_DATA);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return `${TOKEN_VERSION}.${Buffer.concat([iv, encrypted, cipher.getAuthTag()]).toString("base64url")}`;
}

/**
 * The token's content, or null for anything that is not a token this
 * instance issued (wrong shape, altered, made with another key, unknown
 * category). Never throws for a bad token; a missing or malformed
 * MFA_ENCRYPTION_KEY is a configuration error and does throw.
 */
export function readUnsubscribeToken(token: unknown): UnsubscribeTokenContent | null {
  if (!isUnsubscribeTokenShape(token)) return null;
  const key = emailSubkey(TOKEN_LABEL);
  const encoded = token.slice(TOKEN_VERSION.length + 1);
  const bytes = Buffer.from(encoded, "base64url");
  // Only the canonical spelling: the last character's unused bits would
  // otherwise let several strings decode to the same token.
  if (bytes.length <= IV_BYTES + TAG_BYTES || bytes.toString("base64url") !== encoded) return null;
  let plain: string;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, bytes.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(ASSOCIATED_DATA);
    decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
    plain = Buffer.concat([decipher.update(bytes.subarray(IV_BYTES, bytes.length - TAG_BYTES)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
  let json: unknown;
  try {
    json = JSON.parse(plain);
  } catch {
    return null;
  }
  const parsed = payloadSchema.safeParse(json);
  if (!parsed.success) return null;
  const category = CATEGORY_BY_CODE.get(parsed.data.c);
  if (!category) return null;
  if (parsed.data.e && ORGANISATION_WIDE_CATEGORIES.includes(category)) return null;
  return {
    emailKey: parsed.data.k,
    organisationId: parsed.data.o,
    eventId: parsed.data.e ?? null,
    category,
    issuedAt: new Date(parsed.data.t * 1000),
  };
}
