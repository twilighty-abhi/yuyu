import type { Metadata } from "next";
import { requireAuth } from "@/lib/permissions";
import { listOwnMcpConnections } from "@/lib/core/mcpConnections";
import { ConnectedApps } from "@/components/account/ConnectedApps";

export const metadata: Metadata = { title: "Connected apps" };

/**
 * Account → Connected apps (docs/MCP.md): the signed-in person's own AI
 * assistant connections. Names, organisations, scopes and dates only reach
 * the browser, never a token or its digest.
 */
export default async function ConnectedAppsPage() {
  const session = await requireAuth();
  const connections = await listOwnMcpConnections(session.user.id);
  return (
    <ConnectedApps
      rows={connections.map((connection) => ({
        id: connection.id,
        title: connection.clientName,
        subtitle: connection.organisation.name,
        scopes: connection.scopes,
        connectedAt: connection.connectedAt.toISOString(),
        lastUsedAt: connection.lastUsedAt?.toISOString() ?? null,
      }))}
    />
  );
}
