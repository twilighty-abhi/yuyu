"use server";

import type { ActionResult } from "./org";
import { auth } from "@/lib/auth";
import { addAgendaStars, loadTicketAgendaStars, setAgendaStar, updateAgendaSettingsForUser, type AgendaActor } from "@/lib/core/agenda";
import { z } from "@/lib/zod";

/*
 * Personal agenda (docs/FEATURES.md, "Personal agenda"). Thin wrappers over
 * lib/core/agenda.ts, which validates, rate limits and checks the
 * registration. With a ticket token the ticket's registration is used;
 * without one, the signed-in person's own registration for the event.
 */

const tokenField = z.object({ ticketToken: z.string().trim().min(8).max(128).optional() }).passthrough();

async function actorFor(input: unknown): Promise<{ actor: AgendaActor; rest: Record<string, unknown> } | null> {
  const parsed = tokenField.safeParse(input);
  if (!parsed.success) return null;
  const { ticketToken, ...rest } = parsed.data;
  if (ticketToken) return { actor: { kind: "ticket", ticketToken }, rest };
  const session = await auth();
  return session?.user?.id ? { actor: { kind: "user", userId: session.user.id }, rest } : null;
}

/** Star or unstar a session: `{ sessionId, starred, eventId }` signed in, or `{ sessionId, starred, ticketToken }`. */
export async function toggleAgendaStar(input: unknown): Promise<ActionResult<{ sessionId: string; starred: boolean }>> {
  const resolved = await actorFor(input);
  if (!resolved) return { ok: false, error: "Registration not found." };
  return setAgendaStar(resolved.actor, resolved.rest);
}

/** Keep stars made in this browser before registering: `{ sessionIds, eventId }` signed in, or `{ sessionIds, ticketToken }`. */
export async function keepLocalAgendaStars(input: unknown): Promise<ActionResult<{ added: number }>> {
  const resolved = await actorFor(input);
  if (!resolved) return { ok: false, error: "Registration not found." };
  return addAgendaStars(resolved.actor, resolved.rest);
}

/** The programme pages, for a ticket saved in this browser: which sessions that ticket starred. */
export async function loadSavedTicketAgenda(input: unknown): Promise<ActionResult<{ starredIds: string[] }>> {
  return loadTicketAgendaStars(input);
}

/** Organisers: turn personal agendas on or off for an event (`{ organisationSlug, eventId, enabled }`). */
export async function saveAgendaSettings(input: unknown): Promise<ActionResult> {
  const session = await auth();
  return updateAgendaSettingsForUser(session?.user?.id ?? null, input);
}
