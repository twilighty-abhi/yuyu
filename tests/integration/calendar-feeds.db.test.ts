import { createHash, randomUUID } from "node:crypto";
import { ContentVisibility, EventPrivacyType, EventStatus, MembershipRole, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
  notFound: () => {
    throw new Error("not-found");
  },
}));

import { prisma } from "@/lib/db";
import { createPersonalCalendarFeed, revokePersonalCalendarFeed } from "@/app/actions/calendar-feed";
import { loadPersonalCalendarFeedStatus } from "@/lib/core/calendarFeeds";
import { loadFeatureAdoption } from "@/lib/featureAdoption";
import { GET as organisationRoute } from "@/app/api/calendar/organisation/[orgSlug]/route";
import { GET as programmeRoute } from "@/app/api/calendar/programme/[orgSlug]/[eventSlug]/route";
import { GET as eventRoute } from "@/app/api/calendar/event/[orgSlug]/[eventSlug]/route";
import { GET as instanceRoute } from "@/app/api/calendar/instance/[orgSlug]/[instanceId]/route";
import { GET as personalRoute } from "@/app/api/calendar/personal/[token]/route";
import { GET as ticketCalendarRoute } from "@/app/api/ticket/[token]/calendar/route";

const BASE = "https://events.example.test";
const DAY = 24 * 60 * 60_000;
const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const userIds: string[] = [];
let orgAId = "";
let orgASlug = "";
let orgBId = "";
let orgBSlug = "";
let ownerId = "";
let guestId = "";
let otherGuestId = "";
let invitedId = "";
let counter = 0;

type EventOptions = {
  organisationId?: string;
  status?: EventStatus;
  privacyType?: EventPrivacyType;
  listedPublicly?: boolean;
  released?: boolean | null;
  startInDays?: number;
  isOnline?: boolean;
  location?: string;
};

async function makeEvent(options: EventOptions = {}) {
  counter += 1;
  const status = options.status ?? EventStatus.PUBLISHED;
  const start = new Date(Date.now() + (options.startInDays ?? 10) * DAY);
  const event = await prisma.event.create({
    data: {
      organisationId: options.organisationId ?? orgAId,
      title: `Feed event ${counter}`,
      slug: `feed-${counter}-${suffix}`,
      description: `About feed event ${counter}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 3 * 60 * 60_000),
      timezone: "Europe/London",
      status,
      privacyType: options.privacyType ?? EventPrivacyType.PUBLIC,
      listedPublicly: options.listedPublicly ?? false,
      isOnline: options.isOnline ?? false,
      location: options.location ?? "Hall 1",
    },
  });
  const released = options.released === undefined ? status === EventStatus.PUBLISHED : options.released;
  if (released !== null) await prisma.eventPage.create({ data: { eventId: event.id, isPublished: released } });
  return event;
}

async function makeSeries(privacyType: EventPrivacyType = EventPrivacyType.PUBLIC, status: EventStatus = EventStatus.PUBLISHED, organisationId = orgAId) {
  counter += 1;
  const series = await prisma.eventSeries.create({
    data: { organisationId, title: `Series ${counter}`, slug: `series-${counter}-${suffix}`, recurrenceRule: "FREQ=WEEKLY", timezone: "Europe/London", privacyType, status },
  });
  const start = new Date(Date.now() + 5 * DAY);
  const instance = await prisma.eventInstance.create({ data: { eventSeriesId: series.id, startDateTime: start, endDateTime: new Date(start.getTime() + 60 * 60_000) } });
  return { series, instance };
}

async function register(target: { eventId?: string; eventInstanceId?: string }, userId: string | null, status: RsvpStatus = RsvpStatus.CONFIRMED) {
  counter += 1;
  const email = `feed-guest-${counter}-${suffix}@example.test`;
  return prisma.rSVP.create({
    data: { ...target, userId, guestEmail: userId ? null : email, attendeeKey: userId ? `user:${userId}` : `guest:${email}`, status },
  });
}

const call = <C,>(route: (request: Request, context: C) => Promise<Response>, path: string, params: Record<string, string>, headers: Record<string, string> = {}) =>
  route(new Request(`${BASE}${path}`, { headers }), { params: Promise.resolve(params) } as C);

const orgFeed = (slug: string, headers: Record<string, string> = {}) => call(organisationRoute, `/api/calendar/organisation/${slug}`, { orgSlug: slug }, headers);
const programmeFeed = (orgSlug: string, eventSlug: string) => call(programmeRoute, `/api/calendar/programme/${orgSlug}/${eventSlug}`, { orgSlug, eventSlug });
const eventIcs = (orgSlug: string, eventSlug: string) => call(eventRoute, `/api/calendar/event/${orgSlug}/${eventSlug}`, { orgSlug, eventSlug });
const instanceIcs = (orgSlug: string, instanceId: string) => call(instanceRoute, `/api/calendar/instance/${orgSlug}/${instanceId}`, { orgSlug, instanceId });
const personalFeed = (token: string, headers: Record<string, string> = {}) => call(personalRoute, `/api/calendar/personal/${token}`, { token }, headers);
const ticketIcs = (token: string) => call(ticketCalendarRoute, `/api/ticket/${token}/calendar`, { token });

async function expectNotFound(response: Response) {
  expect(response.status).toBe(404);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.text()).toBe("");
}

/** RFC 5545 folds long lines; read the feed with them joined again. */
async function feedText(response: Response) {
  return (await response.text()).replace(/\r\n /g, "");
}

function uids(body: string) {
  return body.split("\r\n").filter((line) => line.startsWith("UID:")).map((line) => line.slice(4));
}

function tokenFrom(feedUrl: string) {
  const match = feedUrl.match(/\/cal\/([A-Za-z0-9_-]{43})\.ics$/);
  expect(match, feedUrl).not.toBeNull();
  return match![1]!;
}

function as(userId: string) {
  identity.id = userId;
}

describe.sequential("calendar feeds", () => {
  beforeAll(async () => {
    vi.stubEnv("NEXT_PUBLIC_BASE_URL", BASE);
    orgASlug = `feeds-a-${suffix}`;
    orgBSlug = `feeds-b-${suffix}`;
    const [orgA, orgB] = await Promise.all([
      prisma.organisation.create({ data: { name: "Example Makers", slug: orgASlug } }),
      prisma.organisation.create({ data: { name: "Other Makers", slug: orgBSlug } }),
    ]);
    orgAId = orgA.id;
    orgBId = orgB.id;
    const users = await Promise.all(
      ["owner", "guest", "other", "invited"].map((label) => prisma.user.create({ data: { name: `Feed ${label}`, email: `feed-${label}-${suffix}@example.test`, emailVerified: new Date() } })),
    );
    [ownerId, guestId, otherGuestId, invitedId] = users.map((user) => user.id);
    userIds.push(...users.map((user) => user.id));
    await prisma.membership.create({ data: { userId: ownerId, organisationId: orgAId, role: MembershipRole.OWNER } });
  });

  beforeEach(() => {
    identity.id = "";
  });

  afterAll(async () => {
    const orgIds = [orgAId, orgBId].filter(Boolean);
    const events = await prisma.event.findMany({ where: { organisationId: { in: orgIds } }, select: { id: true } });
    await prisma.eventSession.deleteMany({ where: { eventId: { in: events.map((event) => event.id) } } });
    await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.auditEvent.deleteMany({ where: { actorUserId: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    vi.unstubAllEnvs();
    await prisma.$disconnect();
  });

  describe("organisation feed", () => {
    it("lists exactly the public listing in the window, with stable UIDs and public caching", async () => {
      const [listed, approvalListed, approvalUnlisted, hiddenLink, inviteOnly, draft, unreleased, cancelled, hiddenStatus, farAhead, longPast, otherOrg, online] = await Promise.all([
        makeEvent(),
        makeEvent({ privacyType: EventPrivacyType.APPROVAL_REQUIRED, listedPublicly: true }),
        makeEvent({ privacyType: EventPrivacyType.APPROVAL_REQUIRED }),
        makeEvent({ privacyType: EventPrivacyType.HIDDEN_LINK }),
        makeEvent({ privacyType: EventPrivacyType.INVITE_ONLY }),
        makeEvent({ status: EventStatus.DRAFT }),
        makeEvent({ released: false }),
        makeEvent({ status: EventStatus.CANCELLED }),
        makeEvent({ status: EventStatus.HIDDEN }),
        makeEvent({ startInDays: 400 }),
        makeEvent({ startInDays: -60 }),
        makeEvent({ organisationId: orgBId }),
        makeEvent({ isOnline: true, location: "https://meet.example.test/private-room" }),
      ]);
      const publicSeries = await makeSeries();
      const hiddenSeries = await makeSeries(EventPrivacyType.HIDDEN_LINK);
      const draftSeries = await makeSeries(EventPrivacyType.PUBLIC, EventStatus.DRAFT);

      const response = await orgFeed(orgASlug);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/calendar; charset=utf-8");
      expect(response.headers.get("cache-control")).toContain("public");
      expect(response.headers.get("content-disposition")).toBe(`inline; filename="${orgASlug}.ics"`);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      const body = await feedText(response);
      const listedUids = uids(body);
      expect(listedUids).toEqual(expect.arrayContaining([`yuyu-event-${listed.id}`, `yuyu-event-${approvalListed.id}`, `yuyu-event-${online.id}`, `yuyu-instance-${publicSeries.instance.id}`]));
      for (const hidden of [approvalUnlisted, hiddenLink, inviteOnly, draft, unreleased, cancelled, hiddenStatus, farAhead, longPast, otherOrg]) {
        expect(listedUids, hidden.title).not.toContain(`yuyu-event-${hidden.id}`);
        expect(body).not.toContain(hidden.title + "\r\n");
      }
      expect(listedUids).not.toContain(`yuyu-instance-${hiddenSeries.instance.id}`);
      expect(listedUids).not.toContain(`yuyu-instance-${draftSeries.instance.id}`);
      expect(body).toContain("X-WR-CALNAME:Example Makers");
      expect(body).toContain(`URL:${BASE}/${orgASlug}/${listed.slug}`);
      // An online event's stored location can be a join link: the public feed says Online.
      expect(body).not.toContain("meet.example.test");
    });

    it("answers a matching If-None-Match with 304 and an unknown organisation with the shared 404", async () => {
      const first = await orgFeed(orgASlug);
      const etag = first.headers.get("etag");
      expect(etag).toMatch(/^"[A-Za-z0-9_-]+"$/);
      const again = await orgFeed(orgASlug, { "if-none-match": etag! });
      expect(again.status).toBe(304);
      expect(again.headers.get("etag")).toBe(etag);
      expect(await again.text()).toBe("");
      await expectNotFound(await orgFeed(`missing-${suffix}`));
    });
  });

  describe("programme feed", () => {
    async function withSessions(options: EventOptions = {}) {
      const event = await makeEvent(options);
      const track = await prisma.eventScheduleTrack.create({ data: { eventId: event.id, name: "Main stage" } });
      const at = (minutes: number) => new Date(event.startDateTime.getTime() + minutes * 60_000);
      const opening = await prisma.eventSession.create({ data: { eventId: event.id, trackId: track.id, title: "Opening", slug: `opening-${counter}`, startDateTime: at(0), endDateTime: at(30), visibility: ContentVisibility.PUBLISHED, delayMinutes: 15 } });
      const keynote = await prisma.eventSession.create({ data: { eventId: event.id, trackId: track.id, title: "Keynote", slug: `keynote-${counter}`, startDateTime: at(30), endDateTime: at(60), visibility: ContentVisibility.PUBLISHED } });
      const secret = await prisma.eventSession.create({ data: { eventId: event.id, trackId: track.id, title: "Secret session", slug: `secret-${counter}`, startDateTime: at(60), endDateTime: at(90), visibility: ContentVisibility.DRAFT } });
      const shown = await prisma.eventSpeaker.create({ data: { eventId: event.id, name: "Ada Example", slug: `ada-${counter}`, visibility: ContentVisibility.PUBLISHED } });
      const hidden = await prisma.eventSpeaker.create({ data: { eventId: event.id, name: "Hidden Speaker", slug: `hidden-${counter}`, visibility: ContentVisibility.DRAFT } });
      await prisma.eventSessionSpeaker.createMany({ data: [{ eventSessionId: keynote.id, speakerId: shown.id }, { eventSessionId: keynote.id, speakerId: hidden.id, sortOrder: 1 }] });
      return { event, opening, keynote, secret };
    }

    it("lists published sessions at their live times, with published speakers only", async () => {
      const { event, opening, keynote, secret } = await withSessions();
      const response = await programmeFeed(orgASlug, event.slug);
      expect(response.status).toBe(200);
      const body = await feedText(response);
      expect(uids(body)).toEqual([`yuyu-session-${opening.id}`, `yuyu-session-${keynote.id}`]);
      expect(uids(body)).not.toContain(`yuyu-session-${secret.id}`);
      expect(body).toContain("With Ada Example");
      expect(body).not.toContain("Hidden Speaker");
      // The opening overran by 15 minutes, so the keynote starts 15 minutes late.
      const keynoteStart = new Date(keynote.startDateTime.getTime() + 15 * 60_000).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
      expect(body).toContain(`DTSTART:${keynoteStart}`);
      expect(body).toContain(`URL:${BASE}/${orgASlug}/${event.slug}/sessions/${keynote.slug}`);
    });

    it("serves a hidden-link event like its page, and refuses invite-only, draft, unreleased and cross-organisation paths", async () => {
      const hiddenLink = await withSessions({ privacyType: EventPrivacyType.HIDDEN_LINK });
      expect((await programmeFeed(orgASlug, hiddenLink.event.slug)).status).toBe(200);
      const inviteOnly = await withSessions({ privacyType: EventPrivacyType.INVITE_ONLY });
      const draft = await withSessions({ status: EventStatus.DRAFT });
      const unreleased = await withSessions({ released: false });
      const otherOrg = await withSessions({ organisationId: orgBId });
      for (const [org, slug] of [[orgASlug, inviteOnly.event.slug], [orgASlug, draft.event.slug], [orgASlug, unreleased.event.slug], [orgASlug, otherOrg.event.slug], [orgBSlug, hiddenLink.event.slug]] as const) {
        await expectNotFound(await programmeFeed(org, slug));
      }
      // Even for an invited, signed-in guest: the feed is public, so invite-only never has one.
      as(invitedId);
      await expectNotFound(await programmeFeed(orgASlug, inviteOnly.event.slug));
    });
  });

  describe("single event and series date downloads", () => {
    it("follows the event page's access rule and keeps private answers out of shared caches", async () => {
      const open = await makeEvent();
      const inviteOnly = await makeEvent({ privacyType: EventPrivacyType.INVITE_ONLY });
      const draft = await makeEvent({ status: EventStatus.DRAFT });
      await prisma.eventInvite.create({ data: { eventId: inviteOnly.id, email: `feed-invited-${suffix}@example.test` } });

      const response = await eventIcs(orgASlug, open.slug);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-disposition")).toBe(`attachment; filename="${open.slug}.ics"`);
      expect(response.headers.get("cache-control")).toContain("public");
      expect(await feedText(response)).toContain(`UID:yuyu-event-${open.id}`);

      await expectNotFound(await eventIcs(orgASlug, inviteOnly.slug));
      await expectNotFound(await eventIcs(orgASlug, draft.slug));
      await expectNotFound(await eventIcs(orgBSlug, open.slug));

      as(otherGuestId);
      await expectNotFound(await eventIcs(orgASlug, inviteOnly.slug));
      as(invitedId);
      const invited = await eventIcs(orgASlug, inviteOnly.slug);
      expect(invited.status).toBe(200);
      expect(invited.headers.get("cache-control")).toContain("no-store");
      as(ownerId);
      const preview = await eventIcs(orgASlug, draft.slug);
      expect(preview.status).toBe(200);
      expect(preview.headers.get("cache-control")).toContain("no-store");
    });

    it("serves a public series date and refuses an invite-only or another organisation's one", async () => {
      const open = await makeSeries();
      const inviteOnly = await makeSeries(EventPrivacyType.INVITE_ONLY);
      const response = await instanceIcs(orgASlug, open.instance.id);
      expect(response.status).toBe(200);
      expect(await feedText(response)).toContain(`UID:yuyu-instance-${open.instance.id}`);
      await expectNotFound(await instanceIcs(orgASlug, inviteOnly.instance.id));
      await expectNotFound(await instanceIcs(orgBSlug, open.instance.id));
      await expectNotFound(await instanceIcs(orgASlug, "unknown-instance"));
    });
  });

  describe("ticket download", () => {
    it("serves a confirmed registration without its ticket link, and refuses others", async () => {
      const event = await makeEvent({ isOnline: true, location: "https://meet.example.test/room" });
      const confirmed = await register({ eventId: event.id }, null);
      const waitlisted = await register({ eventId: event.id }, null, RsvpStatus.WAITLISTED);
      const response = await ticketIcs(confirmed.checkInToken);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      const body = await feedText(response);
      expect(body).toContain(`UID:yuyu-event-${event.id}`);
      expect(body).not.toContain(confirmed.checkInToken);
      expect(body).not.toContain("/ticket/");
      // The guest's own copy has the stored location, as on their ticket.
      expect(body).toContain("meet.example.test/room");
      await expectNotFound(await ticketIcs(waitlisted.checkInToken));
      await expectNotFound(await ticketIcs("not a token"));
      await expectNotFound(await ticketIcs("UnknownTicketToken123"));
    });
  });

  describe("personal feed", () => {
    it("stores only a digest, lists the owner's own confirmed registrations, and never a ticket link", async () => {
      const going = await makeEvent();
      const cancelled = await makeEvent();
      const draft = await makeEvent({ status: EventStatus.DRAFT });
      const waitlistedEvent = await makeEvent();
      const otherPersonsEvent = await makeEvent();
      const ended = await makeEvent({ startInDays: -90 });
      const { instance } = await makeSeries(EventPrivacyType.INVITE_ONLY);
      const rows = await Promise.all([
        register({ eventId: going.id }, guestId),
        register({ eventId: cancelled.id }, guestId),
        register({ eventId: draft.id }, guestId),
        register({ eventId: waitlistedEvent.id }, guestId, RsvpStatus.WAITLISTED),
        register({ eventId: otherPersonsEvent.id }, otherGuestId),
        register({ eventId: ended.id }, guestId),
        register({ eventInstanceId: instance.id }, guestId),
      ]);
      // Cancelling after registration: the feed shows it cancelled, without a page link.
      await prisma.event.update({ where: { id: cancelled.id }, data: { status: EventStatus.CANCELLED } });
      await prisma.eventPage.update({ where: { eventId: cancelled.id }, data: { isPublished: false } });

      as(guestId);
      expect(await loadPersonalCalendarFeedStatus(guestId)).toBeNull();
      const created = await createPersonalCalendarFeed();
      expect(created.ok).toBe(true);
      if (!created.ok || !created.data) throw new Error("no feed");
      expect(created.data.replaced).toBe(false);
      expect(created.data.feedUrl.startsWith(`${BASE}/cal/`)).toBe(true);
      const token = tokenFrom(created.data.feedUrl);

      const stored = await prisma.personalCalendarFeed.findUniqueOrThrow({ where: { userId: guestId } });
      expect(stored.tokenHash).toBe(createHash("sha256").update(token, "utf8").digest("hex"));
      expect(stored.tokenHash).not.toContain(token);
      expect(stored.lastUsedAt).toBeNull();

      const response = await personalFeed(token);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(response.headers.get("cache-control")).toContain("private");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("x-robots-tag")).toContain("noindex");
      const body = await feedText(response);
      const listed = uids(body);
      expect(listed).toEqual(expect.arrayContaining([`yuyu-event-${going.id}`, `yuyu-event-${cancelled.id}`, `yuyu-instance-${instance.id}`]));
      for (const hidden of [draft, waitlistedEvent, otherPersonsEvent, ended]) expect(listed, hidden.title).not.toContain(`yuyu-event-${hidden.id}`);
      expect(body).toContain(`URL:${BASE}/${orgASlug}/${going.slug}`);
      expect(body).toContain(`URL:${BASE}/${orgASlug}/i/${instance.id}`);
      const cancelledBlock = body.split("BEGIN:VEVENT").find((block) => block.includes(`yuyu-event-${cancelled.id}`))!;
      expect(cancelledBlock).toContain("STATUS:CANCELLED");
      expect(cancelledBlock).not.toContain("URL:");
      expect(cancelledBlock).toContain("SEQUENCE:1");
      for (const row of rows) expect(body).not.toContain(row.checkInToken);
      expect(body).not.toContain("/ticket/");
      expect((await prisma.personalCalendarFeed.findUniqueOrThrow({ where: { userId: guestId } })).lastUsedAt).not.toBeNull();

      // Audited without the token.
      const audits = await prisma.auditEvent.findMany({ where: { actorUserId: guestId, action: { startsWith: "CALENDAR_FEED_" } } });
      expect(audits.map((row) => row.action)).toEqual(["CALENDAR_FEED_CREATED"]);
      expect(JSON.stringify(audits)).not.toContain(token);
      expect(JSON.stringify(audits)).not.toContain(stored.tokenHash);
    });

    it("replaces and turns off a link so the old one 404s, and keeps each person to their own feed", async () => {
      as(guestId);
      const first = await createPersonalCalendarFeed();
      if (!first.ok || !first.data) throw new Error("no feed");
      const oldToken = tokenFrom(first.data.feedUrl);
      const second = await createPersonalCalendarFeed();
      if (!second.ok || !second.data) throw new Error("no feed");
      expect(second.data.replaced).toBe(true);
      const newToken = tokenFrom(second.data.feedUrl);
      expect(newToken).not.toBe(oldToken);
      await expectNotFound(await personalFeed(oldToken));
      expect((await personalFeed(newToken)).status).toBe(200);
      expect(await prisma.personalCalendarFeed.count({ where: { userId: guestId } })).toBe(1);

      // Another person's feed never lists this person's registrations.
      as(otherGuestId);
      const other = await createPersonalCalendarFeed();
      if (!other.ok || !other.data) throw new Error("no feed");
      const guestEvents = await prisma.rSVP.findMany({ where: { userId: guestId, eventId: { not: null } }, select: { eventId: true } });
      const otherBody = await feedText(await personalFeed(tokenFrom(other.data.feedUrl)));
      for (const row of guestEvents) expect(otherBody).not.toContain(`yuyu-event-${row.eventId}`);

      as(guestId);
      const off = await revokePersonalCalendarFeed();
      expect(off).toEqual({ ok: true, data: { removed: true } });
      await expectNotFound(await personalFeed(newToken));
      expect(await revokePersonalCalendarFeed()).toEqual({ ok: true, data: { removed: false } });
      expect(await loadPersonalCalendarFeedStatus(guestId)).toBeNull();
      const actions = (await prisma.auditEvent.findMany({ where: { actorUserId: guestId, action: { startsWith: "CALENDAR_FEED_" } }, orderBy: { createdAt: "asc" } })).map((row) => row.action);
      expect(actions.slice(-2)).toEqual(["CALENDAR_FEED_REPLACED", "CALENDAR_FEED_TURNED_OFF"]);
    });

    it("refuses malformed and unknown tokens, and signed-out callers of the actions", async () => {
      await expectNotFound(await personalFeed("short"));
      await expectNotFound(await personalFeed("A".repeat(43)));
      await expectNotFound(await personalFeed(`${"A".repeat(42)}%`));
      await expect(createPersonalCalendarFeed()).rejects.toThrow("redirect:/login");
      await expect(revokePersonalCalendarFeed()).rejects.toThrow("redirect:/login");
    });

    it("ends with one row when the first link is made twice at once", async () => {
      const user = await prisma.user.create({ data: { name: "Feed racer", email: `feed-racer-${suffix}@example.test` } });
      userIds.push(user.id);
      as(user.id);
      const results = await Promise.all([createPersonalCalendarFeed(), createPersonalCalendarFeed()]);
      expect(results.some((result) => result.ok)).toBe(true);
      expect(await prisma.personalCalendarFeed.count({ where: { userId: user.id } })).toBe(1);
      const row = await prisma.personalCalendarFeed.findUniqueOrThrow({ where: { userId: user.id } });
      const working = results.flatMap((result) => (result.ok && result.data ? [tokenFrom(result.data.feedUrl)] : []));
      const live = working.filter((token) => createHash("sha256").update(token, "utf8").digest("hex") === row.tokenHash);
      expect(live).toHaveLength(1);
    });

    it("is deleted with the account", async () => {
      const user = await prisma.user.create({ data: { name: "Feed leaver", email: `feed-leaver-${suffix}@example.test` } });
      as(user.id);
      const made = await createPersonalCalendarFeed();
      if (!made.ok || !made.data) throw new Error("no feed");
      await prisma.auditEvent.deleteMany({ where: { actorUserId: user.id } });
      await prisma.user.delete({ where: { id: user.id } });
      expect(await prisma.personalCalendarFeed.count({ where: { userId: user.id } })).toBe(0);
      await expectNotFound(await personalFeed(tokenFrom(made.data.feedUrl)));
    });
  });

  describe("calendar sequence trigger", () => {
    it("goes up by one when the time, place or status changes, and never for other edits", async () => {
      const event = await makeEvent();
      const sequence = async () => (await prisma.event.findUniqueOrThrow({ where: { id: event.id }, select: { calendarSequence: true } })).calendarSequence;
      expect(await sequence()).toBe(0);
      await prisma.event.update({ where: { id: event.id }, data: { title: "Renamed", description: "New words", capacity: 50 } });
      expect(await sequence()).toBe(0);
      // Saving the same values again (the dashboard form always writes every field) changes nothing.
      await prisma.event.update({ where: { id: event.id }, data: { startDateTime: event.startDateTime, location: event.location, status: event.status } });
      expect(await sequence()).toBe(0);
      await prisma.event.update({ where: { id: event.id }, data: { startDateTime: new Date(event.startDateTime.getTime() + 60 * 60_000) } });
      expect(await sequence()).toBe(1);
      await prisma.event.update({ where: { id: event.id }, data: { endDateTime: new Date(event.endDateTime.getTime() + 2 * 60 * 60_000) } });
      expect(await sequence()).toBe(2);
      await prisma.event.update({ where: { id: event.id }, data: { location: "Hall 2" } });
      expect(await sequence()).toBe(3);
      await prisma.event.update({ where: { id: event.id }, data: { isOnline: true } });
      expect(await sequence()).toBe(4);
      await prisma.event.update({ where: { id: event.id }, data: { status: EventStatus.CANCELLED } });
      expect(await sequence()).toBe(5);
      // A direct write to the column is overridden: only the trigger moves it.
      await prisma.event.update({ where: { id: event.id }, data: { calendarSequence: 99 } });
      expect(await sequence()).toBe(5);
    });

    it("puts the sequence in the public feeds", async () => {
      const event = await makeEvent();
      await prisma.event.update({ where: { id: event.id }, data: { location: "Hall 9" } });
      const body = await feedText(await orgFeed(orgASlug));
      const block = body.split("BEGIN:VEVENT").find((part) => part.includes(`yuyu-event-${event.id}`))!;
      expect(block).toContain("SEQUENCE:1");
      expect(block).toContain("LOCATION:Hall 9");
    });
  });

  describe("adoption", () => {
    it("counts personal feed links and the ones calendar apps read lately", async () => {
      const before = await loadFeatureAdoption();
      const user = await prisma.user.create({ data: { name: "Feed counter", email: `feed-counter-${suffix}@example.test` } });
      userIds.push(user.id);
      as(user.id);
      const made = await createPersonalCalendarFeed();
      if (!made.ok || !made.data) throw new Error("no feed");
      const middle = await loadFeatureAdoption();
      expect(middle.calendarFeeds.links).toBe(before.calendarFeeds.links + 1);
      expect(middle.calendarFeeds.used).toBe(before.calendarFeeds.used);
      await personalFeed(tokenFrom(made.data.feedUrl));
      const after = await loadFeatureAdoption();
      expect(after.calendarFeeds.used).toBe(before.calendarFeeds.used + 1);
    });
  });
});
