"use client";

import { ConnectionList, type ConnectionRow } from "@/components/mcp/ConnectionList";
import { revokeOrganisationMcpConnectionAction } from "@/app/actions/mcp-oauth";

/**
 * Settings → AI assistants (MCP) → Connected members (docs/MCP.md): members
 * who connected an assistant to this organisation through OAuth, and
 * disconnecting them (owners, `mcp.manage`; the server checks).
 */
export function McpConnectedMembers({ organisationSlug, rows }: { organisationSlug: string; rows: ConnectionRow[] }) {
  return (
    <section aria-labelledby="mcp-connections-title" className="flex flex-col gap-4 rounded-2xl border border-line bg-canvas p-5 sm:p-6">
      <div className="min-w-0">
        <h2 id="mcp-connections-title" className="text-h4 text-ink">Connected members</h2>
        <p className="mt-0.5 text-body-ui text-ink-muted">
          Members who connected an assistant by signing in (OAuth). Each assistant reads only what its member&apos;s role allows and what you allow above, and stops if the member leaves. Assistants that use an API credential are managed on API access.
        </p>
      </div>
      <ConnectionList
        rows={rows}
        emptyText="No member has connected an assistant yet."
        revokeLabel="Disconnect"
        confirmMessage="The member's assistant stops working at once. They can connect it again while AI assistants are on."
        onRevoke={(grantId) => revokeOrganisationMcpConnectionAction({ organisationSlug, grantId })}
      />
    </section>
  );
}
