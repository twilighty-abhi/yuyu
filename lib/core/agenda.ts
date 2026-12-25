import "server-only";

import { ContentVisibility, EventPermission, EventStatus, Prisma, RsvpStatus } from "@prisma/client";
import type { ActionResult } from "@/app/actions/org";
import { isTokenActionRateLimited, isUserRateLimited } from "@/lib/actionRateLimit";
import { AGENDA_IMPORT_LIMIT, type AgendaSession } from "@/lib/agenda";
import { recordAuditEvent } from "@/lib/audit";
import { prisma } from "@/lib/db";
import { eventWebsiteContextForUser, revalidateEventWebsitePaths } from "@/lib/core/eventProgramme";
import { effectiveEventProgram } from "@/lib/eventProgram";
import { z } from "@/lib/zod";

/*
 * Personal agenda (docs/FEATURES.md, "Personal agenda"; roadmap 4.1). Shared
 * by the web Server Actions (schedule, session and ticket pages, Account →
 * Registrations) and the mobile API.
 *
 * Who may change an agenda:
 * - a signed-in person, for their own registration (`RSVP.userId`), found by
 *   event or by registration id; anyone else's registration is "not found";
 * - whoever holds a ticket link, for that ticket's registration. The ticket
 *   link already shows the ticket itself, and an agenda is only a list of
 *   published sessions, so the link is enough even for an account's
 *   registration (unlike cancelling, which needs that account signed in).
 *
 * Only registrations for a one-off event that are not declined have an
 * agenda, and only while the event is live (published with its website
 * released) and its organisers turned personal agendas on
 * (`EventPage.agendaEnabled`, off by default: roadmap rule 1). Only that
 * event's published sessions can be starred. Starring
 * is not audited (it is a personal preference, like a bookmark) and nothing
 * here logs, audits or returns the ticket token.
 */

export type AgendaActor = { kind: "user"; userId: string } | { kind: "ticket"; ticketToken: string };

export type AgendaHolder = { rsvpId: string; eventId: string };

const TICKET_TOKEN = /^[A-Za-z0-9_-]{8,128}$/;
const id = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);

const NOT_FOUND = "Registration not found.";
const SESSION_NOT_FOUND = "Session not found.";
const NOT_OPEN = "This event's programme isn't open for agendas right now.";
const LIMITED = "Too many agenda changes. Please try again shortly.";

/** Where the registration is: by event (signed-in person) or by registration id (mobile). A ticket needs neither. */
const targetSchema = z.object({ eventId: id.optional(), rsvpId: id.optional() }).strict();

const starSchema = targetSchema.extend({ sessionId: id, starred: z.boolean() }).strict();
const importSchema = targetSchema.extend({ sessionIds: z.array(id).min(1).max(AGENDA_IMPORT_LIMIT) }).strict();

type Target = z.infer<typeof targetSchema>;

/** Registrations that can hold an agenda: a one-off event's, not declined. */
const holderWhere = { eventId: { not: null }, status: { not: RsvpStatus.REJECTED } } satisfies Prisma.RSVPWhereInput;

/**
 * The registration an actor's agenda belongs to, or null. A signed-in person
 * with several registrations for one event (a parent with children) uses
 * their own, earliest one; children's registrations never hold the agenda.
 */
export async function resolveAgendaHolder(actor: AgendaActor, target: Target = {}): Promise<AgendaHolder | null> {
  if (actor.kind === "ticket") {
    if (!TICKET_TOKEN.test(actor.ticketToken)) return null;
    const rsvp = await prisma.rSVP.findFirst({ where: { checkInToken: actor.ticketToken, ...holderWhere }, select: { id: true, eventId: true } });
    if (!rsvp?.eventId) return null;
    if (target.eventId && target.eventId !== rsvp.eventId) return null;
    if (target.rsvpId && target.rsvpId !== rsvp.id) return null;
    return { rsvpId: rsvp.id, eventId: rsvp.eventId };
  }
  if (target.rsvpId) {
    const rsvp = await prisma.rSVP.findFirst({ where: { id: target.rsvpId, userId: actor.userId, ...holderWhere }, select: { id: true, eventId: true } });
    if (!rsvp?.eventId || (target.eventId && target.eventId !== rsvp.eventId)) return null;
    return { rsvpId: rsvp.id, eventId: rsvp.eventId };
  }
  if (!target.eventId) return null;
  const rsvp = await prisma.rSVP.findFirst({
    where: { eventId: target.eventId, userId: actor.userId, guardianRsvpId: null, status: { not: RsvpStatus.REJECTED } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true },
  });
  return rsvp ? { rsvpId: rsvp.id, eventId: target.eventId } : null;
}

/** Events whose agendas are open: live (published, website released) with personal agendas turned on. */
export const agendaOpenEventWhere = { status: EventStatus.PUBLISHED, page: { is: { isPublished: true, agendaEnabled: true } } } satisfies Prisma.EventWhereInput;

/** Live events with agendas turned on only (the programme page's public rule plus the organiser's switch). */
export async function agendaOpenForEvent(eventId: string) {
  const event = await prisma.event.findFirst({ where: { id: eventId, ...agendaOpenEventWhere }, select: { id: true } });
  return Boolean(event);
}

/**
 * Signed-in people: `agenda` per account. Ticket holders: `agenda` per ticket
 * plus the venue-sized `agendaIp` per client address, so guests on one venue
 * network don't share one small budget (exported for tests).
 */
export async function rateLimited(actor: AgendaActor) {
  return actor.kind === "user" ? isUserRateLimited("agenda", actor.userId) : isTokenActionRateLimited("agenda", "agendaIp", actor.ticketToken);
}

/** Star or unstar one published session. Starring twice, or unstarring a session that isn't starred, is fine. */
export async function setAgendaStar(actor: AgendaActor, input: unknown): Promise<ActionResult<{ sessionId: string; starred: boolean }>> {
  const parsed = starSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid agenda change." };
  const { sessionId, starred, ...target } = parsed.data;
  if (await rateLimited(actor)) return { ok: false, error: LIMITED };
  const holder = await resolveAgendaHolder(actor, target);
  if (!holder) return { ok: false, error: NOT_FOUND };
  if (!starred) {
    // Unstarring needs no published session or live event: a guest can always tidy their own list.
    await prisma.agendaItem.deleteMany({ where: { rsvpId: holder.rsvpId, sessionId } });
    return { ok: true, data: { sessionId, starred: false } };
  }
  if (!(await agendaOpenForEvent(holder.eventId))) return { ok: false, error: NOT_OPEN };
  const session = await prisma.eventSession.findFirst({ where: { id: sessionId, eventId: holder.eventId, visibility: ContentVisibility.PUBLISHED }, select: { id: true } });
  if (!session) return { ok: false, error: SESSION_NOT_FOUND };
  try {
    await prisma.agendaItem.createMany({ data: [{ rsvpId: holder.rsvpId, sessionId }], skipDuplicates: true });
  } catch (error) {
    // The registration or the session was deleted a moment ago.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") return { ok: false, error: NOT_FOUND };
    throw error;
  }
  return { ok: true, data: { sessionId, starred: true } };
}

/**
 * Keep the stars someone made before registering (kept in their browser):
 * adds the given sessions that are published sessions of the registration's
 * event, and quietly skips the rest (a session removed since, another event's).
 */
export async function addAgendaStars(actor: AgendaActor, input: unknown): Promise<ActionResult<{ added: number }>> {
  const parsed = importSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid agenda change." };
  const { sessionIds, ...target } = parsed.data;
  if (await rateLimited(actor)) return { ok: false, error: LIMITED };
  const holder = await resolveAgendaHolder(actor, target);
  if (!holder) return { ok: false, error: NOT_FOUND };
  if (!(await agendaOpenForEvent(holder.eventId))) return { ok: false, error: NOT_OPEN };
  const sessions = await prisma.eventSession.findMany({
    where: { id: { in: [...new Set(sessionIds)] }, eventId: holder.eventId, visibility: ContentVisibility.PUBLISHED },
    select: { id: true },
  });
  if (sessions.length === 0) return { ok: true, data: { added: 0 } };
  try {
    const { count } = await prisma.agendaItem.createMany({ data: sessions.map((session) => ({ rsvpId: holder.rsvpId, sessionId: session.id })), skipDuplicates: true });
    return { ok: true, data: { added: count } };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") return { ok: false, error: NOT_FOUND };
    throw error;
  }
}

/* ---------- Reads ---------- */

const programmeSelect = {
  id: true,
  slug: true,
  title: true,
  type: true,
  trackId: true,
  startDateTime: true,
  endDateTime: true,
  sortOrder: true,
  delayMinutes: true,
  track: { select: { name: true, sortOrder: true } },
  speakers: {
    where: { speaker: { visibility: ContentVisibility.PUBLISHED } },
    select: { speaker: { select: { name: true } } },
    orderBy: { sortOrder: "asc" },
  },
} satisfies Prisma.EventSessionSelect;

/** The most sessions one agenda view loads (the programme feed's limit). */
export const AGENDA_PROGRAMME_LIMIT = 1000;

/**
 * An event's published programme at live times, as the agenda shows it. Live
 * times come from the published sessions only, exactly as the public
 * programme page computes them.
 */
export async function loadAgendaProgramme(eventIds: readonly string[]): Promise<Map<string, AgendaSession[]>> {
  const result = new Map<string, AgendaSession[]>();
  if (eventIds.length === 0) return result;
  const rows = await prisma.eventSession.findMany({
    where: { eventId: { in: [...new Set(eventIds)] }, visibility: ContentVisibility.PUBLISHED },
    select: { ...programmeSelect, eventId: true },
    orderBy: [{ startDateTime: "asc" }, { sortOrder: "asc" }, { id: "asc" }],
    take: AGENDA_PROGRAMME_LIMIT * Math.max(1, new Set(eventIds).size),
  });
  const byEvent = new Map<string, typeof rows>();
  for (const row of rows) byEvent.set(row.eventId, [...(byEvent.get(row.eventId) ?? []), row]);
  for (const [eventId, sessions] of byEvent) {
    result.set(
      eventId,
      effectiveEventProgram(sessions.slice(0, AGENDA_PROGRAMME_LIMIT)).map((session) => ({
        id: session.id,
        slug: session.slug,
        title: session.title,
        type: session.type,
        trackName: session.track.name,
        start: session.effectiveStartDateTime.toISOString(),
        end: session.effectiveEndDateTime.toISOString(),
        delayMinutes: session.cumulativeDelayMinutes,
        overrunMinutes: Math.max(0, session.delayMinutes),
        speakers: session.speakers.map((item) => item.speaker.name),
      })),
    );
  }
  return result;
}

/** The session ids a registration starred (all of them; the programme decides which still show). */
export async function loadAgendaStarIds(rsvpId: string): Promise<string[]> {
  const rows = await prisma.agendaItem.findMany({ where: { rsvpId }, select: { sessionId: true }, orderBy: { createdAt: "asc" }, take: AGENDA_PROGRAMME_LIMIT });
  return rows.map((row) => row.sessionId);
}

export type AgendaView = { open: boolean; programme: AgendaSession[]; starredIds: string[] };

/** One registration's agenda: the event's programme and which sessions are starred, or closed when the event isn't live. */
export async function loadAgendaView(holder: AgendaHolder): Promise<AgendaView> {
  if (!(await agendaOpenForEvent(holder.eventId))) return { open: false, programme: [], starredIds: [] };
  const [programme, starredIds] = await Promise.all([loadAgendaProgramme([holder.eventId]), loadAgendaStarIds(holder.rsvpId)]);
  const sessions = programme.get(holder.eventId) ?? [];
  const published = new Set(sessions.map((session) => session.id));
  return { open: true, programme: sessions, starredIds: starredIds.filter((sessionId) => published.has(sessionId)) };
}

/**
 * The starred session ids for a ticket holder on the programme pages, or
 * null when the ticket can't hold this event's agenda. Rate limited like a
 * change, so the read can't be used to test ticket links.
 */
export async function loadTicketAgendaStars(input: unknown): Promise<ActionResult<{ starredIds: string[] }>> {
  const parsed = z.object({ ticketToken: z.string().trim().min(8).max(128), eventId: id }).strict().safeParse(input);
  if (!parsed.success) return { ok: false, error: NOT_FOUND };
  const actor: AgendaActor = { kind: "ticket", ticketToken: parsed.data.ticketToken };
  if (await rateLimited(actor)) return { ok: false, error: LIMITED };
  const holder = await resolveAgendaHolder(actor, { eventId: parsed.data.eventId });
  if (!holder) return { ok: false, error: NOT_FOUND };
  if (!(await agendaOpenForEvent(holder.eventId))) return { ok: true, data: { starredIds: [] } };
  return { ok: true, data: { starredIds: await loadAgendaStarIds(holder.rsvpId) } };
}

/**
 * Account → Registrations: the signed-in person's agendas for upcoming, live
 * events that have at least one starred, published session, soonest first.
 */
export const ACCOUNT_AGENDA_EVENT_LIMIT = 10;

export type AccountAgenda = {
  eventId: string;
  eventTitle: string;
  orgSlug: string;
  eventSlug: string;
  timezone: string;
  programme: AgendaSession[];
  starredIds: string[];
};

export async function loadAccountAgendas(userId: string, now: Date = new Date()): Promise<AccountAgenda[]> {
  const rsvps = await prisma.rSVP.findMany({
    where: {
      userId,
      guardianRsvpId: null,
      status: { not: RsvpStatus.REJECTED },
      agendaItems: { some: { session: { visibility: ContentVisibility.PUBLISHED } } },
      event: { is: { ...agendaOpenEventWhere, endDateTime: { gte: now } } },
    },
    select: {
      id: true,
      eventId: true,
      createdAt: true,
      event: { select: { id: true, title: true, slug: true, timezone: true, startDateTime: true, organisation: { select: { slug: true } } } },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 50,
  });
  // One agenda per event: the person's earliest registration, as resolveAgendaHolder picks it.
  const byEvent = new Map<string, (typeof rsvps)[number]>();
  for (const rsvp of rsvps) if (rsvp.eventId && rsvp.event && !byEvent.has(rsvp.eventId)) byEvent.set(rsvp.eventId, rsvp);
  const chosen = [...byEvent.values()]
    .sort((a, b) => a.event!.startDateTime.getTime() - b.event!.startDateTime.getTime() || a.eventId!.localeCompare(b.eventId!))
    .slice(0, ACCOUNT_AGENDA_EVENT_LIMIT);
  if (chosen.length === 0) return [];
  const [programmes, stars] = await Promise.all([
    loadAgendaProgramme(chosen.map((rsvp) => rsvp.eventId!)),
    prisma.agendaItem.findMany({ where: { rsvpId: { in: chosen.map((rsvp) => rsvp.id) } }, select: { rsvpId: true, sessionId: true }, take: AGENDA_PROGRAMME_LIMIT * chosen.length }),
  ]);
  return chosen.flatMap((rsvp) => {
    const event = rsvp.event!;
    const programme = programmes.get(event.id) ?? [];
    const published = new Set(programme.map((session) => session.id));
    const starredIds = stars.filter((row) => row.rsvpId === rsvp.id && published.has(row.sessionId)).map((row) => row.sessionId);
    if (starredIds.length === 0) return [];
    return [{ eventId: event.id, eventTitle: event.title, orgSlug: event.organisation.slug, eventSlug: event.slug, timezone: event.timezone, programme, starredIds }];
  });
}

/**
 * Organisers: how many registrations starred each session of an event, to
 * pick room sizes. Counts only, never who; declined registrations don't count.
 */
export async function loadSessionStarCounts(eventId: string): Promise<Map<string, number>> {
  const rows = await prisma.agendaItem.groupBy({
    by: ["sessionId"],
    where: { session: { eventId }, rsvp: { status: { not: RsvpStatus.REJECTED } } },
    _count: { _all: true },
  });
  return new Map(rows.map((row) => [row.sessionId, row._count._all]));
}

/* ---------- Organiser switch ---------- */

export const agendaSettingsSchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(128),
    eventId: id,
    enabled: z.boolean(),
  })
  .strict();

/**
 * Turn personal agendas on or off for one event (roadmap rule 1: off by
 * default). Needs "Publish and schedule" on the event inside the
 * organisation named by the slug, like the rest of the schedule page; an
 * organiser of another organisation gets the same refusal as no access.
 * Turning agendas off keeps guests' stars (they come back when it is turned
 * on again) but hides them everywhere and stops new ones.
 */
export async function updateAgendaSettingsForUser(actorUserId: string | null, input: unknown): Promise<ActionResult> {
  const parsed = agendaSettingsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid agenda settings." };
  const c = await eventWebsiteContextForUser(actorUserId, parsed.data, EventPermission.PUBLISH_AND_SCHEDULE);
  if (!c) return { ok: false, error: "You do not have permission to manage the programme." };
  const { enabled } = parsed.data;
  await prisma.$transaction(async (tx) => {
    await tx.eventPage.upsert({
      where: { eventId: c.event.id },
      // A page row created here follows the event's published status, like
      // every other page setting: publishing and the page release stay one switch.
      create: { eventId: c.event.id, isPublished: c.event.status === EventStatus.PUBLISHED, agendaEnabled: enabled },
      update: { agendaEnabled: enabled },
    });
    await recordAuditEvent({
      action: "EVENT_AGENDA_UPDATED",
      actorUserId: c.session.user.id,
      organisationId: c.org.id,
      targetType: "Event",
      targetId: c.event.id,
      metadata: { enabled },
      client: tx,
    });
  });
  revalidateEventWebsitePaths(c.org.slug, c.event);
  return { ok: true };
}
