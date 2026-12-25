import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { ContentVisibility, EventPrivacyType, EventStatus, MembershipRole, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Never let an ambient Redis or base URL leak into this suite.
process.env.REDIS_URL = "";
process.env.NEXT_PUBLIC_BASE_URL = "https://events.example.test";
process.env.TRUSTED_PROXY_IP_HEADER = "x-real-ip";

const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-real-ip": `198.51.100.${Math.floor(Math.random() * 250)}` }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));

import { prisma } from "@/lib/db";
import { keepLocalAgendaStars, loadSavedTicketAgenda, toggleAgendaStar } from "@/app/actions/agenda";
import { addAgendaStars, loadAccountAgendas, loadAgendaView, loadSessionStarCounts, resolveAgendaHolder, setAgendaStar } from "@/lib/core/agenda";
import { saveAgendaSettings } from "@/app/actions/agenda";
import { createPersonalCalendarFeedForUser } from "@/lib/core/calendarFeeds";
import { loadFeatureAdoption } from "@/lib/featureAdoption";
import { buildAccountDataExport, loadAccountExportSource } from "@/lib/accountDataExport";
import { anonymiseRegistrations } from "@/lib/personalData/run";
import { GET as personalRoute } from "@/app/api/calendar/personal/[token]/route";
import { POST as login } from "@/app/api/mobile/v1/auth/login/route";
import { GET as agendaRoute } from "@/app/api/mobile/v1/me/registrations/[rsvpId]/agenda/route";
import { DELETE as unstarRoute, PUT as starRoute } from "@/app/api/mobile/v1/me/registrations/[rsvpId]/agenda/[sessionId]/route";
import { agendaDtoSchema } from "@/lib/mobile/schemas";

/*
 * Personal agenda (docs/FEATURES.md, "Personal agenda"; roadmap 4.1) on
 * PostgreSQL: who may star (own registration, ticket holder; nobody else,
 * no other organisation), which sessions (published, of the registration's
 * own event, live events only), idempotency under concurrency, cascades,
 * counts for organisers, the personal feed, the mobile API, the personal
 * export and anonymising.
 */

const BASE = "https://events.example.test";
const DAY = 24 * 60 * 60_000;
const PASSWORD = "correct horse battery staple";
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const userIds: string[] = [];
const orgIds: string[] = [];
const ids = { orgA: "", orgB: "", owner: "", ada: "", bob: "", member: "" };
let counter = 0;

function as(userId: string) {
  identity.id = userId;
}

async function makeUser(label: string, withPassword = false) {
  const user = await prisma.user.create({
    data: { name: `Agenda ${label}`, email: `agenda-${label}-${suffix}@example.test`, emailVerified: new Date(), ...(withPassword ? { passwordHash: await bcrypt.hash(PASSWORD, 4) } : {}) },
  });
  userIds.push(user.id);
  return user.id;
}

/** `agendaEnabled`: the organiser's personal agenda switch, on unless a test turns it off. */
type EventOptions = { organisationId?: string; status?: EventStatus; released?: boolean; startInDays?: number; privacyType?: EventPrivacyType; agendaEnabled?: boolean };

/** An event with two tracks: main (keynote 10:00–11:00, talk 11:00–12:00, draft 12:00–13:00) and side (workshop 10:30–11:30). */
async function makeProgramme(options: EventOptions = {}) {
  counter += 1;
  const status = options.status ?? EventStatus.PUBLISHED;
  const start = new Date(Date.now() + (options.startInDays ?? 10) * DAY);
  start.setUTCHours(9, 0, 0, 0);
  const at = (minutes: number) => new Date(start.getTime() + minutes * 60_000);
  const event = await prisma.event.create({
    data: {
      organisationId: options.organisationId ?? ids.orgA,
      title: `Agenda event ${counter}`,
      slug: `agenda-${counter}-${suffix}`,
      startDateTime: start,
      endDateTime: at(8 * 60),
      timezone: "UTC",
      status,
      privacyType: options.privacyType ?? EventPrivacyType.PUBLIC,
      location: "Hall 1",
      page: { create: { isPublished: options.released ?? status === EventStatus.PUBLISHED, agendaEnabled: options.agendaEnabled ?? true } },
    },
  });
  const [main, side] = await Promise.all([
    prisma.eventScheduleTrack.create({ data: { eventId: event.id, name: "Main hall", sortOrder: 0 } }),
    prisma.eventScheduleTrack.create({ data: { eventId: event.id, name: "Workshop room", sortOrder: 1 } }),
  ]);
  const session = (trackId: string, slug: string, title: string, from: number, to: number, visibility: ContentVisibility = ContentVisibility.PUBLISHED, delayMinutes = 0) =>
    prisma.eventSession.create({ data: { eventId: event.id, trackId, slug, title, startDateTime: at(from), endDateTime: at(to), visibility, delayMinutes, type: "Talk" } });
  const keynote = await session(main.id, "keynote", "Opening keynote", 60, 120);
  const talk = await session(main.id, "talk", "Second talk", 120, 180);
  const draft = await session(main.id, "draft", "Secret session", 180, 240, ContentVisibility.DRAFT);
  const workshop = await session(side.id, "workshop", "Soldering workshop", 90, 150);
  return { event, keynote, talk, draft, workshop, at };
}

async function register(eventId: string, userId: string | null, status: RsvpStatus = RsvpStatus.CONFIRMED) {
  counter += 1;
  const email = `agenda-guest-${counter}-${suffix}@example.test`;
  return prisma.rSVP.create({ data: { eventId, userId, guestEmail: userId ? null : email, attendeeKey: userId ? `user:${userId}` : `guest:${email}`, status } });
}

const starsOf = async (rsvpId: string) => (await prisma.agendaItem.findMany({ where: { rsvpId }, select: { sessionId: true } })).map((row) => row.sessionId).sort();

/* ---------- Mobile helpers ---------- */

function request(method: string, path: string, token?: string) {
  return new Request(`${BASE}${path}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {} });
}
const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) });

async function signIn(label: string) {
  const response = await login(
    new Request(`${BASE}/api/mobile/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: `agenda-${label}-${suffix}@example.test`, password: PASSWORD, deviceName: "Test phone", platform: "android" }),
    }),
    params({}),
  );
  expect(response.status).toBe(200);
  return ((await response.json()).data as { accessToken: string }).accessToken;
}

describe.sequential("personal agenda", () => {
  beforeAll(async () => {
    const [orgA, orgB] = await Promise.all([
      prisma.organisation.create({ data: { name: "Example Makers", slug: `agenda-a-${suffix}` } }),
      prisma.organisation.create({ data: { name: "Other Makers", slug: `agenda-b-${suffix}` } }),
    ]);
    ids.orgA = orgA.id;
    ids.orgB = orgB.id;
    orgIds.push(orgA.id, orgB.id);
    ids.owner = await makeUser("owner");
    ids.ada = await makeUser("ada", true);
    ids.bob = await makeUser("bob", true);
    ids.member = await makeUser("member");
    await prisma.membership.createMany({
      data: [
        { userId: ids.owner, organisationId: ids.orgA, role: MembershipRole.OWNER },
        { userId: ids.member, organisationId: ids.orgA, role: MembershipRole.MEMBER },
      ],
    });
  });

  beforeEach(() => as(""));

  afterAll(async () => {
    const events = await prisma.event.findMany({ where: { organisationId: { in: orgIds } }, select: { id: true } });
    await prisma.eventSession.deleteMany({ where: { eventId: { in: events.map((event) => event.id) } } });
    await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.auditEvent.deleteMany({ where: { actorUserId: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  describe("starring", () => {
    it("stars and unstars a published session of the signed-in person's own registration, idempotently", async () => {
      const { event, keynote } = await makeProgramme();
      const rsvp = await register(event.id, ids.ada);
      as(ids.ada);
      await expect(toggleAgendaStar({ eventId: event.id, sessionId: keynote.id, starred: true })).resolves.toEqual({ ok: true, data: { sessionId: keynote.id, starred: true } });
      await expect(toggleAgendaStar({ eventId: event.id, sessionId: keynote.id, starred: true })).resolves.toMatchObject({ ok: true });
      expect(await starsOf(rsvp.id)).toEqual([keynote.id]);
      await expect(toggleAgendaStar({ eventId: event.id, sessionId: keynote.id, starred: false })).resolves.toEqual({ ok: true, data: { sessionId: keynote.id, starred: false } });
      await expect(toggleAgendaStar({ eventId: event.id, sessionId: keynote.id, starred: false })).resolves.toMatchObject({ ok: true });
      expect(await starsOf(rsvp.id)).toEqual([]);
    });

    it("refuses draft sessions, another event's sessions and another organisation's sessions", async () => {
      const { event, draft } = await makeProgramme();
      const other = await makeProgramme();
      const foreign = await makeProgramme({ organisationId: ids.orgB });
      const rsvp = await register(event.id, ids.ada);
      as(ids.ada);
      for (const sessionId of [draft.id, other.keynote.id, foreign.keynote.id, "missing-session"]) {
        await expect(toggleAgendaStar({ eventId: event.id, sessionId, starred: true })).resolves.toEqual({ ok: false, error: "Session not found." });
      }
      expect(await starsOf(rsvp.id)).toEqual([]);
    });

    it("needs a registration: signed out, unregistered, declined and other people's registrations are not found", async () => {
      const { event, keynote } = await makeProgramme();
      const adaRsvp = await register(event.id, ids.ada);
      await expect(toggleAgendaStar({ eventId: event.id, sessionId: keynote.id, starred: true })).resolves.toEqual({ ok: false, error: "Registration not found." });
      as(ids.bob);
      await expect(toggleAgendaStar({ eventId: event.id, sessionId: keynote.id, starred: true })).resolves.toEqual({ ok: false, error: "Registration not found." });
      // Naming Ada's registration id does not help Bob (the mobile path addresses registrations by id).
      await expect(setAgendaStar({ kind: "user", userId: ids.bob }, { rsvpId: adaRsvp.id, sessionId: keynote.id, starred: true })).resolves.toEqual({ ok: false, error: "Registration not found." });
      // An organiser of the event is no exception: the agenda is the guest's.
      await expect(setAgendaStar({ kind: "user", userId: ids.owner }, { rsvpId: adaRsvp.id, sessionId: keynote.id, starred: true })).resolves.toEqual({ ok: false, error: "Registration not found." });
      const declined = await register(event.id, ids.bob, RsvpStatus.REJECTED);
      await expect(setAgendaStar({ kind: "user", userId: ids.bob }, { rsvpId: declined.id, sessionId: keynote.id, starred: true })).resolves.toEqual({ ok: false, error: "Registration not found." });
      expect(await starsOf(adaRsvp.id)).toEqual([]);
      expect(await starsOf(declined.id)).toEqual([]);
    });

    it("lets waitlisted and pending registrations star, and a ticket holder star for a guest or an account", async () => {
      const { event, keynote, talk } = await makeProgramme();
      const waitlisted = await register(event.id, ids.bob, RsvpStatus.WAITLISTED);
      const guest = await register(event.id, null, RsvpStatus.PENDING_APPROVAL);
      as(ids.bob);
      await expect(toggleAgendaStar({ eventId: event.id, sessionId: keynote.id, starred: true })).resolves.toMatchObject({ ok: true });
      as("");
      await expect(toggleAgendaStar({ ticketToken: guest.checkInToken, sessionId: talk.id, starred: true })).resolves.toMatchObject({ ok: true });
      // The ticket link works for an account's registration too, signed out.
      await expect(toggleAgendaStar({ ticketToken: waitlisted.checkInToken, sessionId: talk.id, starred: true })).resolves.toMatchObject({ ok: true });
      expect(await starsOf(waitlisted.id)).toEqual([keynote.id, talk.id].sort());
      expect(await starsOf(guest.id)).toEqual([talk.id]);
    });

    it("refuses malformed, unknown and declined tickets, and a ticket used for another event", async () => {
      const { event, keynote } = await makeProgramme();
      const other = await makeProgramme();
      const guest = await register(event.id, null);
      const declined = await register(event.id, null, RsvpStatus.REJECTED);
      for (const ticketToken of ["short", "x".repeat(129), "not a token!", "unknownunknownunknown", declined.checkInToken]) {
        await expect(toggleAgendaStar({ ticketToken, sessionId: keynote.id, starred: true })).resolves.toMatchObject({ ok: false });
      }
      expect(await resolveAgendaHolder({ kind: "ticket", ticketToken: guest.checkInToken }, { eventId: other.event.id })).toBeNull();
      await expect(loadSavedTicketAgenda({ ticketToken: guest.checkInToken, eventId: other.event.id })).resolves.toEqual({ ok: false, error: "Registration not found." });
      await expect(toggleAgendaStar({ ticketToken: guest.checkInToken, sessionId: other.keynote.id, starred: true })).resolves.toEqual({ ok: false, error: "Session not found." });
      expect(await prisma.agendaItem.count({ where: { rsvpId: { in: [guest.id, declined.id] } } })).toBe(0);
    });

    it("stars only on live events with agendas turned on, and always allows unstarring", async () => {
      for (const options of [{ status: EventStatus.DRAFT }, { status: EventStatus.HIDDEN }, { status: EventStatus.CANCELLED }, { released: false }, { agendaEnabled: false }] satisfies EventOptions[]) {
        const { event, keynote } = await makeProgramme(options);
        const rsvp = await register(event.id, ids.ada);
        as(ids.ada);
        await expect(toggleAgendaStar({ eventId: event.id, sessionId: keynote.id, starred: true })).resolves.toEqual({ ok: false, error: "This event's programme isn't open for agendas right now." });
        await prisma.agendaItem.create({ data: { rsvpId: rsvp.id, sessionId: keynote.id } });
        await expect(toggleAgendaStar({ eventId: event.id, sessionId: keynote.id, starred: false })).resolves.toMatchObject({ ok: true });
        expect(await starsOf(rsvp.id)).toEqual([]);
        await expect(loadAgendaView({ rsvpId: rsvp.id, eventId: event.id })).resolves.toEqual({ open: false, programme: [], starredIds: [] });
      }
    });

    it("keeps one row when the same star arrives many times at once", async () => {
      const { event, keynote } = await makeProgramme();
      const rsvp = await register(event.id, ids.ada);
      const results = await Promise.all(Array.from({ length: 8 }, () => setAgendaStar({ kind: "user", userId: ids.ada }, { eventId: event.id, sessionId: keynote.id, starred: true })));
      expect(results.every((result) => result.ok)).toBe(true);
      expect(await prisma.agendaItem.count({ where: { rsvpId: rsvp.id } })).toBe(1);
    });

    it("refuses input that isn't an agenda change", async () => {
      const { event, keynote } = await makeProgramme();
      await register(event.id, ids.ada);
      as(ids.ada);
      for (const input of [null, {}, { eventId: event.id, sessionId: keynote.id }, { eventId: event.id, sessionId: keynote.id, starred: "yes" }, { eventId: event.id, sessionId: keynote.id, starred: true, extra: 1 }, { eventId: event.id, sessionId: "bad id", starred: true }]) {
        await expect(toggleAgendaStar(input)).resolves.toMatchObject({ ok: false });
      }
    });

    it("uses the person's own earliest registration for the event, never a child's", async () => {
      const { event, keynote } = await makeProgramme();
      const parent = await register(event.id, ids.ada);
      await prisma.rSVP.create({
        data: { eventId: event.id, userId: null, guestEmail: `agenda-ada-${suffix}@example.test`, guestName: "Kid", attendeeKey: `child:${parent.id}:0`, guardianRsvpId: parent.id, guardianName: "Ada", guardianEmail: `agenda-ada-${suffix}@example.test`, guardianConsentAt: new Date(), guardianConsentVersion: "1" },
      });
      await expect(resolveAgendaHolder({ kind: "user", userId: ids.ada }, { eventId: event.id })).resolves.toEqual({ rsvpId: parent.id, eventId: event.id });
      await setAgendaStar({ kind: "user", userId: ids.ada }, { eventId: event.id, sessionId: keynote.id, starred: true });
      expect(await starsOf(parent.id)).toEqual([keynote.id]);
    });
  });

  describe("the organiser's switch", () => {
    it("is off by default for a new event page", async () => {
      const event = await prisma.event.create({
        data: { organisationId: ids.orgA, title: "Plain event", slug: `agenda-plain-${suffix}`, startDateTime: new Date(Date.now() + DAY), endDateTime: new Date(Date.now() + 2 * DAY), timezone: "UTC", location: "Hall 2", status: EventStatus.PUBLISHED, page: { create: { isPublished: true } } },
        select: { page: { select: { agendaEnabled: true } } },
      });
      expect(event.page?.agendaEnabled).toBe(false);
    });

    it("lets programme managers turn agendas on and off, audited, and refuses everyone else", async () => {
      const { event, keynote } = await makeProgramme({ agendaEnabled: false });
      const rsvp = await register(event.id, ids.ada);
      const target = { organisationSlug: `agenda-a-${suffix}`, eventId: event.id };
      const refused = { ok: false, error: "You do not have permission to manage the programme." };

      as("");
      await expect(saveAgendaSettings({ ...target, enabled: true })).resolves.toEqual(refused);
      as(ids.ada);
      await expect(saveAgendaSettings({ ...target, enabled: true })).resolves.toEqual(refused);
      // An owner of another organisation, naming this event under either slug.
      const otherOwner = await makeUser("other-owner");
      await prisma.membership.create({ data: { userId: otherOwner, organisationId: ids.orgB, role: MembershipRole.OWNER } });
      as(otherOwner);
      await expect(saveAgendaSettings({ ...target, enabled: true })).resolves.toEqual(refused);
      await expect(saveAgendaSettings({ organisationSlug: `agenda-b-${suffix}`, eventId: event.id, enabled: true })).resolves.toEqual(refused);
      as(ids.owner);
      await expect(saveAgendaSettings({ ...target, enabled: "yes" })).resolves.toEqual({ ok: false, error: "Invalid agenda settings." });
      expect((await prisma.eventPage.findUniqueOrThrow({ where: { eventId: event.id } })).agendaEnabled).toBe(false);

      // Off: no stars, a closed agenda.
      as(ids.ada);
      await expect(toggleAgendaStar({ eventId: event.id, sessionId: keynote.id, starred: true })).resolves.toEqual({ ok: false, error: "This event's programme isn't open for agendas right now." });

      as(ids.owner);
      await expect(saveAgendaSettings({ ...target, enabled: true })).resolves.toEqual({ ok: true });
      as(ids.ada);
      await expect(toggleAgendaStar({ eventId: event.id, sessionId: keynote.id, starred: true })).resolves.toMatchObject({ ok: true });
      expect((await loadAgendaView({ rsvpId: rsvp.id, eventId: event.id })).starredIds).toEqual([keynote.id]);

      // Turning it off keeps the stars but hides them; turning it on again brings them back.
      as(ids.owner);
      await expect(saveAgendaSettings({ ...target, enabled: false })).resolves.toEqual({ ok: true });
      await expect(loadAgendaView({ rsvpId: rsvp.id, eventId: event.id })).resolves.toEqual({ open: false, programme: [], starredIds: [] });
      expect(await starsOf(rsvp.id)).toEqual([keynote.id]);
      await expect(saveAgendaSettings({ ...target, enabled: true })).resolves.toEqual({ ok: true });
      expect((await loadAgendaView({ rsvpId: rsvp.id, eventId: event.id })).starredIds).toEqual([keynote.id]);

      const audits = await prisma.auditEvent.findMany({ where: { targetType: "Event", targetId: event.id, action: "EVENT_AGENDA_UPDATED" }, orderBy: { createdAt: "asc" } });
      expect(audits.map((audit) => (audit.metadata as { enabled: boolean }).enabled)).toEqual([true, false, true]);
      expect(audits.every((audit) => audit.actorUserId === ids.owner && audit.organisationId === ids.orgA)).toBe(true);
    });

    it("hides a ticket holder's saved stars on the programme pages while agendas are off", async () => {
      const { event, keynote } = await makeProgramme({ agendaEnabled: false });
      const rsvp = await register(event.id, null);
      await prisma.agendaItem.create({ data: { rsvpId: rsvp.id, sessionId: keynote.id } });
      await expect(loadSavedTicketAgenda({ ticketToken: rsvp.checkInToken, eventId: event.id })).resolves.toEqual({ ok: true, data: { starredIds: [] } });
    });
  });

  describe("keeping stars made before registering", () => {
    it("adds only the published sessions of the ticket's event and skips the rest", async () => {
      const { event, keynote, talk, draft } = await makeProgramme();
      const other = await makeProgramme();
      const guest = await register(event.id, null);
      await prisma.agendaItem.create({ data: { rsvpId: guest.id, sessionId: keynote.id } });
      await expect(keepLocalAgendaStars({ ticketToken: guest.checkInToken, sessionIds: [keynote.id, talk.id, draft.id, other.talk.id, "gone"] })).resolves.toEqual({ ok: true, data: { added: 1 } });
      expect(await starsOf(guest.id)).toEqual([keynote.id, talk.id].sort());
      await expect(addAgendaStars({ kind: "ticket", ticketToken: guest.checkInToken }, { sessionIds: [draft.id] })).resolves.toEqual({ ok: true, data: { added: 0 } });
      await expect(addAgendaStars({ kind: "ticket", ticketToken: guest.checkInToken }, { sessionIds: [] })).resolves.toMatchObject({ ok: false });
      await expect(addAgendaStars({ kind: "ticket", ticketToken: guest.checkInToken }, { sessionIds: Array.from({ length: 201 }, (_, index) => `s${index}`) })).resolves.toMatchObject({ ok: false });
    });

    it("works signed in by event, and reads a saved ticket's stars for the programme page", async () => {
      const { event, keynote, workshop } = await makeProgramme();
      const rsvp = await register(event.id, ids.ada);
      as(ids.ada);
      await expect(keepLocalAgendaStars({ eventId: event.id, sessionIds: [keynote.id, workshop.id] })).resolves.toEqual({ ok: true, data: { added: 2 } });
      as("");
      const read = await loadSavedTicketAgenda({ ticketToken: rsvp.checkInToken, eventId: event.id });
      expect(read.ok && read.data?.starredIds.sort()).toEqual([keynote.id, workshop.id].sort());
    });
  });

  describe("views and counts", () => {
    it("shows the programme at live times with the starred ids, delays included", async () => {
      const { event, keynote, talk, draft, workshop } = await makeProgramme();
      await prisma.eventSession.update({ where: { id: keynote.id }, data: { delayMinutes: 20 } });
      const rsvp = await register(event.id, ids.ada);
      await prisma.agendaItem.createMany({ data: [keynote.id, talk.id, draft.id].map((sessionId) => ({ rsvpId: rsvp.id, sessionId })) });
      const view = await loadAgendaView({ rsvpId: rsvp.id, eventId: event.id });
      expect(view.open).toBe(true);
      expect(view.programme.map((session) => session.id)).toEqual([keynote.id, workshop.id, talk.id]);
      expect(view.starredIds.sort()).toEqual([keynote.id, talk.id].sort());
      const talkView = view.programme.find((session) => session.id === talk.id)!;
      expect(talkView.delayMinutes).toBe(20);
      expect(talkView.start).toBe(new Date(talk.startDateTime.getTime() + 20 * 60_000).toISOString());
      expect(JSON.stringify(view)).not.toContain(rsvp.checkInToken);
    });

    it("counts stars per session for organisers, leaving declined registrations out", async () => {
      const { event, keynote, talk } = await makeProgramme();
      const [a, b, declined] = await Promise.all([register(event.id, null), register(event.id, null), register(event.id, null, RsvpStatus.REJECTED)]);
      await prisma.agendaItem.createMany({
        data: [
          { rsvpId: a.id, sessionId: keynote.id },
          { rsvpId: b.id, sessionId: keynote.id },
          { rsvpId: b.id, sessionId: talk.id },
          { rsvpId: declined.id, sessionId: talk.id },
        ],
      });
      const counts = await loadSessionStarCounts(event.id);
      expect(Object.fromEntries(counts)).toEqual({ [keynote.id]: 2, [talk.id]: 1 });
      const other = await makeProgramme();
      expect((await loadSessionStarCounts(other.event.id)).size).toBe(0);
    });

    it("lists the account's agendas for upcoming, live events only", async () => {
      const userId = await makeUser("lister");
      const upcoming = await makeProgramme({ startInDays: 5 });
      const later = await makeProgramme({ startInDays: 20 });
      const past = await makeProgramme({ startInDays: -10 });
      const draftEvent = await makeProgramme({ status: EventStatus.DRAFT });
      const unstarred = await makeProgramme();
      const switchedOff = await makeProgramme({ agendaEnabled: false });
      for (const programme of [upcoming, later, past, draftEvent, switchedOff]) {
        const rsvp = await register(programme.event.id, userId);
        await prisma.agendaItem.create({ data: { rsvpId: rsvp.id, sessionId: programme.keynote.id } });
      }
      await register(unstarred.event.id, userId);
      const agendas = await loadAccountAgendas(userId);
      expect(agendas.map((agenda) => agenda.eventId)).toEqual([upcoming.event.id, later.event.id]);
      expect(agendas[0]).toMatchObject({ starredIds: [upcoming.keynote.id], orgSlug: `agenda-a-${suffix}`, eventSlug: upcoming.event.slug });
    });

    it("counts events with personal agendas turned on on the Adoption page", async () => {
      // "Recent" counts events that started in the last 90 days.
      const { event } = await makeProgramme({ startInDays: -1, agendaEnabled: false });
      const before = (await loadFeatureAdoption()).features.find((row) => row.key === "personalAgenda");
      expect(before).toBeDefined();
      await prisma.eventPage.update({ where: { eventId: event.id }, data: { agendaEnabled: true } });
      const after = (await loadFeatureAdoption()).features.find((row) => row.key === "personalAgenda")!;
      expect(after.recent).toBe((before!.recent ?? 0) + 1);
    });
  });

  describe("cascades, export and anonymising", () => {
    it("deletes stars with their registration and with their session", async () => {
      const { event, keynote, talk } = await makeProgramme();
      const rsvp = await register(event.id, null);
      const other = await register(event.id, null);
      await prisma.agendaItem.createMany({ data: [{ rsvpId: rsvp.id, sessionId: keynote.id }, { rsvpId: other.id, sessionId: keynote.id }, { rsvpId: other.id, sessionId: talk.id }] });
      await prisma.rSVP.delete({ where: { id: rsvp.id } });
      expect(await prisma.agendaItem.count({ where: { rsvpId: rsvp.id } })).toBe(0);
      await prisma.eventSession.delete({ where: { id: keynote.id } });
      expect(await starsOf(other.id)).toEqual([talk.id]);
    });

    it("puts starred sessions in the personal export and deletes them when the registration is anonymised", async () => {
      const userId = await makeUser("exporter");
      const { event, keynote } = await makeProgramme();
      const rsvp = await register(event.id, userId);
      await prisma.agendaItem.create({ data: { rsvpId: rsvp.id, sessionId: keynote.id } });
      const source = await loadAccountExportSource(userId);
      const exported = buildAccountDataExport(source!);
      expect(exported.registrations[0]).toMatchObject({ starredSessions: [{ session: "Opening keynote", startsAt: keynote.startDateTime.toISOString() }] });
      expect(JSON.stringify(exported)).not.toContain(keynote.id);
      await anonymiseRegistrations(prisma, [rsvp.id]);
      expect(await prisma.agendaItem.count({ where: { rsvpId: rsvp.id } })).toBe(0);
    });
  });

  describe("personal calendar feed", () => {
    it("adds the owner's starred sessions of confirmed registrations at live times, linking to session pages", async () => {
      const userId = await makeUser("feeder");
      const { event, keynote, talk, draft } = await makeProgramme();
      await prisma.eventSession.update({ where: { id: keynote.id }, data: { delayMinutes: 15 } });
      const waitlistedEvent = await makeProgramme();
      const cancelledEvent = await makeProgramme({ status: EventStatus.CANCELLED });
      const someoneElse = await makeProgramme();
      const switchedOff = await makeProgramme({ agendaEnabled: false });
      const confirmed = await register(event.id, userId);
      const switchedOffRsvp = await register(switchedOff.event.id, userId);
      const waitlisted = await register(waitlistedEvent.event.id, userId, RsvpStatus.WAITLISTED);
      const cancelled = await register(cancelledEvent.event.id, userId);
      const bobs = await register(someoneElse.event.id, ids.bob);
      await prisma.agendaItem.createMany({
        data: [
          { rsvpId: confirmed.id, sessionId: keynote.id },
          { rsvpId: confirmed.id, sessionId: talk.id },
          { rsvpId: confirmed.id, sessionId: draft.id },
          { rsvpId: waitlisted.id, sessionId: waitlistedEvent.keynote.id },
          { rsvpId: cancelled.id, sessionId: cancelledEvent.keynote.id },
          { rsvpId: bobs.id, sessionId: someoneElse.keynote.id },
          { rsvpId: switchedOffRsvp.id, sessionId: switchedOff.keynote.id },
        ],
      });
      const created = await createPersonalCalendarFeedForUser(userId, BASE);
      const token = created.ok ? created.data!.feedUrl.match(/\/cal\/([A-Za-z0-9_-]{43})\.ics$/)![1]! : "";
      const response = await personalRoute(new Request(`${BASE}/api/calendar/personal/${token}`), { params: Promise.resolve({ token }) });
      expect(response.status).toBe(200);
      const body = (await response.text()).replace(/\r\n /g, "");
      const uids = body.split("\r\n").filter((line) => line.startsWith("UID:")).map((line) => line.slice(4));
      expect(uids).toEqual(expect.arrayContaining([`yuyu-event-${event.id}`, `yuyu-session-${keynote.id}`, `yuyu-session-${talk.id}`]));
      for (const hidden of [draft.id, waitlistedEvent.keynote.id, cancelledEvent.keynote.id, someoneElse.keynote.id, switchedOff.keynote.id]) expect(uids).not.toContain(`yuyu-session-${hidden}`);
      expect(uids.filter((uid) => uid === `yuyu-session-${keynote.id}`)).toHaveLength(1);
      expect(body).toContain(`URL:${BASE}/agenda-a-${suffix}/${event.slug}/sessions/keynote`);
      // The keynote overran by 15 minutes, so the talk after it starts 15 minutes late.
      const stamp = (date: Date) => date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
      expect(body).toContain(`DTSTART:${stamp(keynote.startDateTime)}`);
      expect(body).toContain(`DTSTART:${stamp(new Date(talk.startDateTime.getTime() + 15 * 60_000))}`);
      expect(body).not.toContain(confirmed.checkInToken);
      expect(body).not.toContain("/ticket/");
    });
  });

  describe("mobile API", () => {
    it("reads and changes the caller's own agenda, with clashes, and nobody else's", async () => {
      const { event, keynote, talk, draft, workshop } = await makeProgramme();
      const adaRsvp = await register(event.id, ids.ada);
      const bobRsvp = await register(event.id, ids.bob);
      const ada = await signIn("ada");
      const bob = await signIn("bob");
      const path = (rsvpId: string, sessionId?: string) => `/api/mobile/v1/me/registrations/${rsvpId}/agenda${sessionId ? `/${sessionId}` : ""}`;

      const empty = await agendaRoute(request("GET", path(adaRsvp.id), ada), params({ rsvpId: adaRsvp.id }));
      expect(empty.status).toBe(200);
      expect(empty.headers.get("cache-control")).toBe("no-store");
      await expect(empty.json()).resolves.toEqual({ ok: true, data: { open: true, sessions: [] } });

      for (const sessionId of [keynote.id, workshop.id, talk.id]) {
        const starred = await starRoute(request("PUT", path(adaRsvp.id, sessionId), ada), params({ rsvpId: adaRsvp.id, sessionId }));
        expect(starred.status).toBe(200);
      }
      const read = await agendaRoute(request("GET", path(adaRsvp.id), ada), params({ rsvpId: adaRsvp.id }));
      const body = await read.json();
      expect(agendaDtoSchema.safeParse(body.data).success).toBe(true);
      expect(body.data.sessions.map((session: { id: string }) => session.id)).toEqual([keynote.id, workshop.id, talk.id]);
      const byId = Object.fromEntries(body.data.sessions.map((session: { id: string; clashesWith: string[] }) => [session.id, session.clashesWith]));
      expect(byId).toEqual({ [keynote.id]: [workshop.id], [workshop.id]: [keynote.id, talk.id], [talk.id]: [workshop.id] });

      const removed = await unstarRoute(request("DELETE", path(adaRsvp.id, workshop.id), ada), params({ rsvpId: adaRsvp.id, sessionId: workshop.id }));
      expect((await removed.json()).data.sessions.map((session: { id: string }) => session.id)).toEqual([keynote.id, talk.id]);

      // Someone else's registration, an unpublished session, no bearer.
      expect((await agendaRoute(request("GET", path(adaRsvp.id), bob), params({ rsvpId: adaRsvp.id }))).status).toBe(404);
      expect((await starRoute(request("PUT", path(adaRsvp.id, talk.id), bob), params({ rsvpId: adaRsvp.id, sessionId: talk.id }))).status).toBe(404);
      expect((await unstarRoute(request("DELETE", path(adaRsvp.id, talk.id), bob), params({ rsvpId: adaRsvp.id, sessionId: talk.id }))).status).toBe(404);
      const draftStar = await starRoute(request("PUT", path(bobRsvp.id, draft.id), bob), params({ rsvpId: bobRsvp.id, sessionId: draft.id }));
      expect(draftStar.status).toBe(404);
      await expect(draftStar.json()).resolves.toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
      expect((await agendaRoute(request("GET", path(adaRsvp.id)), params({ rsvpId: adaRsvp.id }))).status).toBe(401);
      expect(await starsOf(adaRsvp.id)).toEqual([keynote.id, talk.id].sort());
      expect(await starsOf(bobRsvp.id)).toEqual([]);
    });

    it("counts a session's own overrun as a clash with another track's next session", async () => {
      const { event, keynote, talk } = await makeProgramme();
      // The keynote (main hall, one hour) overran by 30 minutes; a workshop-room session starts at its planned end.
      await prisma.eventSession.update({ where: { id: keynote.id }, data: { delayMinutes: 30 } });
      const afternoon = await prisma.eventSession.create({
        data: { eventId: event.id, trackId: (await prisma.eventScheduleTrack.findFirstOrThrow({ where: { eventId: event.id, name: "Workshop room" } })).id, slug: "afternoon", title: "Afternoon demo", startDateTime: keynote.endDateTime, endDateTime: new Date(keynote.endDateTime.getTime() + 30 * 60_000), visibility: ContentVisibility.PUBLISHED, type: "Talk" },
      });
      const rsvp = await register(event.id, ids.ada);
      await prisma.agendaItem.createMany({ data: [keynote.id, talk.id, afternoon.id].map((sessionId) => ({ rsvpId: rsvp.id, sessionId })) });
      const ada = await signIn("ada");
      const read = await agendaRoute(request("GET", `/api/mobile/v1/me/registrations/${rsvp.id}/agenda`, ada), params({ rsvpId: rsvp.id }));
      const body = await read.json();
      const byId = Object.fromEntries(body.data.sessions.map((session: { id: string; clashesWith: string[] }) => [session.id, session.clashesWith]));
      // The talk after the keynote in the same track is pushed back 30 minutes, so only the other track clashes.
      expect(byId).toEqual({ [keynote.id]: [afternoon.id], [afternoon.id]: [keynote.id], [talk.id]: [] });
      const keynoteDto = body.data.sessions.find((session: { id: string }) => session.id === keynote.id);
      expect(keynoteDto.endDateTime).toBe(keynote.endDateTime.toISOString());
    });

    it("answers a closed agenda for an event that isn't live and refuses to star there", async () => {
      const { event, keynote } = await makeProgramme({ status: EventStatus.HIDDEN });
      const rsvp = await register(event.id, ids.ada);
      const ada = await signIn("ada");
      const read = await agendaRoute(request("GET", `/api/mobile/v1/me/registrations/${rsvp.id}/agenda`, ada), params({ rsvpId: rsvp.id }));
      await expect(read.json()).resolves.toEqual({ ok: true, data: { open: false, sessions: [] } });
      const star = await starRoute(request("PUT", `/api/mobile/v1/me/registrations/${rsvp.id}/agenda/${keynote.id}`, ada), params({ rsvpId: rsvp.id, sessionId: keynote.id }));
      expect(star.status).toBe(409);
      await expect(star.json()).resolves.toMatchObject({ ok: false, error: { code: "CONFLICT" } });
    });
  });
});
