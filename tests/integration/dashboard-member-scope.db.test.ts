import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EventPermission, type MembershipRole } from "@prisma/client";
import { prisma } from "@/lib/db";
import { getDashboardHome, loadAttendeeScope, type HomeStat } from "@/lib/dashboardHome";
import { getOrgDashboard, type OrgEventView } from "@/lib/orgDashboard";

// lib/permissions imports the Auth.js entry point; the loaders under test take the user id directly.
vi.mock("@/lib/auth", () => ({ auth: async () => null }));

/*
 * The dashboard home (/dashboard) and the organisation overview
 * (/dashboard/:orgSlug) list every event to every member, but attendee data
 * follows the event dashboard rule per event (docs/PERMISSIONS.md,
 * lib/dashboardAttendeeScope.ts). A plain MEMBER gets no numbers and no
 * names; owners, and members holding MANAGE_REGISTRATIONS or CHECK_IN on an
 * event or series, keep exactly what that grant shows on the event dashboard.
 */

const suffix = randomUUID().replace(/-/g, "");
const PENDING = `Zqpending Applicant ${suffix}`;
const DOOR = `Zqdoor Arrival ${suffix}`;
const FEEDBACK = `Zqfeedback Author ${suffix}`;
const NEXT = `Zqnext Guest ${suffix}`;
const PAST = `Zqpast Guest ${suffix}`;
const SERIES = `Zqseries Guest ${suffix}`;
const ATTENDEE_NAMES = [PENDING, DOOR, FEEDBACK, NEXT, PAST, SERIES];
const WITHHELD = { value: "—", hint: "Not shown for your role", levels: [] };

let organisation: { id: string; slug: string };
let liveEventId: string;
let nextEventId: string;
let seriesId: string;
const users: Record<"owner" | "member" | "registrations" | "door" | "series", string> = { owner: "", member: "", registrations: "", door: "", series: "" };

/** `hoursAgo` spaces the sign-ups out so the order of the activity feed is fixed. */
async function guest(target: { eventId: string } | { eventInstanceId: string }, name: string, hoursAgo: number, data: { status?: "CONFIRMED" | "PENDING_APPROVAL"; checkedInAt?: Date } = {}) {
  const email = `${name.split(" ")[0].toLowerCase()}-${suffix}@example.test`;
  return prisma.rSVP.create({
    data: { ...target, guestName: name, guestEmail: email, attendeeKey: `guest:${email}`, status: data.status ?? "CONFIRMED", checkedInAt: data.checkedInAt, createdAt: new Date(Date.now() - hoursAgo * 3_600_000) },
  });
}

function home(user: keyof typeof users) {
  return getDashboardHome(users[user]);
}

async function overview(user: keyof typeof users, role: MembershipRole, view: OrgEventView = "upcoming") {
  return getOrgDashboard({
    organisation: { id: organisation.id, slug: organisation.slug, logoUrl: null, description: "" },
    canManage: role !== "MEMBER",
    scope: await loadAttendeeScope(users[user], [{ role, organisationId: organisation.id }]),
    view,
    query: "",
    pages: 1,
    month: undefined,
  });
}

function namesIn(value: unknown) {
  const text = JSON.stringify(value);
  // First names are shown on Next up, so look for those too.
  return ATTENDEE_NAMES.filter((name) => text.includes(name) || text.includes(`"${name.split(" ")[0]}"`));
}

const statOf = (stats: HomeStat[], label: string) => stats.find((stat) => stat.label.startsWith(label));

describe.sequential("attendee data on the dashboard home and organisation overview", () => {
  beforeAll(async () => {
    const now = Date.now();
    const hour = 3_600_000;
    const org = await prisma.organisation.create({ data: { name: "Member scope org", slug: `member-scope-${suffix}` } });
    organisation = { id: org.id, slug: org.slug };
    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      const user = await prisma.user.create({ data: { name: `Scope ${key}`, email: `scope-${key}-${suffix}@example.test`, emailVerified: new Date() } });
      users[key] = user.id;
      await prisma.membership.create({ data: { userId: user.id, organisationId: org.id, role: key === "owner" ? "OWNER" : "MEMBER" } });
    }
    const event = (title: string, slug: string, start: number, end: number, extra: { capacity?: number } = {}) =>
      prisma.event.create({
        data: { organisationId: org.id, title, slug: `${slug}-${suffix}`, status: "PUBLISHED", privacyType: "APPROVAL_REQUIRED", startDateTime: new Date(start), endDateTime: new Date(end), timezone: "UTC", page: { create: { isPublished: true } }, ...extra },
      });
    // Live now (started an hour ago), approval required: the most private kind of guest list.
    const live = await event("Scope live event", "scope-live", now - hour, now + 3 * hour);
    liveEventId = live.id;
    await guest({ eventId: live.id }, PENDING, 1, { status: "PENDING_APPROVAL" });
    await guest({ eventId: live.id }, DOOR, 4, { checkedInAt: new Date(now - 5 * 60_000) });
    const author = await guest({ eventId: live.id }, FEEDBACK, 5);
    const liveForm = await prisma.eventFeedbackForm.create({ data: { eventId: live.id, isOpen: true } });
    await prisma.eventFeedbackResponse.create({ data: { formId: liveForm.id, rsvpId: author.id, certificateToken: randomUUID().replace(/-/g, "") } });

    const next = await event("Scope next event", "scope-next", now + 24 * hour, now + 26 * hour, { capacity: 10 });
    nextEventId = next.id;
    await guest({ eventId: next.id }, NEXT, 2);

    const past = await event("Scope past event", "scope-past", now - 50 * hour, now - 48 * hour);
    await guest({ eventId: past.id }, PAST, 60, { checkedInAt: new Date(now - 49 * hour) });
    const pastForm = await prisma.eventFeedbackForm.create({ data: { eventId: past.id } });
    // An anonymous response: no registration and so no certificate link.
    await prisma.eventFeedbackResponse.create({ data: { formId: pastForm.id, certificateToken: null } });

    const series = await prisma.eventSeries.create({ data: { organisationId: org.id, title: "Scope series", slug: `scope-series-${suffix}`, recurrenceRule: "FREQ=WEEKLY;COUNT=4", timezone: "UTC", status: "PUBLISHED", capacity: 5 } });
    seriesId = series.id;
    const instance = await prisma.eventInstance.create({ data: { eventSeriesId: series.id, startDateTime: new Date(now + 72 * hour), endDateTime: new Date(now + 73 * hour) } });
    await guest({ eventInstanceId: instance.id }, SERIES, 3);

    await prisma.eventCollaborator.create({ data: { eventId: live.id, userId: users.registrations, permissions: [EventPermission.MANAGE_REGISTRATIONS] } });
    await prisma.eventCollaborator.create({ data: { eventId: live.id, userId: users.door, permissions: [EventPermission.CHECK_IN] } });
    await prisma.eventCollaborator.create({ data: { eventSeriesId: series.id, userId: users.series, permissions: [EventPermission.MANAGE_REGISTRATIONS] } });
    // Grants that open no attendee data must change nothing for the plain member.
    await prisma.eventCollaborator.create({ data: { eventId: next.id, userId: users.member, permissions: [EventPermission.EDIT_DETAILS, EventPermission.MANAGE_INVITATIONS, EventPermission.PUBLISH_AND_SCHEDULE, EventPermission.JUDGE] } });
  });

  afterAll(async () => {
    if (organisation) await prisma.organisation.deleteMany({ where: { id: organisation.id } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(users).filter(Boolean) } } });
    await prisma.$disconnect();
  });

  it("gives a member without a registration or check-in grant the events but no attendee names or numbers on the home", async () => {
    const data = await home("member");
    expect(namesIn(data)).toEqual([]);
    expect(data.activity).toEqual([]);
    // The events themselves are still listed.
    expect(data.upcoming.map((row) => row.title)).toEqual(expect.arrayContaining(["Scope live event", "Scope next event", "Scope series"]));
    expect(data.past.map((row) => row.title)).toContain("Scope past event");
    for (const row of [...data.upcoming, ...data.past]) {
      expect(row.status).toBeNull();
      expect(row.fill).toBeNull();
    }
    expect(data.live).toMatchObject({ id: liveEventId, title: "Scope live event", confirmed: null, checkedIn: 0, arrivals: [], door: [], href: null, checkInHref: null });
    expect(data.next).toMatchObject({ key: `event-${nextEventId}`, confirmed: null, capacityUnits: null, signupsLastDay: 0, recentNames: [], status: null, fill: null });
    expect(statOf(data.stats, "Upcoming events")?.value).toBe(3);
    for (const label of ["Sign-ups", "Check-ins", "Feedback"]) expect(statOf(data.stats, label)).toMatchObject(WITHHELD);
    expect(data.summary).not.toMatch(/signed up/);
    expect(data.needsYou).toBeNull();
  });

  it("gives that member the same on the organisation overview, upcoming and past", async () => {
    const upcoming = await overview("member", "MEMBER");
    const past = await overview("member", "MEMBER", "past");
    expect(namesIn(upcoming)).toEqual([]);
    expect(namesIn(past)).toEqual([]);
    expect(upcoming.live).toMatchObject({ confirmed: null, checkedIn: 0, arrivals: [], door: [] });
    expect(upcoming.next).toMatchObject({ confirmed: null, signupsLastDay: 0, recentNames: [], status: null, fill: null });
    expect(upcoming.events.rows.length).toBe(2);
    for (const row of [...upcoming.events.rows, ...past.events.rows]) {
      expect(row.status).toBeNull();
      expect(row.fill).toBeNull();
      expect(row.outcome).toBeNull();
    }
    expect(past.events.rows.map((row) => row.title)).toEqual(["Scope past event"]);
    expect(upcoming.series.cards).toMatchObject([{ id: seriesId, next: { going: null } }]);
    for (const label of ["Sign-ups", "Turnout", "Feedback"]) expect(statOf(upcoming.stats, label)).toMatchObject(WITHHELD);
    expect(upcoming.needsYou).toBeNull();
  });

  it("keeps everything for an owner", async () => {
    const data = await home("owner");
    const activity = data.activity.map((item) => `${item.kind}:${item.who}`);
    expect(activity).toEqual(expect.arrayContaining([`pending:${PENDING}`, `checkedIn:${DOOR}`, `feedback:${FEEDBACK}`, `registered:${NEXT}`, `registered:${SERIES}`]));
    expect(data.live).toMatchObject({ confirmed: 2, checkedIn: 1 });
    expect(data.live?.door.map((entry) => entry.who)).toEqual([DOOR]);
    expect(data.live?.arrivals.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(1);
    expect(data.next).toMatchObject({ confirmed: 1, signupsLastDay: 1, recentNames: ["Zqnext"], status: { label: "1 / 10 going" }, fill: { filled: 1, total: 10 } });
    expect(statOf(data.stats, "Sign-ups")?.value).toBe(6);
    expect(statOf(data.stats, "Check-ins")?.value).toBe(2);
    expect(statOf(data.stats, "Feedback")?.value).toBe(2);
    // Five of the six sign-ups are from the last day.
    expect(data.summary).toMatch(/5 people signed up/);
    expect(data.needsYou?.pendingApprovals).toBe(1);

    const past = await overview("owner", "OWNER", "past");
    expect(past.events.rows).toMatchObject([{ title: "Scope past event", outcome: { came: 1, going: 1, feedback: 1 } }]);
    expect(past.series.cards).toMatchObject([{ id: seriesId, next: { going: 1 } }]);
    expect(past.live?.door.map((entry) => entry.who)).toEqual([DOOR]);
    expect(statOf(past.stats, "Sign-ups")?.value).toBe(6);
    expect(statOf(past.stats, "Turnout")?.value).toBe("100%");
    expect(statOf(past.stats, "Feedback")?.value).toBe(2);
  });

  it("shows a member with MANAGE_REGISTRATIONS on one event that event's data only, without feedback authors", async () => {
    const data = await home("registrations");
    expect(namesIn(data).sort()).toEqual([DOOR, FEEDBACK, PENDING].sort());
    const activity = data.activity.map((item) => `${item.kind}:${item.who}`);
    expect(activity.sort()).toEqual([`checkedIn:${DOOR}`, `pending:${PENDING}`, `registered:${DOOR}`, `registered:${FEEDBACK}`].sort());
    expect(data.live).toMatchObject({ confirmed: 2, checkedIn: 1 });
    expect(data.live?.door.map((entry) => entry.who)).toEqual([DOOR]);
    // Next up is another event: nothing of it.
    expect(data.next).toMatchObject({ key: `event-${nextEventId}`, confirmed: null, recentNames: [], status: null });
    expect(data.upcoming.find((row) => row.key === `event-${liveEventId}`)?.status).toEqual({ label: "2 going", tone: "success" });
    expect(statOf(data.stats, "Sign-ups")?.value).toBe(3);
    expect(statOf(data.stats, "Check-ins")?.value).toBe(1);
    expect(statOf(data.stats, "Feedback")?.value).toBe(1);

    const org = await overview("registrations", "MEMBER");
    expect(org.live?.door.map((entry) => entry.who)).toEqual([DOOR]);
    expect(org.next).toMatchObject({ confirmed: null, recentNames: [] });
    expect(org.series.cards).toMatchObject([{ next: { going: null } }]);
    expect(statOf(org.stats, "Sign-ups")?.value).toBe(3);
  });

  it("shows a member with CHECK_IN on one event its check-in data and no sign-up activity", async () => {
    const data = await home("door");
    expect(namesIn(data)).toEqual([DOOR]);
    expect(data.activity.map((item) => `${item.kind}:${item.who}`)).toEqual([`checkedIn:${DOOR}`]);
    expect(data.live).toMatchObject({ confirmed: 2, checkedIn: 1 });
    expect(data.live?.door.map((entry) => entry.who)).toEqual([DOOR]);
    expect(data.upcoming.find((row) => row.key === `event-${liveEventId}`)?.status).toBeNull();
    expect(statOf(data.stats, "Sign-ups")).toMatchObject(WITHHELD);
    expect(statOf(data.stats, "Check-ins")?.value).toBe(1);
    expect(statOf(data.stats, "Feedback")).toMatchObject(WITHHELD);
    expect(data.summary).not.toMatch(/signed up/);
  });

  it("shows a member with MANAGE_REGISTRATIONS on a series that series' numbers and nothing of the events", async () => {
    const data = await home("series");
    expect(namesIn(data)).toEqual([SERIES]);
    expect(data.activity.map((item) => `${item.kind}:${item.who}`)).toEqual([`registered:${SERIES}`]);
    expect(data.upcoming.find((row) => row.isSeries)).toMatchObject({ status: { label: "1 / 5 going" }, fill: { filled: 1, total: 5 } });
    expect(data.live).toMatchObject({ confirmed: null, door: [] });
    expect(statOf(data.stats, "Sign-ups")?.value).toBe(1);
    expect(statOf(data.stats, "Feedback")).toMatchObject(WITHHELD);

    const org = await overview("series", "MEMBER");
    expect(org.series.cards).toMatchObject([{ id: seriesId, next: { going: 1 } }]);
    expect(namesIn(org)).toEqual([]);
    expect(statOf(org.stats, "Sign-ups")?.value).toBe(1);
    expect(statOf(org.stats, "Turnout")).toMatchObject(WITHHELD);
  });
});
