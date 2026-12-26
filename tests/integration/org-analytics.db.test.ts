import { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, MembershipRole, RegistrationMode, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ id: "" }));
const limiter = vi.hoisted(() => ({ allowed: true }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/rateLimit")>()), checkRateLimitById: async () => limiter.allowed }));

import { prisma } from "@/lib/db";
import {
  buildScope,
  loadAudienceMix,
  loadDailyActivity,
  loadLeadTime,
  loadNewVsReturning,
  loadOrgAnalyticsRows,
  loadOrgDefaultTimeZone,
  loadOrgTagOptions,
  loadRepeatAttendance,
  loadSignupHeatmap,
  OrgAnalyticsTimeoutError,
  resolveGroupFilter,
  withAnalyticsSnapshot,
} from "@/lib/orgAnalytics";
import { parseOrgAnalyticsFilters, resolveWindow, type OrgAnalyticsFilters } from "@/lib/orgAnalytics/filters";
import { loadOrgAnalyticsView } from "@/lib/orgAnalytics/load";
import { GET } from "@/app/api/exports/orgs/[orgSlug]/analytics/route";

/*
 * Organisation analytics (lib/orgAnalytics.ts and the CSV route): counts stay
 * inside one organisation, drafts, cancelled and future events are left out
 * of events held, crew are left out unless included, every event and people
 * filter narrows, "activity in" counts what happened in the period,
 * returning people never reach into another organisation, and the CSV is
 * owner/admin only, strict, audited with filter names only, and free of
 * emails.
 */

const suffix = randomUUID().replace(/-/g, "");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const now = new Date();
let counter = 0;
type OrgKey = "a" | "b" | "c" | "d";
const orgs: Record<OrgKey, { id: string; slug: string }> = { a: { id: "", slug: "" }, b: { id: "", slug: "" }, c: { id: "", slug: "" }, d: { id: "", slug: "" } };
const users: Record<"owner" | "admin" | "member" | "outsider" | "ownerC", string> = { owner: "", admin: "", member: "", outsider: "", ownerC: "" };

type EventOptions = {
  status?: EventStatus;
  daysAgo?: number;
  start?: Date;
  capacity?: number;
  feedback?: number;
  tags?: string[];
  isOnline?: boolean;
  privacyType?: EventPrivacyType;
  registrationMode?: RegistrationMode;
  eventGroupId?: string;
  timezone?: string;
};

async function makeEvent(org: OrgKey, overrides: EventOptions = {}) {
  counter += 1;
  const start = overrides.start ?? new Date(now.getTime() - (overrides.daysAgo ?? 10) * DAY);
  const event = await prisma.event.create({
    data: {
      organisationId: orgs[org].id,
      title: `Org analytics ${counter}`,
      slug: `org-analytics-${counter}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 2 * HOUR),
      timezone: overrides.timezone ?? "UTC",
      status: overrides.status ?? EventStatus.PUBLISHED,
      privacyType: overrides.privacyType ?? EventPrivacyType.PUBLIC,
      capacity: overrides.capacity ?? null,
      tags: overrides.tags ?? [],
      isOnline: overrides.isOnline ?? false,
      registrationMode: overrides.registrationMode ?? RegistrationMode.INDIVIDUAL,
      ...(overrides.registrationMode === RegistrationMode.TEAM ? { teamMinSize: 1, teamMaxSize: 4 } : {}),
      eventGroupId: overrides.eventGroupId ?? null,
      groupRole: overrides.eventGroupId ? "ACTIVITY" : null,
      page: { create: { isPublished: overrides.status !== EventStatus.DRAFT } },
    },
  });
  if (overrides.feedback != null) {
    const form = await prisma.eventFeedbackForm.create({ data: { eventId: event.id } });
    for (let index = 0; index < overrides.feedback; index += 1) await prisma.eventFeedbackResponse.create({ data: { formId: form.id } });
  }
  return event;
}

type GuestOptions = { checkedIn?: boolean | Date; isCrew?: boolean; key?: string; createdAt?: Date };

async function addGuest(target: { eventId?: string; eventInstanceId?: string }, email: string, status: RsvpStatus, extra: GuestOptions = {}) {
  const checkedInAt = extra.checkedIn instanceof Date ? extra.checkedIn : extra.checkedIn ? now : null;
  return prisma.rSVP.create({
    data: {
      ...target,
      status,
      attendeeKey: extra.key ?? `guest:${email}`,
      guestName: "Guest",
      guestEmail: email,
      checkedInAt,
      isCrew: extra.isCrew ?? false,
      ...(extra.createdAt ? { createdAt: extra.createdAt } : {}),
      ...(extra.key?.startsWith("child:") ? { guardianName: "Parent", guardianEmail: `parent-${email}`, guardianConsentAt: now, guardianConsentVersion: "test" } : {}),
    },
  });
}

const person = (name: string) => `${name}-${suffix}@example.test`;
const dayString = (at: Date) => at.toISOString().slice(0, 10);

function filtersFor(query: string, orgTimeZone = "UTC"): OrgAnalyticsFilters {
  return parseOrgAnalyticsFilters(new URLSearchParams(query), { orgTimeZone, now }).filters;
}

async function rowsFor(org: OrgKey, query: string, orgTimeZone = "UTC") {
  const filters = await resolveGroupFilter(orgs[org].id, filtersFor(query, orgTimeZone));
  const window = resolveWindow(filters, now);
  return withAnalyticsSnapshot((db) => loadOrgAnalyticsRows(db, orgs[org].id, filters, { from: window.from, toExclusive: window.toExclusive }));
}

async function exportCsv(slug: string, query = "range=12m") {
  return GET(new Request(`http://localhost/api/exports/orgs/${slug}/analytics?${query}`), { params: Promise.resolve({ orgSlug: slug }) });
}

beforeAll(async () => {
  for (const key of ["a", "b", "c", "d"] as const) {
    const slug = `org-analytics-${key}-${suffix}`;
    orgs[key] = { id: (await prisma.organisation.create({ data: { name: `Analytics ${key.toUpperCase()}`, slug } })).id, slug };
  }
  const user = async (name: string, org: OrgKey, role: MembershipRole) =>
    (await prisma.user.create({ data: { email: `${name}-${suffix}@example.test`, name, emailVerified: now, memberships: { create: { organisationId: orgs[org].id, role } } } })).id;
  users.owner = await user("owner", "a", MembershipRole.OWNER);
  users.admin = await user("admin", "a", MembershipRole.ADMIN);
  users.member = await user("member", "a", MembershipRole.MEMBER);
  users.outsider = await user("outsider", "b", MembershipRole.OWNER);
  users.ownerC = await user("ownerc", "c", MembershipRole.OWNER);
});

beforeEach(() => {
  identity.id = "";
  limiter.allowed = true;
});

afterAll(async () => {
  for (const org of Object.values(orgs)) {
    await prisma.event.deleteMany({ where: { organisationId: org.id } });
    await prisma.eventGroup.deleteMany({ where: { organisationId: org.id } });
    await prisma.eventSeries.deleteMany({ where: { organisationId: org.id } });
    await prisma.auditEvent.deleteMany({ where: { organisationId: org.id } });
  }
  await prisma.organisation.deleteMany({ where: { id: { in: Object.values(orgs).map((org) => org.id) } } });
  await prisma.user.deleteMany({ where: { id: { in: Object.values(users) } } });
  await prisma.$disconnect();
});

describe("organisation analytics", () => {
  let counted: { id: string };
  let hidden: { id: string };
  let instance: { id: string };

  beforeAll(async () => {
    counted = await makeEvent("a", { daysAgo: 20, capacity: 10, feedback: 2 });
    hidden = await makeEvent("a", { status: EventStatus.HIDDEN, daysAgo: 5 });
    await makeEvent("a", { status: EventStatus.DRAFT, daysAgo: 3 });
    await makeEvent("a", { status: EventStatus.CANCELLED, daysAgo: 4 });
    await makeEvent("a", { daysAgo: -5 }); // not started yet
    await makeEvent("a", { daysAgo: 400 }); // outside the last 12 months
    const other = await makeEvent("b", { daysAgo: 6 });

    const series = await prisma.eventSeries.create({ data: { organisationId: orgs.a.id, title: "Weekly", slug: `weekly-${suffix}`, recurrenceRule: "FREQ=WEEKLY", timezone: "UTC", status: EventStatus.PUBLISHED } });
    instance = await prisma.eventInstance.create({ data: { eventSeriesId: series.id, startDateTime: new Date(now.getTime() - 7 * DAY), endDateTime: new Date(now.getTime() - 7 * DAY + HOUR) } });

    // Ada comes to everything in A, and to B's event too; Bo comes twice; Cy once; Dee is waitlisted.
    await addGuest({ eventId: counted.id }, person("ada"), RsvpStatus.CONFIRMED, { checkedIn: true });
    await addGuest({ eventId: hidden.id }, person("ada"), RsvpStatus.CONFIRMED, { checkedIn: true });
    await addGuest({ eventInstanceId: instance.id }, person("ada"), RsvpStatus.CONFIRMED, { checkedIn: true });
    await addGuest({ eventId: other.id }, person("ada"), RsvpStatus.CONFIRMED, { checkedIn: true });
    await addGuest({ eventId: counted.id }, person("bo"), RsvpStatus.CONFIRMED, { checkedIn: true });
    await addGuest({ eventId: hidden.id }, person("bo"), RsvpStatus.CONFIRMED);
    await addGuest({ eventId: counted.id }, person("cy"), RsvpStatus.CONFIRMED);
    await addGuest({ eventId: counted.id }, person("dee"), RsvpStatus.WAITLISTED);
    // Crew are on every event but never count as returning guests or take a place.
    await addGuest({ eventId: counted.id }, person("crew"), RsvpStatus.CONFIRMED, { isCrew: true });
    await addGuest({ eventId: hidden.id }, person("crew"), RsvpStatus.CONFIRMED, { isCrew: true });
  });

  it("counts started, published or hidden events and series dates of the organisation, crew left out by default", async () => {
    const { rows, truncated, seriesLeftOut } = await rowsFor("a", "range=12m");
    expect(truncated).toBe(false);
    expect(seriesLeftOut).toBe(false);
    expect(rows.map((row) => row.id).sort()).toEqual([counted.id, hidden.id, instance.id].sort());
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(counted.id)).toMatchObject({ kind: "event", responded: 4, going: 3, waitlisted: 1, checkedIn: 2, crew: 1, goingIncludesCrew: false, capacity: 10, feedback: 2 });
    expect(byId.get(hidden.id)).toMatchObject({ going: 2, checkedIn: 1, crew: 1, feedback: null });
    expect(byId.get(instance.id)).toMatchObject({ kind: "occurrence", title: "Weekly", going: 1, checkedIn: 1, feedback: null });

    const all = await rowsFor("a", "range=all");
    expect(all.rows).toHaveLength(4);
  });

  it("includes crew when asked", async () => {
    const { rows } = await rowsFor("a", "range=12m&crew=include");
    expect(rows.find((row) => row.id === counted.id)).toMatchObject({ responded: 5, going: 4, crew: 1, goingIncludesCrew: true });
  });

  it("counts returning people inside the organisation only, without crew", async () => {
    const filters = filtersFor("range=12m");
    const window = resolveWindow(filters, now);
    const range = { from: window.from, toExclusive: window.toExclusive };
    const repeat = await withAnalyticsSnapshot(async (db) => {
      const { rows } = await loadOrgAnalyticsRows(db, orgs.a.id, filters, range);
      return loadRepeatAttendance(db, buildScope(orgs.a.id, filters, range), rows);
    });
    // Ada (3 events) and Bo (2) had a place at two or more; Cy at one. B's event and the crew are not counted.
    expect(repeat).toMatchObject({ people: 3, repeat: 2, cameBack: 1 });
    expect(await withAnalyticsSnapshot((db) => loadRepeatAttendance(db, buildScope(orgs.a.id, filters, range), []))).toMatchObject({ people: 0, repeat: 0 });
  });

  it("exports a CSV to owners and admins, audited with the period and filter names, without emails", async () => {
    for (const actor of [users.owner, users.admin]) {
      identity.id = actor;
      const response = await exportCsv(orgs.a.slug);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(response.headers.get("content-type")).toContain("text/csv");
      const body = await response.text();
      const lines = body.trim().split("\n");
      expect(lines).toHaveLength(4);
      expect(lines[0]).toContain("Start (UTC),Event,Kind,Registrations,Going,Waitlist,Checked in,Turnout %,Capacity,Full %,Feedback responses,\"Start (local, event zone)\",Type,Tags");
      expect(body).toContain("Weekly");
      expect(body).not.toContain("@example.test");
    }
    const audits = await prisma.auditEvent.findMany({ where: { organisationId: orgs.a.id, action: "ORG_ANALYTICS_EXPORTED" } });
    expect(audits).toHaveLength(2);
    expect(audits[0]!.metadata).toEqual({ range: "12m", from: null, to: null, basis: "held", tz: "UTC", filters: "none", rows: 3 });
  });

  it("answers every refusal and malformed request with the same empty 404", async () => {
    const refusals: Array<[string, string, string]> = [
      ["", orgs.a.slug, "range=12m"],
      [users.member, orgs.a.slug, "range=12m"],
      [users.outsider, orgs.a.slug, "range=12m"],
      [users.owner, orgs.b.slug, "range=12m"],
      [users.owner, orgs.a.slug, "range=forever"],
      [users.owner, orgs.a.slug, "from=2026-02-30&to=2026-03-01"],
      [users.owner, orgs.a.slug, "from=2026-03-02&to=2026-03-01"],
      [users.owner, orgs.a.slug, "tz=Not/AZone"],
      [users.owner, orgs.a.slug, "group=../../etc"],
      [users.owner, orgs.a.slug, "tag=a&tag=b&tag=c&tag=d"],
      [users.owner, orgs.a.slug, `tag=${"x".repeat(3000)}`],
      [users.owner, "Not A Slug", "range=12m"],
      [users.owner, `missing-${suffix}`, "range=12m"],
    ];
    for (const [actor, slug, query] of refusals) {
      identity.id = actor;
      const response = await exportCsv(slug, query);
      expect(response.status, `${actor || "signed out"} ${slug} ${query.slice(0, 40)}`).toBe(404);
      expect(await response.text()).toBe("");
    }
  });

  it("is rate limited per user", async () => {
    identity.id = users.owner;
    limiter.allowed = false;
    const response = await exportCsv(orgs.a.slug);
    expect(response.status).toBe(429);
    expect(response.headers.get("cache-control")).toContain("no-store");
  });
});

describe("filters, basis and people", () => {
  let meetup: { id: string };
  let workshop: { id: string };
  let grouped: { id: string };
  let future: { id: string };
  let late: { id: string };
  let instance: { id: string };
  let groupC: string;
  let groupD: string;

  beforeAll(async () => {
    groupC = (await prisma.eventGroup.create({ data: { organisationId: orgs.c.id, title: "Fest", slug: `fest-${suffix}`, startDateTime: new Date(now.getTime() - 9 * DAY), endDateTime: new Date(now.getTime() - 7 * DAY), timezone: "Asia/Kolkata", isPublished: true } })).id;
    groupD = (await prisma.eventGroup.create({ data: { organisationId: orgs.d.id, title: "Other fest", slug: `other-fest-${suffix}`, startDateTime: now, endDateTime: new Date(now.getTime() + DAY), timezone: "UTC" } })).id;

    meetup = await makeEvent("c", { daysAgo: 10, tags: ["meetup", "ai"], isOnline: true, timezone: "Asia/Kolkata", feedback: 1 });
    workshop = await makeEvent("c", { daysAgo: 12, tags: ["workshop"], privacyType: EventPrivacyType.APPROVAL_REQUIRED, registrationMode: RegistrationMode.TEAM, timezone: "Asia/Kolkata" });
    grouped = await makeEvent("c", { daysAgo: 8, eventGroupId: groupC, timezone: "Asia/Kolkata" });
    future = await makeEvent("c", { daysAgo: -20, timezone: "Asia/Kolkata" });
    const old = await makeEvent("c", { daysAgo: 100, timezone: "Asia/Kolkata" });
    // 23:30 UTC on 1 March 2025 is already 2 March in Asia/Kolkata.
    late = await makeEvent("c", { start: new Date("2025-03-01T23:30:00Z"), timezone: "Asia/Kolkata" });
    const series = await prisma.eventSeries.create({ data: { organisationId: orgs.c.id, title: "Weekly C", slug: `weekly-c-${suffix}`, recurrenceRule: "FREQ=WEEKLY", timezone: "UTC", status: EventStatus.PUBLISHED } });
    instance = await prisma.eventInstance.create({ data: { eventSeriesId: series.id, startDateTime: new Date(now.getTime() - 5 * DAY), endDateTime: new Date(now.getTime() - 5 * DAY + HOUR) } });
    const otherOrgEvent = await makeEvent("d", { daysAgo: 100 });

    const meetupStart = new Date(now.getTime() - 10 * DAY);
    const madeEarly = { createdAt: new Date(meetupStart.getTime() - 3 * DAY) };
    // Meetup: three accounts (checked in), four guests, one child; one crew.
    for (const name of ["acc1", "acc2", "acc3"]) await addGuest({ eventId: meetup.id }, person(name), RsvpStatus.CONFIRMED, { key: `user:${name}-${suffix}`, checkedIn: meetupStart, ...madeEarly });
    await addGuest({ eventId: meetup.id }, person("returner"), RsvpStatus.CONFIRMED, madeEarly);
    await addGuest({ eventId: meetup.id }, person("elsewhere"), RsvpStatus.CONFIRMED, madeEarly);
    await addGuest({ eventId: meetup.id }, person("kid"), RsvpStatus.CONFIRMED, { key: `child:kid-${suffix}`, ...madeEarly });
    // Signed up as the doors opened. (Walk-ins are always group passes, so a guest key cannot be one.)
    await addGuest({ eventId: meetup.id }, person("door"), RsvpStatus.CONFIRMED, { createdAt: meetupStart });
    await addGuest({ eventId: meetup.id }, person("crewhist"), RsvpStatus.CONFIRMED, madeEarly);
    await addGuest({ eventId: meetup.id }, person("staff"), RsvpStatus.CONFIRMED, { isCrew: true, ...madeEarly });
    // Earlier history: the returner came to C's old event; "elsewhere" only to D's; "crewhist" only as crew.
    await addGuest({ eventId: old.id }, person("returner"), RsvpStatus.CONFIRMED, { createdAt: new Date(now.getTime() - 101 * DAY) });
    await addGuest({ eventId: otherOrgEvent.id }, person("elsewhere"), RsvpStatus.CONFIRMED, { createdAt: new Date(now.getTime() - 101 * DAY) });
    await addGuest({ eventId: old.id }, person("crewhist"), RsvpStatus.CONFIRMED, { isCrew: true, createdAt: new Date(now.getTime() - 101 * DAY) });
    // Workshop: two waiting for approval, one declined. Grouped: two going. Future: one sign-up yesterday.
    await addGuest({ eventId: workshop.id }, person("w1"), RsvpStatus.PENDING_APPROVAL, { createdAt: new Date(now.getTime() - 14 * DAY) });
    await addGuest({ eventId: workshop.id }, person("w2"), RsvpStatus.PENDING_APPROVAL, { createdAt: new Date(now.getTime() - 14 * DAY) });
    await addGuest({ eventId: workshop.id }, person("w3"), RsvpStatus.REJECTED, { createdAt: new Date(now.getTime() - 14 * DAY) });
    await addGuest({ eventId: grouped.id }, person("g1"), RsvpStatus.CONFIRMED, { createdAt: new Date(now.getTime() - 9 * DAY) });
    await addGuest({ eventId: grouped.id }, person("g2"), RsvpStatus.CONFIRMED, { createdAt: new Date(now.getTime() - 9 * DAY) });
    await addGuest({ eventId: future.id }, person("early"), RsvpStatus.CONFIRMED, { createdAt: new Date(now.getTime() - DAY) });
    await addGuest({ eventInstanceId: instance.id }, person("s1"), RsvpStatus.CONFIRMED, { createdAt: new Date(now.getTime() - 6 * DAY) });
    // A feedback response linked to an account's registration (the other is anonymous).
    const form = await prisma.eventFeedbackForm.findUniqueOrThrow({ where: { eventId: meetup.id } });
    const acc1 = await prisma.rSVP.findFirstOrThrow({ where: { eventId: meetup.id, attendeeKey: `user:acc1-${suffix}` } });
    await prisma.eventFeedbackResponse.create({ data: { formId: form.id, rsvpId: acc1.id, certificateToken: randomUUID() } });
  });

  const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id).sort();

  it("defaults the zone to the organisation's most common event zone, and lists its tags", async () => {
    expect(await loadOrgDefaultTimeZone(orgs.c.id)).toBe("Asia/Kolkata");
    expect(await loadOrgDefaultTimeZone(orgs.b.id)).toBe("UTC");
    const tags = await loadOrgTagOptions(orgs.c.id);
    expect(tags.map((tag) => tag.tag).sort()).toEqual(["ai", "meetup", "workshop"]);
  });

  it("narrows by every event filter, leaving series dates out for filters they lack", async () => {
    expect(ids((await rowsFor("c", "range=30d")).rows)).toEqual(ids([meetup, workshop, grouped, instance]));
    const tagged = await rowsFor("c", "range=30d&tag=meetup");
    expect(ids(tagged.rows)).toEqual(ids([meetup]));
    expect(tagged.seriesLeftOut).toBe(true);
    expect(ids((await rowsFor("c", "range=30d&tag=meetup&tag=workshop")).rows)).toEqual(ids([meetup, workshop]));
    expect(ids((await rowsFor("c", "range=30d&format=online")).rows)).toEqual(ids([meetup]));
    expect(ids((await rowsFor("c", "range=30d&format=inperson")).rows)).toEqual(ids([workshop, grouped]));
    expect(ids((await rowsFor("c", "range=30d&privacy=approval")).rows)).toEqual(ids([workshop]));
    expect(ids((await rowsFor("c", "range=30d&privacy=public")).rows)).toEqual(ids([meetup, grouped, instance]));
    expect(ids((await rowsFor("c", "range=30d&kind=series")).rows)).toEqual(ids([instance]));
    expect(ids((await rowsFor("c", "range=30d&kind=single")).rows)).toEqual(ids([meetup, workshop]));
    expect(ids((await rowsFor("c", "range=30d&kind=grouped")).rows)).toEqual(ids([grouped]));
    expect(ids((await rowsFor("c", `range=30d&group=${groupC}`)).rows)).toEqual(ids([grouped]));
    expect(ids((await rowsFor("c", "range=30d&reg=team")).rows)).toEqual(ids([workshop]));
    // Size: people going without crew. The meetup has 8 going, the grouped event 2, the series date 1, the workshop 0.
    expect(ids((await rowsFor("c", "range=30d&minPeople=5")).rows)).toEqual(ids([meetup]));
    expect(ids((await rowsFor("c", "range=30d&size=s")).rows)).toEqual(ids([meetup, grouped, instance]));
  });

  it("ignores another organisation's group instead of revealing it", async () => {
    expect((await resolveGroupFilter(orgs.c.id, filtersFor(`group=${groupD}`))).groupId).toBeNull();
    expect((await resolveGroupFilter(orgs.c.id, filtersFor(`group=${groupC}`))).groupId).toBe(groupC);
  });

  it("narrows registrations by kind of person", async () => {
    const going = async (query: string) => (await rowsFor("c", `range=30d&tag=meetup&${query}`)).rows[0]?.going ?? 0;
    expect(await going("people=all")).toBe(8);
    expect(await going("people=accounts")).toBe(3);
    expect(await going("people=guests")).toBe(4);
    expect(await going("people=children")).toBe(1);
    expect(await going("people=walkins")).toBe(0);
    expect(await going("people=passes")).toBe(0);
  });

  it("splits new and returning people by earlier places in this organisation only, without crew history", async () => {
    // Returning: only the returner. "elsewhere" came to another organisation, "crewhist" only as crew.
    expect((await rowsFor("c", "range=30d&tag=meetup&cohort=returning")).rows[0]?.going).toBe(1);
    // New: three accounts, elsewhere, crewhist and the guest at the door; never the child.
    expect((await rowsFor("c", "range=30d&tag=meetup&cohort=new")).rows[0]?.going).toBe(6);
    const filters = filtersFor("range=30d&tag=meetup");
    const window = resolveWindow(filters, now);
    const range = { from: window.from, toExclusive: window.toExclusive };
    const result = await withAnalyticsSnapshot(async (db) => {
      const { rows } = await loadOrgAnalyticsRows(db, orgs.c.id, filters, range);
      return loadNewVsReturning(db, buildScope(orgs.c.id, filters, range), rows);
    });
    expect(result).toEqual({ people: 7, newPeople: 6, returning: 1, tooMany: false });
  });

  it("counts activity in the period at any event, including coming events", async () => {
    // Held: events that started in the last 30 days; the coming event is not there yet.
    expect(ids((await rowsFor("c", "range=30d")).rows)).not.toContain(future.id);
    const activity = await rowsFor("c", `basis=activity&from=${dayString(new Date(now.getTime() - 2 * DAY))}&to=${dayString(now)}&tz=UTC`);
    expect(ids(activity.rows)).toEqual(ids([future]));
    expect(activity.rows[0]).toMatchObject({ responded: 1, going: 1, checkedIn: 0 });
    // The meetup's sign-ups were made 13 days ago, one sign-up and the check-ins 10 days ago.
    const around = await rowsFor("c", `basis=activity&from=${dayString(new Date(now.getTime() - 11 * DAY))}&to=${dayString(new Date(now.getTime() - 9 * DAY))}&tz=UTC&tag=meetup`);
    expect(around.rows[0]).toMatchObject({ responded: 1, checkedIn: 3 });
  });

  it("reads day boundaries in the chosen zone", async () => {
    expect(ids((await rowsFor("c", "from=2025-03-02&to=2025-03-02", "Asia/Kolkata")).rows)).toEqual(ids([late]));
    expect((await rowsFor("c", "from=2025-03-02&to=2025-03-02&tz=UTC", "Asia/Kolkata")).rows).toHaveLength(0);
    expect(ids((await rowsFor("c", "from=2025-03-01&to=2025-03-01&tz=UTC", "Asia/Kolkata")).rows)).toEqual(ids([late]));
  });

  it("counts anonymous feedback for everyone, and only linked responses when people are filtered", async () => {
    expect((await rowsFor("c", "range=30d&tag=meetup")).rows[0]?.feedback).toBe(2);
    expect((await rowsFor("c", "range=30d&tag=meetup&people=accounts")).rows[0]?.feedback).toBe(1);
    expect((await rowsFor("c", "range=30d&tag=meetup&people=guests")).rows[0]?.feedback).toBe(0);
  });

  it("loads the audience and timing cards over the same rows", async () => {
    const filters = filtersFor("range=30d&tag=meetup", "Asia/Kolkata");
    const window = resolveWindow(filters, now);
    const range = { from: window.from, toExclusive: window.toExclusive };
    const result = await withAnalyticsSnapshot(async (db) => {
      const { rows } = await loadOrgAnalyticsRows(db, orgs.c.id, filters, range);
      const scope = buildScope(orgs.c.id, filters, range);
      return { mix: await loadAudienceMix(db, scope, rows), days: await loadDailyActivity(db, scope, rows), heatmap: await loadSignupHeatmap(db, scope, rows), lead: await loadLeadTime(db, scope, rows) };
    });
    expect(result.mix).toEqual({ accounts: 3, guests: 4, passes: 0, children: 1, walkins: 0, sponsorStaff: 0, speakers: 0, crew: 0 });
    expect(result.days.reduce((sum, day) => sum + day.registrations, 0)).toBe(8);
    expect(result.days.reduce((sum, day) => sum + day.checkedIn, 0)).toBe(3);
    expect(result.heatmap.reduce((sum, cell) => sum + cell.count, 0)).toBe(8);
    // Seven signed up three days ahead; one as the doors opened.
    expect(result.lead.total).toBe(8);
    expect(result.lead.counts[0]! + result.lead.counts[1]!).toBe(1);
    expect(result.lead.counts[3]).toBe(7);
  });

  it("loads every tab, with comparison totals for the overview", async () => {
    for (const view of ["overview", "audience", "timing", "events", "traffic"] as const) {
      const filters = { ...filtersFor("range=30d&compare=previous"), view };
      const window = resolveWindow(filters, now);
      const data = await withAnalyticsSnapshot((db) => loadOrgAnalyticsView(db, orgs.c.id, filters, window, now));
      expect(data.rows.length, view).toBe(4);
      if (view === "overview") expect(data.previous).not.toBeNull();
      if (view === "traffic") expect(data.trafficEventIds).toHaveLength(3);
    }
  });

  it("exports the filtered rows and audits filter names, never tag text", async () => {
    identity.id = users.ownerC;
    const response = await exportCsv(orgs.c.slug, "range=30d&tag=meetup&people=accounts");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toMatch(/analytics_Analytics_C_\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}\.csv/);
    const lines = (await response.text()).trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("meetup; ai");
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { organisationId: orgs.c.id, action: "ORG_ANALYTICS_EXPORTED" } });
    expect(audit.metadata).toMatchObject({ range: "30d", basis: "held", tz: "Asia/Kolkata", filters: "tag,people", rows: 1 });
    expect(JSON.stringify(audit.metadata)).not.toContain("meetup");
  });
});

describe("read limits", () => {
  it("turns a statement timeout into OrgAnalyticsTimeoutError, and reads in one repeatable-read snapshot", async () => {
    await expect(withAnalyticsSnapshot((db) => db.$queryRaw`SELECT pg_sleep(1)`, { statementTimeoutMs: 50 })).rejects.toBeInstanceOf(OrgAnalyticsTimeoutError);
    const [setting] = await withAnalyticsSnapshot((db) => db.$queryRaw<Array<{ timeout: string; isolation: string }>>`SELECT current_setting('statement_timeout') AS "timeout", current_setting('transaction_isolation') AS "isolation"`);
    expect(setting).toEqual({ timeout: "8s", isolation: "repeatable read" });
  });
});
