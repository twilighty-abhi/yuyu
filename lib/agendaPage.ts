import "server-only";

import { auth } from "@/lib/auth";
import { loadAgendaStarIds, resolveAgendaHolder } from "@/lib/core/agenda";

/**
 * Programme and session pages: whether stars show, and the signed-in
 * person's starred ids when they have a registration for the event
 * (docs/FEATURES.md, "Personal agenda"). Stars show only on a live event
 * (published, website released); organiser previews of anything else get none.
 */
export async function programmeAgendaState(event: { id: string; status: string; websiteReleased: boolean }): Promise<{ enabled: false } | { enabled: true; accountStarredIds: string[] | null }> {
  if (event.status !== "PUBLISHED" || !event.websiteReleased) return { enabled: false };
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return { enabled: true, accountStarredIds: null };
  const holder = await resolveAgendaHolder({ kind: "user", userId }, { eventId: event.id });
  return { enabled: true, accountStarredIds: holder ? await loadAgendaStarIds(holder.rsvpId) : null };
}
