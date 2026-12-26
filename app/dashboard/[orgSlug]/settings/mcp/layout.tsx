import { guardOrgPermission } from "@/lib/dashboardGuards";

// AI assistants (MCP) need mcp.manage (owners only). Awaited here, outside this
// segment's loading.tsx, so a refusal is a real 404/307 rather than a streamed
// 200 (lib/dashboardGuards.ts).
export default async function McpSettingsGuardLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ orgSlug: string }>;
}) {
  const { orgSlug } = await params;
  await guardOrgPermission(orgSlug, "mcp.manage");
  return children;
}
