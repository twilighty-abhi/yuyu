import { guardOrgPermission } from "@/lib/dashboardGuards";

// Integrations need integrations.manage (owners and admins only), which the
// Settings layout alone doesn't check (it admits any settings permission).
// Awaited here, outside this segment's loading.tsx, so a refusal is a real 307
// rather than a streamed 200 (lib/dashboardGuards.ts).
export default async function GuardLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ orgSlug: string }>;
}) {
  const { orgSlug } = await params;
  await guardOrgPermission(orgSlug, "integrations.manage");
  return children;
}
