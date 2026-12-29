import "server-only";

import crypto from "node:crypto";
import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/audit";
import { recordRateLimitHit } from "@/lib/rateLimit";
import { hashApiSecret, parseApiCredential } from "@/lib/api/v1/credentialSecret";

export { generateApiCredential, hashApiSecret, parseApiCredential } from "@/lib/api/v1/credentialSecret";

export type ApiAuthContext = {
  apiClientId: string;
  credentialId: string;
  organisationId: string;
  scopes: ReadonlySet<string>;
  lastUsedAt: Date | null;
};

export async function authenticateApiCredential(
  authorization: string | null,
): Promise<ApiAuthContext | null> {
  const parsed = parseApiCredential(authorization);
  if (!parsed) return null;

  const presentedHash = hashApiSecret(parsed.secret);
  const credential = await prisma.apiCredential.findUnique({
    where: { id: parsed.credentialId },
    select: {
      id: true,
      secretHash: true,
      revokedAt: true,
      expiresAt: true,
      lastUsedAt: true,
      apiClient: {
        select: {
          id: true,
          organisationId: true,
          status: true,
          scopes: { select: { scope: true } },
        },
      },
    },
  });

  if (!credential) return null;
  if (credential.secretHash.length !== presentedHash.length || !crypto.timingSafeEqual(credential.secretHash, presentedHash)) {
    await noteWrongApiSecret(credential.id, credential.apiClient.id, credential.apiClient.organisationId);
    return null;
  }
  const now = new Date();
  if (credential.revokedAt || (credential.expiresAt && credential.expiresAt <= now)) return null;
  if (credential.apiClient.status !== "ACTIVE") return null;

  return {
    apiClientId: credential.apiClient.id,
    credentialId: credential.id,
    organisationId: credential.apiClient.organisationId,
    scopes: new Set(credential.apiClient.scopes.map(({ scope }) => scope)),
    lastUsedAt: credential.lastUsedAt,
  };
}

/**
 * A well-formed credential whose id exists was presented with the wrong
 * secret: whoever sent it knows the id but not the secret (a leaked or
 * mistyped token). Each one counts against the credential's
 * `apiCredentialFailure` bucket, and the first in each window is audited as
 * `API_CREDENTIAL_AUTH_FAILED` for the organisation (ids only, never the
 * presented value or the caller's address). The right secret is never
 * refused because of this count: the id travels inside the token, so a
 * lockout would let anyone holding an old or partial token shut a working
 * client out, and a 256-bit secret cannot be guessed. Malformed tokens and
 * unknown ids never get here, so they add no database work. Best effort.
 */
async function noteWrongApiSecret(credentialId: string, apiClientId: string, organisationId: string) {
  try {
    const hit = await recordRateLimitHit("apiCredentialFailure", credentialId);
    if (hit?.count !== 1) return;
    await recordAuditEvent({
      action: "API_CREDENTIAL_AUTH_FAILED",
      organisationId,
      targetType: "ApiCredential",
      targetId: credentialId,
      metadata: { apiClientId },
    });
  } catch {
    console.warn("[api] Could not record a failed credential check");
  }
}

export async function touchApiCredential(credentialId: string, previous: Date | null) {
  const staleBefore = new Date(Date.now() - 60 * 60_000);
  if (previous && previous > staleBefore) return;
  await prisma.apiCredential.updateMany({
    where: {
      id: credentialId,
      revokedAt: null,
      OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: staleBefore } }],
    },
    data: { lastUsedAt: new Date() },
  });
}
