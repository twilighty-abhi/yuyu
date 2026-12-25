import { guardOrgPermission } from "@/lib/dashboardGuards";

// Organisation analytics need analytics.view. Awaited here, outside this
// segment's loading.tsx, so a refusal is a real 404/307 rather than a streamed
// 200 (lib/dashboardGuards.ts). The page checks the permission again itself.
export default async function AnalyticsGuardLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ orgSlug: string }>;
}) {
  const { orgSlug } = await params;
  await guardOrgPermission(orgSlug, "analytics.view");
  return children;
}
