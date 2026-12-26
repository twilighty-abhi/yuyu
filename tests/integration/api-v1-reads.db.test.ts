import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ContentVisibility, EventGroupRole, EventStatus, RegistrationMode, RsvpStatus, type RegistrationFieldType } from "@prisma/client";

// Never let an ambient Redis leak into this suite: the per-client limit counts in memory.
process.env.REDIS_URL = "";
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: vi.fn() }));
// The routes share their files with the write handlers, which reach the core mutations and Auth.js.
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

import { prisma } from "@/lib/db";
import { generateApiCredential } from "@/lib/api/v1/credentials";
import { getApiEvent } from "@/lib/api/v1/events";
import { getApiSeries, listApiSeries, listApiSeriesDates } from "@/lib/api/v1/series";
import { listApiSessions, listApiSpeakers } from "@/lib/api/v1/programme";
import { listApiTeams } from "@/lib/api/v1/teams";
import { getApiFeedbackSummary } from "@/lib/api/v1/feedback";
import { decodeCursor, decodeOrderCursor, encodeCursor } from "@/lib/api/v1/pagination";
import { GET as eventRoute } from "@/app/api/v1/events/[eventId]/route";
import { GET as seriesListRoute } from "@/app/api/v1/series/route";
import { GET as seriesRoute } from "@/app/api/v1/series/[seriesId]/route";
import { GET as seriesDatesRoute } from "@/app/api/v1/series/[seriesId]/dates/route";
import { GET as sessionsRoute } from "@/app/api/v1/events/[eventId]/sessions/route";
import { GET as speakersRoute } from "@/app/api/v1/events/[eventId]/speakers/route";
import { GET as teamsRoute } from "@/app/api/v1/events/[eventId]/teams/route";
import { GET as feedbackRoute } from "@/app/api/v1/events/[eventId]/feedback/route";

/*
 * Machine API reads without personal data (docs/API.md): series and dates,
 * the published programme, teams without members and feedback totals.
 * Every read is tenant-bound, behind its own scope, and leaves out
 * drafts, tokens, contact details and written answers.
 */

const suffix = randomUUID().replace(/-/g, "");
const SECRET_EMAIL = `private-${suffix}@example.test`;
const SECRET_TEXT = `A private written answer ${suffix}`;
let orgA: string;
let orgB: string;
let groupId: string;
let groupedEvent: string;
let programmeEvent: string;
let teamEvent: string;
let feedbackEvent: string;
let plainEvent: string;
let eventB: string;
let seriesA: string;
let seriesB: string;
let draftSessionTitle: string;
const credentials: Record<string, string> = {};

const base = { startDateTime: new Date("2030-03-01T09:00:00Z"), endDateTime: new Date("2030-03-01T18:00:00Z"), timezone: "UTC", status: EventStatus.PUBLISHED };

async function client(name: string, scopes: string[], organisationId = orgA) {
  const apiClient = await prisma.apiClient.create({ data: { organisationId, name, scopes: { create: scopes.map((scope) => ({ scope })) } } });
  const id = `cr${randomUUID().replace(/-/g, "").slice(0, 30)}`;
  const credential = generateApiCredential(id);
  await prisma.apiCredential.create({ data: { id, apiClientId: apiClient.id, name: "Primary", secretHash: credential.secretHash } });
  credentials[name] = credential.token;
}

function call<P extends Record<string, string>>(
  route: (request: Request, context: { params: Promise<P> }) => Promise<Response>,
  path: string,
  params: P,
  token: string,
) {
  return route(new Request(`https://yuyu.test${path}`, { headers: { Authorization: `Bearer ${token}` } }), { params: Promise.resolve(params) });
}

describe.sequential("machine API reads without personal data", () => {
  beforeAll(async () => {
    const [a, b] = await Promise.all([
      prisma.organisation.create({ data: { name: "API reads A", slug: `api-reads-a-${suffix}` } }),
      prisma.organisation.create({ data: { name: "API reads B", slug: `api-reads-b-${suffix}` } }),
    ]);
    orgA = a.id;
    orgB = b.id;

    const group = await prisma.eventGroup.create({ data: { organisationId: orgA, title: "Weekend", slug: `weekend-${suffix}`, startDateTime: base.startDateTime, endDateTime: base.endDateTime, timezone: "UTC" } });
    groupId = group.id;
    const events = await Promise.all([
      prisma.event.create({ data: { ...base, organisationId: orgA, title: "Grouped", slug: `grouped-${suffix}`, eventGroupId: group.id, groupRole: EventGroupRole.ACTIVITY } }),
      prisma.event.create({ data: { ...base, organisationId: orgA, title: "Programme", slug: `programme-${suffix}`, status: EventStatus.DRAFT } }),
      prisma.event.create({ data: { ...base, organisationId: orgA, title: "Teams", slug: `teams-${suffix}`, registrationMode: RegistrationMode.TEAM, teamMaxSize: 4 } }),
      prisma.event.create({ data: { ...base, organisationId: orgA, title: "Feedback", slug: `feedback-${suffix}` } }),
      prisma.event.create({ data: { ...base, organisationId: orgA, title: "Plain", slug: `plain-${suffix}` } }),
      prisma.event.create({ data: { ...base, organisationId: orgB, title: "Other tenant", slug: `other-${suffix}` } }),
    ]);
    [groupedEvent, programmeEvent, teamEvent, feedbackEvent, plainEvent, eventB] = events.map((event) => event.id) as [string, string, string, string, string, string];

    // Series: three dates in A, one series in B.
    const [sa, sb] = await Promise.all([
      prisma.eventSeries.create({ data: { organisationId: orgA, title: "Weekly", slug: `weekly-${suffix}`, recurrenceRule: "RRULE:FREQ=WEEKLY;COUNT=3", instanceDurationMs: 7_200_000, timezone: "UTC", status: EventStatus.PUBLISHED } }),
      prisma.eventSeries.create({ data: { organisationId: orgB, title: "Other weekly", slug: `other-weekly-${suffix}`, recurrenceRule: "RRULE:FREQ=WEEKLY;COUNT=1", timezone: "UTC" } }),
    ]);
    seriesA = sa.id;
    seriesB = sb.id;
    await prisma.eventInstance.createMany({ data: [
      { eventSeriesId: seriesA, startDateTime: new Date("2030-01-19T10:00:00Z"), endDateTime: new Date("2030-01-19T12:00:00Z") },
      { eventSeriesId: seriesA, startDateTime: new Date("2030-01-05T10:00:00Z"), endDateTime: new Date("2030-01-05T12:00:00Z") },
      { eventSeriesId: seriesA, startDateTime: new Date("2030-01-12T10:00:00Z"), endDateTime: new Date("2030-01-12T12:00:00Z") },
      { eventSeriesId: seriesB, startDateTime: new Date("2030-01-05T10:00:00Z"), endDateTime: new Date("2030-01-05T11:00:00Z") },
    ] });
    await prisma.seriesInvite.create({ data: { eventSeriesId: seriesA, email: SECRET_EMAIL } });

    // Programme: two published sessions in one track (the first runs late), one draft session; one published, one draft speaker.
    const track = await prisma.eventScheduleTrack.create({ data: { eventId: programmeEvent, name: "Main hall" } });
    const [speakerOne, speakerTwo, draftSpeaker] = await Promise.all([
      prisma.eventSpeaker.create({ data: { eventId: programmeEvent, name: "Published speaker", slug: "published", headline: "Maker", visibility: ContentVisibility.PUBLISHED, sortOrder: 1 } }),
      prisma.eventSpeaker.create({ data: { eventId: programmeEvent, name: "Second speaker", slug: "second", visibility: ContentVisibility.PUBLISHED, sortOrder: 2 } }),
      prisma.eventSpeaker.create({ data: { eventId: programmeEvent, name: `Unannounced speaker ${suffix}`, slug: "draft", visibility: ContentVisibility.DRAFT, sortOrder: 0 } }),
    ]);
    draftSessionTitle = `Unannounced session ${suffix}`;
    const [opening, , draftSession] = await Promise.all([
      prisma.eventSession.create({ data: { eventId: programmeEvent, trackId: track.id, title: "Opening", slug: "opening", startDateTime: new Date("2030-03-01T09:00:00Z"), endDateTime: new Date("2030-03-01T09:30:00Z"), delayMinutes: 15, visibility: ContentVisibility.PUBLISHED } }),
      prisma.eventSession.create({ data: { eventId: programmeEvent, trackId: track.id, title: "Workshop", slug: "workshop", startDateTime: new Date("2030-03-01T09:30:00Z"), endDateTime: new Date("2030-03-01T10:30:00Z"), visibility: ContentVisibility.PUBLISHED } }),
      prisma.eventSession.create({ data: { eventId: programmeEvent, trackId: track.id, title: draftSessionTitle, slug: "draft", startDateTime: new Date("2030-03-01T11:00:00Z"), endDateTime: new Date("2030-03-01T12:00:00Z"), visibility: ContentVisibility.DRAFT } }),
    ]);
    await prisma.eventSessionSpeaker.createMany({ data: [
      { eventSessionId: opening.id, speakerId: speakerOne.id, sortOrder: 0 },
      { eventSessionId: opening.id, speakerId: draftSpeaker.id, sortOrder: 1 },
      { eventSessionId: draftSession.id, speakerId: speakerTwo.id, sortOrder: 0 },
    ] });

    // Teams: a confirmed team of two and a pending team of one, with contact data that must not leak.
    const [confirmed, pending] = await Promise.all([
      prisma.team.create({ data: { eventId: teamEvent, name: "Lanterns", nameKey: `lanterns-${suffix}`, status: RsvpStatus.CONFIRMED, joinToken: `join-${suffix}-1`, manageTokenHash: `hash-${suffix}-1` } }),
      prisma.team.create({ data: { eventId: teamEvent, name: "Owls", nameKey: `owls-${suffix}`, status: RsvpStatus.PENDING_APPROVAL, joinToken: `join-${suffix}-2`, manageTokenHash: `hash-${suffix}-2`, lookingForMembers: true } }),
    ]);
    await prisma.rSVP.createMany({ data: [
      { eventId: teamEvent, attendeeKey: `guest:${SECRET_EMAIL}`, guestEmail: SECRET_EMAIL, guestName: "Team member one", status: RsvpStatus.CONFIRMED, teamId: confirmed.id },
      { eventId: teamEvent, attendeeKey: `guest:two-${suffix}@example.test`, guestEmail: `two-${suffix}@example.test`, guestName: "Team member two", status: RsvpStatus.CONFIRMED, teamId: confirmed.id },
      { eventId: teamEvent, attendeeKey: `guest:three-${suffix}@example.test`, guestEmail: `three-${suffix}@example.test`, guestName: "Team member three", status: RsvpStatus.PENDING_APPROVAL, teamId: pending.id },
    ] });

    // Feedback: a rating, a choice, a number and a free-text question; one response is linked to a registration with a certificate.
    const form = await prisma.eventFeedbackForm.create({ data: { eventId: feedbackEvent, isOpen: true, certificateEnabled: true } });
    const [rating, choice, number, text] = await Promise.all([
      prisma.eventFeedbackField.create({ data: { formId: form.id, key: "overall", label: "Overall", type: "RADIO", options: ["1", "2", "3", "4", "5"], sortOrder: 0 } }),
      prisma.eventFeedbackField.create({ data: { formId: form.id, key: "topics", label: "Topics", type: "MULTI_SELECT", options: ["Electronics", "Woodwork"], sortOrder: 1 } }),
      prisma.eventFeedbackField.create({ data: { formId: form.id, key: "hours", label: "Hours", type: "NUMBER", sortOrder: 2 } }),
      prisma.eventFeedbackField.create({ data: { formId: form.id, key: "comments", label: "Comments", type: "TEXTAREA", sortOrder: 3 } }),
    ]);
    const rsvp = await prisma.rSVP.create({ data: { eventId: feedbackEvent, attendeeKey: `guest:fb-${suffix}`, guestEmail: SECRET_EMAIL, guestName: "Feedback giver", status: RsvpStatus.CONFIRMED } });
    const answer = (field: { id: string; key: string; label: string; type: RegistrationFieldType }, value: { valueText?: string; valueNumber?: number }) =>
      ({ fieldId: field.id, fieldKey: field.key, fieldLabel: field.label, fieldType: field.type, ...value });
    await prisma.eventFeedbackResponse.create({ data: { formId: form.id, rsvpId: rsvp.id, certificateToken: `cert-${suffix}`, submittedAt: new Date("2030-03-02T08:00:00Z"), answers: { create: [
      answer(rating, { valueText: "5" }), answer(choice, { valueText: "Electronics" }), answer(choice, { valueText: "Woodwork" }), answer(number, { valueNumber: 2 }), answer(text, { valueText: SECRET_TEXT }),
    ] } } });
    await prisma.eventFeedbackResponse.create({ data: { formId: form.id, submittedAt: new Date("2030-03-02T07:00:00Z"), answers: { create: [
      answer(rating, { valueText: "3" }), answer(choice, { valueText: SECRET_TEXT }), answer(number, { valueNumber: 6 }),
    ] } } });

    await Promise.all([
      client("all", ["events:read", "series:read", "programme:read", "teams:read", "feedback:read"]),
      client("events", ["events:read"]),
      client("participants", ["participants:read", "participants:attendance:read"]),
    ]);
  });

  afterAll(async () => {
    if (groupedEvent) await prisma.event.update({ where: { id: groupedEvent }, data: { eventGroupId: null, groupRole: null } });
    if (groupId) await prisma.eventGroup.delete({ where: { id: groupId } });
    if (orgA) await prisma.organisation.delete({ where: { id: orgA } });
    if (orgB) await prisma.organisation.delete({ where: { id: orgB } });
    await prisma.$disconnect();
  });

  it("tells clients whether an event is grouped and how it registers", async () => {
    await expect(getApiEvent(orgA, groupedEvent)).resolves.toMatchObject({ data: { registrationMode: "INDIVIDUAL", eventGroup: { id: groupId, role: "ACTIVITY" } } });
    await expect(getApiEvent(orgA, teamEvent)).resolves.toMatchObject({ data: { registrationMode: "TEAM", eventGroup: null } });
  });

  it("reads series and their dates inside the organisation only", async () => {
    const list = await listApiSeries(orgA, 50, null);
    expect(list.data.map((series) => series.id)).toEqual([seriesA]);
    expect(list.data[0]).toMatchObject({ durationMinutes: 120, recurrenceRule: "RRULE:FREQ=WEEKLY;COUNT=3" });
    expect(JSON.stringify(list)).not.toContain(SECRET_EMAIL);
    await expect(getApiSeries(orgA, seriesB)).resolves.toBeNull();
    await expect(listApiSeriesDates(orgA, seriesB, { limit: 10, cursor: null })).resolves.toBeNull();
  });

  it("pages through series dates earliest first and filters on start time", async () => {
    const first = await listApiSeriesDates(orgA, seriesA, { limit: 2, cursor: null });
    expect(first?.data.map((date) => date.startDateTime)).toEqual(["2030-01-05T10:00:00.000Z", "2030-01-12T10:00:00.000Z"]);
    const second = await listApiSeriesDates(orgA, seriesA, { limit: 2, cursor: decodeCursor(first?.pagination.nextCursor ?? undefined) });
    expect(second?.data.map((date) => date.startDateTime)).toEqual(["2030-01-19T10:00:00.000Z"]);
    expect(second?.pagination.nextCursor).toBeNull();
    const filtered = await listApiSeriesDates(orgA, seriesA, { limit: 10, cursor: null, from: "2030-01-12T10:00:00.000Z", to: "2030-01-19T10:00:00.000Z" });
    expect(filtered?.data.map((date) => date.startDateTime)).toEqual(["2030-01-12T10:00:00.000Z"]);
  });

  it("returns only published sessions, with published speakers and carried lateness", async () => {
    const sessions = await listApiSessions(orgA, programmeEvent, 50, null);
    expect(sessions?.data.map((session) => session.title)).toEqual(["Opening", "Workshop"]);
    const [opening, workshop] = sessions!.data;
    expect(opening?.speakerIds).toHaveLength(1);
    expect(workshop?.effectiveStartDateTime).toBe("2030-03-01T09:45:00.000Z");
    expect(JSON.stringify(sessions)).not.toContain(draftSessionTitle);
    expect(JSON.stringify(sessions)).not.toContain("visibility");

    const page = await listApiSessions(orgA, programmeEvent, 1, null);
    expect(page?.data.map((session) => session.title)).toEqual(["Opening"]);
    const next = await listApiSessions(orgA, programmeEvent, 1, decodeCursor(page?.pagination.nextCursor ?? undefined));
    expect(next?.data.map((session) => session.title)).toEqual(["Workshop"]);
    expect(next?.pagination.nextCursor).toBeNull();
    await expect(listApiSessions(orgB, programmeEvent, 50, null)).resolves.toBeNull();
  });

  it("reads the full public fields only for the sessions on the page", async () => {
    const findMany = vi.spyOn(prisma.eventSession, "findMany");
    try {
      const page = await listApiSessions(orgA, programmeEvent, 1, null);
      expect(page?.data.map((session) => session.title)).toEqual(["Opening"]);
      const [timings, details] = findMany.mock.calls.map(([args]) => args);
      expect(Object.keys(timings?.select ?? {})).not.toContain("descriptionHtml");
      expect(details?.where?.id).toEqual({ in: [page!.data[0]!.id] });
    } finally {
      findMany.mockRestore();
    }
  });

  it("returns only published speakers in the organiser's order, linked to published sessions", async () => {
    const speakers = await listApiSpeakers(orgA, programmeEvent, 1, null);
    expect(speakers?.data.map((speaker) => speaker.name)).toEqual(["Published speaker"]);
    expect(speakers?.data[0]?.sessionIds).toHaveLength(1);
    const next = await listApiSpeakers(orgA, programmeEvent, 1, decodeOrderCursor(speakers?.pagination.nextCursor ?? undefined));
    expect(next?.data.map((speaker) => speaker.name)).toEqual(["Second speaker"]);
    // Their only session is a draft, so it is not linked.
    expect(next?.data[0]?.sessionIds).toEqual([]);
    expect(next?.pagination.nextCursor).toBeNull();
    const all = await listApiSpeakers(orgA, programmeEvent, 50, null);
    expect(JSON.stringify(all)).not.toContain(`Unannounced speaker ${suffix}`);
    await expect(listApiSpeakers(orgB, programmeEvent, 50, null)).resolves.toBeNull();
  });

  it("lists teams with size and status but no member details or tokens", async () => {
    const teams = await listApiTeams(orgA, teamEvent, { limit: 50, cursor: null });
    expect(teams?.data.map((team) => [team.name, team.status, team.memberCount, team.lookingForMembers]).sort()).toEqual([
      ["Lanterns", "CONFIRMED", 2, false],
      ["Owls", "PENDING_APPROVAL", 1, true],
    ]);
    const serialized = JSON.stringify(teams);
    for (const secret of [SECRET_EMAIL, "Team member one", `join-${suffix}`, `hash-${suffix}`]) expect(serialized).not.toContain(secret);
    const confirmed = await listApiTeams(orgA, teamEvent, { limit: 50, cursor: null, status: RsvpStatus.CONFIRMED });
    expect(confirmed?.data.map((team) => team.name)).toEqual(["Lanterns"]);
    await expect(listApiTeams(orgA, plainEvent, { limit: 50, cursor: null })).resolves.toMatchObject({ data: [], pagination: { nextCursor: null } });
    await expect(listApiTeams(orgB, teamEvent, { limit: 50, cursor: null })).resolves.toBeNull();
  });

  it("summarises feedback without written answers or who answered", async () => {
    const summary = await getApiFeedbackSummary(orgA, feedbackEvent);
    expect(summary?.data).toMatchObject({ hasForm: true, isOpen: true, responseCount: 2, lastResponseAt: "2030-03-02T08:00:00.000Z" });
    const byKey = new Map(summary!.data.questions.map((question) => [question.key, question]));
    expect(byKey.get("overall")).toMatchObject({ answered: 2, numeric: { average: 4, min: 3, max: 5 } });
    expect(byKey.get("topics")).toMatchObject({ answered: 2, choices: [{ label: "Electronics", count: 1 }, { label: "Woodwork", count: 1 }, { label: "Other", count: 1 }] });
    expect(byKey.get("hours")).toMatchObject({ answered: 2, numeric: { average: 4, min: 2, max: 6 } });
    expect(byKey.get("comments")).toEqual({ key: "comments", label: "Comments", type: "TEXTAREA", answered: 1, choices: null, numeric: null });
    const serialized = JSON.stringify(summary);
    for (const secret of [SECRET_TEXT, SECRET_EMAIL, `cert-${suffix}`, "Feedback giver"]) expect(serialized).not.toContain(secret);

    await expect(getApiFeedbackSummary(orgA, plainEvent)).resolves.toEqual({ data: { hasForm: false, isOpen: false, responseCount: 0, lastResponseAt: null, questions: [] } });
    await expect(getApiFeedbackSummary(orgB, feedbackEvent)).resolves.toBeNull();
  });

  it("puts every new read behind its own scope", async () => {
    const routes = [
      () => call(seriesListRoute, "/api/v1/series", {}, credentials.events!),
      () => call(seriesRoute, `/api/v1/series/${seriesA}`, { seriesId: seriesA }, credentials.events!),
      () => call(seriesDatesRoute, `/api/v1/series/${seriesA}/dates`, { seriesId: seriesA }, credentials.events!),
      () => call(sessionsRoute, `/api/v1/events/${programmeEvent}/sessions`, { eventId: programmeEvent }, credentials.events!),
      () => call(speakersRoute, `/api/v1/events/${programmeEvent}/speakers`, { eventId: programmeEvent }, credentials.events!),
      () => call(teamsRoute, `/api/v1/events/${teamEvent}/teams`, { eventId: teamEvent }, credentials.participants!),
      () => call(feedbackRoute, `/api/v1/events/${feedbackEvent}/feedback`, { eventId: feedbackEvent }, credentials.participants!),
    ];
    for (const request of routes) {
      const response = await request();
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({ error: { code: "INSUFFICIENT_SCOPE", message: expect.any(String) } });
    }
  });

  it("answers another organisation's ids exactly like missing ones", async () => {
    const token = credentials.all!;
    const pairs: Array<[() => Promise<Response>, () => Promise<Response>]> = [
      [() => call(seriesRoute, `/api/v1/series/${seriesB}`, { seriesId: seriesB }, token), () => call(seriesRoute, "/api/v1/series/missing", { seriesId: "missing" }, token)],
      [() => call(seriesDatesRoute, `/api/v1/series/${seriesB}/dates`, { seriesId: seriesB }, token), () => call(seriesDatesRoute, "/api/v1/series/missing/dates", { seriesId: "missing" }, token)],
      [() => call(sessionsRoute, `/api/v1/events/${eventB}/sessions`, { eventId: eventB }, token), () => call(sessionsRoute, "/api/v1/events/missing/sessions", { eventId: "missing" }, token)],
      [() => call(speakersRoute, `/api/v1/events/${eventB}/speakers`, { eventId: eventB }, token), () => call(speakersRoute, "/api/v1/events/missing/speakers", { eventId: "missing" }, token)],
      [() => call(teamsRoute, `/api/v1/events/${eventB}/teams`, { eventId: eventB }, token), () => call(teamsRoute, "/api/v1/events/missing/teams", { eventId: "missing" }, token)],
      [() => call(feedbackRoute, `/api/v1/events/${eventB}/feedback`, { eventId: eventB }, token), () => call(feedbackRoute, "/api/v1/events/missing/feedback", { eventId: "missing" }, token)],
    ];
    for (const [crossTenant, missing] of pairs) {
      const [a, b] = await Promise.all([crossTenant(), missing()]);
      expect(a.status).toBe(404);
      expect(b.status).toBe(404);
      expect(await a.json()).toEqual(await b.json());
    }
  });

  it("serves the new reads over the route handlers with strict, no-store responses", async () => {
    const token = credentials.all!;
    const event = await call(eventRoute, `/api/v1/events/${groupedEvent}`, { eventId: groupedEvent }, token);
    expect(event.status).toBe(200);
    await expect(event.json()).resolves.toMatchObject({ data: { eventGroup: { id: groupId, role: "ACTIVITY" } } });

    const list = await call(seriesListRoute, "/api/v1/series?limit=1", {}, token);
    expect(list.status).toBe(200);
    expect(list.headers.get("cache-control")).toBe("no-store");

    // A timestamp cursor from another collection is refused by the speakers' order cursor.
    const timestampCursor = encodeCursor(new Date("2030-01-01T00:00:00.000Z"), "x");
    const badCursor = await call(speakersRoute, `/api/v1/events/${programmeEvent}/speakers?cursor=${timestampCursor}`, { eventId: programmeEvent }, token);
    expect(badCursor.status).toBe(400);

    const unknownParameter = await call(feedbackRoute, `/api/v1/events/${feedbackEvent}/feedback?include=answers`, { eventId: feedbackEvent }, token);
    expect(unknownParameter.status).toBe(400);
    const badRange = await call(seriesDatesRoute, `/api/v1/series/${seriesA}/dates?from=2030-02-01T00:00:00.000Z&to=2030-01-01T00:00:00.000Z`, { seriesId: seriesA }, token);
    expect(badRange.status).toBe(400);
    const otherTenantParameter = await call(teamsRoute, `/api/v1/events/${teamEvent}/teams?organisationId=${orgB}`, { eventId: teamEvent }, token);
    expect(otherTenantParameter.status).toBe(400);

    const feedback = await call(feedbackRoute, `/api/v1/events/${feedbackEvent}/feedback`, { eventId: feedbackEvent }, token);
    expect(feedback.status).toBe(200);
    expect(await feedback.text()).not.toContain(SECRET_TEXT);
  });
});
