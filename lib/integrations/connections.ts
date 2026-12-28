import "server-only";

import { IntegrationConnectionStatus, type IntegrationProvider } from "@prisma/client";
import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/audit";
import { credentialsExpiry, encryptIntegrationCredentials, type IntegrationCredentials } from "@/lib/integrations/credentials";
import { MAX_INTEGRATION_CONNECTIONS_PER_ORGANISATION } from "@/lib/integrations/providers";
import { memberStillHolds } from "@/lib/memberInviteCleanup";

/*
 * Saving a connection after a provider's sign-in (docs/INTEGRATIONS.md,
 * "Writing a provider adapter"). The provider pull requests call this from
 * their OAuth callback or token form only after checking, themselves, that
 * the signed-in member holds `integrations.manage` in this organisation and
 * signed in recently, and that the OAuth `state` matches. The credentials
 * are encrypted here and never returned.
 *
 * The permission is read once more inside the transaction, under the
 * member's row lock: a connection belongs to the member who made it and is
 * disconnected when they lose `integrations.manage`
 * (lib/core/memberAccessCleanup.ts), so one saved while they are being
 * removed or demoted must not slip past that. A member who no longer holds
 * it gets the same answer as an unknown connection ("not-found").
 */

const LABEL_MAX = 200;
const SCOPE_MAX = 200;

export type SaveConnectionInput = {
  organisationId: string;
  provider: IntegrationProvider;
  accountLabel: string;
  credentials: IntegrationCredentials;
  scopes: readonly string[];
  connectedByUserId: string;
  /** Reconnect: replace this connection's credentials instead of adding one. */
  replaceConnectionId?: string;
};

export type SaveConnectionResult = { ok: true; connectionId: string; reconnected: boolean } | { ok: false; error: "limit" | "not-found" };

function cleanLabel(value: string) {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, LABEL_MAX);
}

export async function saveIntegrationConnection(input: SaveConnectionInput): Promise<SaveConnectionResult> {
  const credentialsEncrypted = encryptIntegrationCredentials(input.organisationId, input.credentials);
  const scopes = [...new Set(input.scopes.map((scope) => scope.trim()).filter((scope) => scope.length > 0 && scope.length <= SCOPE_MAX))].slice(0, 20);
  const data = {
    accountLabel: cleanLabel(input.accountLabel),
    credentialsEncrypted,
    credentialsExpireAt: credentialsExpiry(input.credentials),
    scopes,
    status: IntegrationConnectionStatus.ACTIVE,
    lastError: null,
    backoffUntil: null,
    refreshingUntil: null,
  };
  return prisma.$transaction(async (tx): Promise<SaveConnectionResult> => {
    // The member's row lock first, then the organisation's: the order removal and role changes use.
    if (!(await memberStillHolds(tx, input.connectedByUserId, input.organisationId, "integrations.manage"))) return { ok: false, error: "not-found" };
    // Serialise per organisation so the connection cap holds under races.
    await tx.$queryRaw`SELECT "id" FROM "Organisation" WHERE "id" = ${input.organisationId} FOR UPDATE`;
    let connectionId: string;
    let reconnected = false;
    if (input.replaceConnectionId) {
      const updated = await tx.integrationConnection.updateMany({
        where: { id: input.replaceConnectionId, organisationId: input.organisationId, provider: input.provider },
        data: { ...data, connectedByUserId: input.connectedByUserId },
      });
      if (updated.count !== 1) return { ok: false, error: "not-found" };
      connectionId = input.replaceConnectionId;
      reconnected = true;
    } else {
      const count = await tx.integrationConnection.count({ where: { organisationId: input.organisationId } });
      if (count >= MAX_INTEGRATION_CONNECTIONS_PER_ORGANISATION) return { ok: false, error: "limit" };
      const created = await tx.integrationConnection.create({
        data: { ...data, organisationId: input.organisationId, provider: input.provider, connectedByUserId: input.connectedByUserId },
        select: { id: true },
      });
      connectionId = created.id;
    }
    await recordAuditEvent({
      action: reconnected ? "INTEGRATION_RECONNECTED" : "INTEGRATION_CONNECTED",
      actorUserId: input.connectedByUserId,
      organisationId: input.organisationId,
      targetType: "IntegrationConnection",
      targetId: connectionId,
      // The provider and scope names only: never a token or the account label.
      metadata: { provider: input.provider, scopes: scopes.join(" ").slice(0, 500) },
      client: tx,
    });
    return { ok: true, connectionId, reconnected };
  });
}
