import type { Metadata } from "next";
import { prisma } from "@/lib/db";
import { requireSuperAdmin } from "@/lib/permissions";
import { SuperAdminMfaPrompt } from "@/components/super-admin/SuperAdminMfaPrompt";

export const metadata: Metadata = { title: "Verify super-admin access" };

export default async function SuperAdminMfaPage() {
  const session = await requireSuperAdmin();
  const user = await prisma.user.findUnique({ where: { id: session.user.id }, select: { mfaEnabledAt: true } });
  return <SuperAdminMfaPrompt enrolled={Boolean(user?.mfaEnabledAt)} />;
}
