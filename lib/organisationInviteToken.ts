import "server-only";
import crypto from "crypto";
import type { Prisma } from "@prisma/client";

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

/** Link tokens are base64url; anything else (including the placeholder) is refused before a lookup. */
const LINK_TOKEN_SHAPE = /^[A-Za-z0-9_-]{20,256}$/;

export function isOrganisationInviteTokenShape(token: string) {
  return LINK_TOKEN_SHAPE.test(token);
}

/**
 * Value for the legacy `OrganisationInvite.token` column, which stays NOT NULL
 * until a later release drops it (the previous release's client still reads
 * it). It contains ':' so it can never match a link token.
 */
export function organisationInviteTokenPlaceholder() {
  return `hashed:${crypto.randomUUID()}`;
}

type InviteLookupClient = Pick<Prisma.TransactionClient, "organisationInvite">;

/**
 * The invite a link token opens, by digest. Transitional fallback: during a
 * rolling deploy a previous-release replica can still store a raw token; such
 * a row is found by its raw value once, hashed and cleared on the spot, and
 * from then on works like every other link. Remove with the `token` column.
 */
export async function resolveOrganisationInviteId(client: InviteLookupClient, token: string): Promise<string | null> {
  if (!isOrganisationInviteTokenShape(token)) return null;
  const tokenHash = hashOrganisationInviteToken(token);
  const hashed = await client.organisationInvite.findUnique({ where: { tokenHash }, select: { id: true } });
  if (hashed) return hashed.id;
  const legacy = await client.organisationInvite.findFirst({ where: { token, tokenHash: null }, select: { id: true } });
  if (!legacy) return null;
  const cleared = await client.organisationInvite.updateMany({
    where: { id: legacy.id, tokenHash: null },
    data: { tokenHash, token: organisationInviteTokenPlaceholder() },
  });
  return cleared.count === 1 ? legacy.id : null;
}
