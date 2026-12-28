import "server-only";

import type { IntegrationProvider, Prisma } from "@prisma/client";
import { recordAuditEvent } from "@/lib/audit";
import { integrationAdapterFor } from "@/lib/integrations/adapters";
import { decryptIntegrationCredentials } from "@/lib/integrations/credentials";
import { connectionQuotaKey } from "@/lib/integrations/quota";

/*
 * The one way a connection ends (docs/INTEGRATIONS.md, "Disconnect"): the
 * stored credentials are deleted with every sync of the connection.
 *
 * An admin's Disconnect first asks the provider to revoke the grant and
 * reports the answer. A connection that ends because the member who made it
 * lost `integrations.manage` (lib/core/memberAccessCleanup.ts) is only
 * deleted, inside the membership transaction: the provider is not asked,
 * because a provider may revoke per outside account rather than per
 * connection (Google does), and that would also end the same person's
 * connection in another organisation. Deleting the credentials is what
 * stops Yuyu acting as that account here.
 */

const REVOKE_TIMEOUT_MS = 10_000;

/**
 * Deleting a connection cascades to its syncs and to one `IntegrationSyncRow`
 * per registration per sync, which for large events can outlast Prisma's
 * default 5-second interactive transaction.
 */
export const INTEGRATION_DISCONNECT_TRANSACTION = { timeout: 60_000, maxWait: 10_000 } as const;

/** Ask the provider to revoke the grant, within 10 s. Never throws; false when it could not be confirmed. */
export async function revokeIntegrationGrant(revocation: { organisationId: string; provider: IntegrationProvider; credentialsEncrypted: string }): Promise<boolean> {
  const adapter = integrationAdapterFor(revocation.provider);
  if (!adapter) return false;
  try {
    const credentials = decryptIntegrationCredentials(revocation.organisationId, revocation.credentialsEncrypted);
    await adapter.revoke({ credentials, signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS) });
    return true;
  } catch {
    // Category only: the reason can hold provider text.
    console.warn("[integrations] could not revoke a grant at the provider while disconnecting");
    return false;
  }
}

/**
 * Delete one connection of this organisation with its syncs and quota
 * window, and audit it. Returns false when it is already gone. `metadata`
 * never holds a token or the account label.
 */
export async function deleteIntegrationConnection(
  tx: Prisma.TransactionClient,
  input: {
    organisationId: string;
    connection: { id: string; provider: IntegrationProvider; syncCount: number };
    actorUserId: string | null;
    metadata: Record<string, string | number | boolean | null>;
  },
): Promise<boolean> {
  const result = await tx.integrationConnection.deleteMany({ where: { id: input.connection.id, organisationId: input.organisationId } });
  if (result.count !== 1) return false;
  await tx.integrationQuotaWindow.deleteMany({ where: { key: connectionQuotaKey(input.connection.id) } });
  await recordAuditEvent({
    action: "INTEGRATION_DISCONNECTED",
    actorUserId: input.actorUserId,
    organisationId: input.organisationId,
    targetType: "IntegrationConnection",
    targetId: input.connection.id,
    metadata: { provider: input.connection.provider, syncCount: input.connection.syncCount, ...input.metadata },
    client: tx,
  });
  return true;
}
