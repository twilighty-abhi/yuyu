import { notFound } from "next/navigation";
import { guardEventDashboard } from "@/lib/dashboardGuards";
import { canManageEvents } from "@/lib/permissions";

// The call for speakers is run by owners and admins (`events.manage`), never
// a co-organiser grant (docs/SPEAKER_CALL.md). Checked here before anything
// renders, so a refusal is a real 404 (lib/dashboardGuards.ts).
export default async function SpeakerCallGuardLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ orgSlug: string; eventId: string }>;
}) {
  const { orgSlug, eventId } = await params;
  const access = await guardEventDashboard(orgSlug, eventId);
  if (!canManageEvents(access.membership ?? null)) notFound();
  return children;
}
