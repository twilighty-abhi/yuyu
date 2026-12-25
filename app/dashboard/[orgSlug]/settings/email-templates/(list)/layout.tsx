import { guardOrgPermission } from "@/lib/dashboardGuards";

// Email templates need emailTemplates.manage, which the Settings layout alone doesn't check (it admits
// any settings permission). Awaited here, outside this segment's loading.tsx,
// so a refusal is a real 307 rather than a streamed 200 (lib/dashboardGuards.ts).
export default async function GuardLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ orgSlug: string }>;
}) {
  const { orgSlug } = await params;
  await guardOrgPermission(orgSlug, "emailTemplates.manage");
  return children;
}
