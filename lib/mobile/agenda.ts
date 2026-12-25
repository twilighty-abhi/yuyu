import "server-only";

import { agendaClashes } from "@/lib/agenda";
import { loadAgendaView, resolveAgendaHolder, type AgendaHolder } from "@/lib/core/agenda";
import { prisma } from "@/lib/db";
import { agendaDtoSchema, type AgendaDto } from "@/lib/mobile/schemas";

/*
 * GET/PUT/DELETE /api/mobile/v1/me/registrations/:rsvpId/agenda[/:sessionId]
 * (docs/MOBILE_API.md, "Personal agenda"). Only the caller's own registration
 * is addressable; anyone else's is NOT_FOUND. Changes go through
 * lib/core/agenda.ts, like the web.
 */

/** The caller's own registration, or null (unknown, someone else's). A series date's or a declined one is a closed agenda. */
export async function findOwnRegistration(userId: string, rsvpId: string) {
  if (!rsvpId || rsvpId.length > 128) return null;
  return prisma.rSVP.findFirst({ where: { id: rsvpId, userId }, select: { id: true } });
}

export async function loadMyAgenda(userId: string, rsvpId: string): Promise<AgendaDto | null> {
  const own = await findOwnRegistration(userId, rsvpId);
  if (!own) return null;
  const holder: AgendaHolder | null = await resolveAgendaHolder({ kind: "user", userId }, { rsvpId: own.id });
  if (!holder) return agendaDtoSchema.parse({ open: false, sessions: [] });
  const view = await loadAgendaView(holder);
  const starred = new Set(view.starredIds);
  const sessions = view.programme.filter((session) => starred.has(session.id));
  const clashes = agendaClashes(sessions);
  return agendaDtoSchema.parse({
    open: view.open,
    sessions: sessions.map((session) => ({
      id: session.id,
      slug: session.slug,
      title: session.title,
      type: session.type,
      trackName: session.trackName,
      startDateTime: session.start,
      endDateTime: session.end,
      delayMinutes: session.delayMinutes,
      speakers: session.speakers,
      clashesWith: clashes.get(session.id) ?? [],
    })),
  });
}
