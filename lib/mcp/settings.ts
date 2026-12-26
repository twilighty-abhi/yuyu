import "server-only";

import { prisma } from "@/lib/db";
import { allowedMcpToolGroups, type McpToolGroup } from "@/lib/mcp/tools";

/*
 * An organisation's AI assistants (MCP) settings (docs/MCP.md). Read from
 * the database on every MCP request, never cached, so turning MCP off or
 * removing a group refuses the next call at once.
 */

export type McpSettings = { enabled: boolean; toolGroups: McpToolGroup[] };

export const MCP_SETTINGS_OFF: McpSettings = Object.freeze({ enabled: false, toolGroups: [] }) as McpSettings;

/** The organisation's settings; no row means off with no groups. Unknown stored groups are dropped. */
export async function loadMcpSettings(organisationId: string): Promise<McpSettings> {
  const row = await prisma.organisationMcpSettings.findUnique({
    where: { organisationId },
    select: { enabled: true, toolGroups: true },
  });
  if (!row) return MCP_SETTINGS_OFF;
  return { enabled: row.enabled, toolGroups: allowedMcpToolGroups(row.toolGroups) };
}
