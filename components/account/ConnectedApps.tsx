"use client";

import { AccountCard } from "@/components/account/AccountCard";
import { HelpLink } from "@/components/help/HelpLink";
import { ConnectionList, type ConnectionRow } from "@/components/mcp/ConnectionList";
import { revokeOwnMcpConnectionAction } from "@/app/actions/mcp-oauth";

/**
 * Account → Connected apps (docs/MCP.md): AI assistants the signed-in person
 * connected through OAuth, each to one organisation, and disconnecting them.
 */
export function ConnectedApps({ rows }: { rows: ConnectionRow[] }) {
  return (
    <AccountCard
      id="connected-apps"
      title="Connected apps"
      description="AI assistants you allowed to read an organisation's data as you. Each one acts with your current role in that organisation and stops if you leave it."
      action={<HelpLink article="account/connected-apps" />}
    >
      <ConnectionList
        rows={rows}
        emptyText="You haven't connected any AI assistants."
        revokeLabel="Disconnect"
        confirmMessage="The assistant stops working at once. To use it again, connect it again from the assistant."
        onRevoke={(id) => revokeOwnMcpConnectionAction(id)}
      />
    </AccountCard>
  );
}
