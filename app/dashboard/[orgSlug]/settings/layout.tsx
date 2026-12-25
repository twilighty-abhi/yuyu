import { guardOrgPermission } from "@/lib/dashboardGuards";
import { ORG_SETTINGS_PERMISSIONS } from "@/lib/permissionCatalogue";

// Organisation settings are for anyone holding a settings permission
// (ORG_SETTINGS_PERMISSIONS); each page checks its own. Awaited here, outside this
// segment's loading.tsx, so a refusal is a real 404/307 rather than a streamed
// 200 (lib/dashboardGuards.ts).
export default async function SettingsGuardLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ orgSlug: string }>;
}) {
  const { orgSlug } = await params;
  await guardOrgPermission(orgSlug, ORG_SETTINGS_PERMISSIONS);
  return children;
}
