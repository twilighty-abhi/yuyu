import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { prisma } from "@/lib/db";
import { requireOrgPermission } from "@/lib/permissions";
import { getRequestOrigin } from "@/lib/publicUrl";
import { PageHeader } from "@/components/ui/display";
import { HelpLink } from "@/components/help/HelpLink";
import { McpSettingsForm } from "@/components/mcp/McpSettingsForm";
import { McpSetupGuide } from "@/components/mcp/McpSetupGuide";
import { loadMcpSettings } from "@/lib/mcp/settings";
import { loadMcpUsage } from "@/lib/mcp/usage";
import { listOrganisationMcpConnections } from "@/lib/core/mcpConnections";
import { McpConnectedMembers } from "@/components/mcp/McpConnectedMembers";

export const metadata: Metadata = { title: "AI assistants (MCP)", description: "Let AI assistants read, and if you allow it change, your organisation's data through MCP." };

export default async function McpSettingsPage({ params }: { params: Promise<{ orgSlug: string }> }) {
  const { orgSlug } = await params;
  // Owners only (`mcp.manage`); the layout checks it too.
  const { organisation } = await requireOrgPermission(orgSlug, "mcp.manage");
  const now = new Date();
  const [settings, usage, connections, connectableClients] = await Promise.all([
    loadMcpSettings(organisation.id),
    loadMcpUsage(organisation.id, now),
    listOrganisationMcpConnections(organisation.id, now),
    // Clients that could connect: enabled, holding mcp:use and a live credential. Counts only.
    prisma.apiClient.count({
      where: {
        organisationId: organisation.id,
        status: "ACTIVE",
        scopes: { some: { scope: "mcp:use" } },
        credentials: { some: { revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] } },
      },
    }),
  ]);
  const serverUrl = `${await getRequestOrigin()}/api/mcp`;

  return (
    <div className="flex flex-col gap-8 pb-6">
      <div className="flex flex-col gap-3">
        <Link href={`/dashboard/${organisation.slug}/settings`} className="inline-flex min-h-9 items-center gap-1.5 self-start text-sm font-semibold text-ink-secondary hover:text-ink">
          <ArrowLeft aria-hidden className="size-4" />
          Settings
        </Link>
        <PageHeader
          title="AI assistants (MCP)"
          description="Let AI assistants such as Claude or ChatGPT read your organisation's events and registrations through the Model Context Protocol, and, if you allow it, make changes for you. Off until you turn it on."
          actions={<HelpLink article="developers/ai-assistants" />}
        />
      </div>
      <McpSettingsForm organisationSlug={organisation.slug} initial={settings} />
      <McpSetupGuide
        organisationSlug={organisation.slug}
        serverUrl={serverUrl}
        enabled={settings.enabled}
        connectableClients={connectableClients}
        usage={usage}
      />
      <McpConnectedMembers
        organisationSlug={organisation.slug}
        rows={connections.map((connection) => ({
          id: connection.id,
          title: connection.clientName,
          subtitle: connection.member.name ? `${connection.member.name}${connection.member.email ? ` (${connection.member.email})` : ""}` : (connection.member.email ?? "A member"),
          scopes: connection.scopes,
          connectedAt: connection.connectedAt.toISOString(),
          lastUsedAt: connection.lastUsedAt?.toISOString() ?? null,
        }))}
      />
    </div>
  );
}
