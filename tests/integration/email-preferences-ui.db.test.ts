import { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, MembershipRole, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Email preferences, part 2, on real PostgreSQL (docs/EMAIL_PREFERENCES.md):
 * the preferences page behind a token, Account → Email preferences, the
 * broadcast confirmation's skipped count, the organiser's guest-row marker
 * and CSV column, and the attendance card's "not asked" count. Every surface
 * is checked against another organisation's data and the wrong role.
 */

// The rate limiter counts in this process (a shared Redis would outlive the run).
process.env.REDIS_URL = "";
process.env.MFA_ENCRYPTION_KEY ||= Buffer.alloc(32, 21).toString("base64");
process.env.NEXT_PUBLIC_BASE_URL ||= "https://events.example.test";

const identity = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.userId ? { user: { id: identity.userId } } : null) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-forwarded-for": "198.51.100.20" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/audit", () => ({ recordAuditEvent: vi.fn() }));
vi.mock("@/lib/publicUrl", () => ({ getRequestOrigin: async () => "https://events.example.test" }));

import { prisma } from "@/lib/db";
import { changeAccountEmailPreference, changeEmailPreference } from "@/app/actions/email-preferences";
import { GET as exportAttendees } from "@/app/api/exports/events/[eventId]/attendees/route";
import { changePreferenceWithToken, loadAccountEmailPreferences, loadPreferencesForToken, optOutOfEmail } from "@/lib/core/emailPreferences";
import { countBroadcastRecipientsForUser } from "@/lib/core/broadcasts";
import { loadAttendanceCheckStatus } from "@/lib/core/attendanceCheck";
import { listAttendeesPage } from "@/lib/eventDashboard/attendees";
import { emailKey } from "@/lib/email/emailKey";
import { createUnsubscribeToken } from "@/lib/email/unsubscribeToken";
import { isOptedOut } from "@/lib/email/preferences";

const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const address = (label: string) => `${label}-${suffix}@example.test`;
let orgA = "";
let orgB = "";
let orgASlug = "";
let eventA1 = "";
let eventA2 = "";
let eventB1 = "";
let adminId = "";
let memberId = "";
let attendeeId = "";
let unverifiedId = "";

async function createEvent(organisationId: string, slug: string, title = `Event ${slug}`) {
  return (await prisma.event.create({
    data: { organisationId, title, slug: `${slug}-${suffix}`, startDateTime: new Date("2035-01-01T10:00:00Z"), endDateTime: new Date("2035-01-01T12:00:00Z"), timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, page: { create: { isPublished: true } } },
  })).id;
}

const tokenFor = (email: string, organisationId: string, eventId: string | null) =>
  createUnsubscribeToken({ emailKey: emailKey(email), organisationId, eventId, category: "event_messages" });

async function rowsFor(email: string) {
  return prisma.emailPreference.findMany({ where: { emailKey: emailKey(email) }, select: { organisationId: true, eventId: true, category: true }, orderBy: [{ category: "asc" }, { eventId: "asc" }] });
}

let guestCounter = 0;
async function addGuest(eventId: string, email: string, options: { userId?: string; status?: RsvpStatus } = {}) {
  guestCounter += 1;
  return prisma.rSVP.create({
    data: {
      eventId,
      status: options.status ?? RsvpStatus.CONFIRMED,
      checkInToken: `tok-${suffix}-${guestCounter}-${randomUUID()}`,
      attendeeKey: options.userId ? `user:${options.userId}` : `email:${email}`,
      ...(options.userId ? { userId: options.userId } : { guestEmail: email, guestName: `Guest ${guestCounter}` }),
    },
  });
}

beforeAll(async () => {
  orgASlug = `prefs-ui-a-${suffix}`;
  orgA = (await prisma.organisation.create({ data: { name: `Fictional Makers ${suffix}`, slug: orgASlug } })).id;
  orgB = (await prisma.organisation.create({ data: { name: `Other Guild ${suffix}`, slug: `prefs-ui-b-${suffix}` } })).id;
  eventA1 = await createEvent(orgA, "a1", "Spring Build Night");
  eventA2 = await createEvent(orgA, "a2", "Autumn Fair");
  eventB1 = await createEvent(orgB, "b1", "Guild Meetup");
  adminId = (await prisma.user.create({ data: { email: address("admin"), name: "Admin", emailVerified: new Date() } })).id;
  memberId = (await prisma.user.create({ data: { email: address("member"), name: "Member", emailVerified: new Date() } })).id;
  attendeeId = (await prisma.user.create({ data: { email: address("attendee"), name: "Attendee", emailVerified: new Date() } })).id;
  unverifiedId = (await prisma.user.create({ data: { email: address("unverified"), name: "Unverified" } })).id;
  await prisma.membership.createMany({ data: [
    { userId: adminId, organisationId: orgA, role: MembershipRole.ADMIN },
    { userId: memberId, organisationId: orgA, role: MembershipRole.MEMBER },
  ] });
  await addGuest(eventA1, address("attendee"), { userId: attendeeId });
  await addGuest(eventB1, address("attendee"), { userId: attendeeId });
  await addGuest(eventA1, address("unverified"), { userId: unverifiedId });
});

beforeEach(async () => {
  await prisma.emailPreference.deleteMany({ where: { organisationId: { in: [orgA, orgB] } } });
  identity.userId = null;
});

afterAll(async () => {
  await prisma.organisation.deleteMany({ where: { id: { in: [orgA, orgB] } } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `-${suffix}@example.test` } } });
  await prisma.$disconnect();
});

describe("the preferences page behind a token", () => {
  it("shows names and states only, and opening it records nothing", async () => {
    const email = address("page");
    const view = await loadPreferencesForToken(tokenFor(email, orgA, eventA1));
    expect(view).toEqual({ organisationName: `Fictional Makers ${suffix}`, event: { title: "Spring Build Night", optedOut: false, coveredByOrganisation: false }, organisation: "subscribed" });
    expect(JSON.stringify(view)).not.toContain(emailKey(email));
    expect(await rowsFor(email)).toEqual([]);
  });

  it("refuses an altered token and one whose organisation is gone, and drops an event of another organisation", async () => {
    const email = address("page-bad");
    const valid = tokenFor(email, orgA, eventA1);
    expect(await loadPreferencesForToken(`${valid.slice(0, -2)}${valid.endsWith("AA") ? "BB" : "AA"}`)).toBeNull();
    expect(await loadPreferencesForToken(tokenFor(email, "missing-organisation", null))).toBeNull();
    // A token naming orgA with orgB's event (never issued, but must not reveal orgB's event).
    const crossed = await loadPreferencesForToken(tokenFor(email, orgA, eventB1));
    expect(crossed?.event).toBeNull();
    expect(await changePreferenceWithToken(tokenFor(email, orgA, eventB1), { scope: "event", subscribed: false })).toMatchObject({ ok: true });
    expect(await rowsFor(email)).toEqual([]);
  });

  it("stops and restarts one event's emails", async () => {
    const email = address("page-event");
    const token = tokenFor(email, orgA, eventA1);
    const stopped = await changePreferenceWithToken(token, { scope: "event", subscribed: false });
    expect(stopped).toEqual({ ok: true, view: expect.objectContaining({ event: { title: "Spring Build Night", optedOut: true, coveredByOrganisation: false }, organisation: "subscribed" }) });
    expect(await rowsFor(email)).toEqual([{ organisationId: orgA, eventId: eventA1, category: "event_messages" }]);
    const restarted = await changePreferenceWithToken(token, { scope: "event", subscribed: true });
    expect(restarted).toEqual({ ok: true, view: expect.objectContaining({ event: { title: "Spring Build Night", optedOut: false, coveredByOrganisation: false } }) });
    expect(await rowsFor(email)).toEqual([]);
  });

  it("stops all of the organisation's emails once, even when pressed many times at once, and restarting keeps event choices", async () => {
    const email = address("page-org");
    const token = tokenFor(email, orgA, eventA1);
    await changePreferenceWithToken(token, { scope: "event", subscribed: false });
    const results = await Promise.all(Array.from({ length: 8 }, () => changePreferenceWithToken(token, { scope: "organisation", subscribed: false })));
    expect(results.every((result) => result.ok)).toBe(true);
    expect(await rowsFor(email)).toEqual([
      { organisationId: orgA, eventId: eventA1, category: "event_messages" },
      { organisationId: orgA, eventId: null, category: "event_messages" },
      { organisationId: orgA, eventId: null, category: "org_announcements" },
    ]);
    expect(await loadPreferencesForToken(token)).toMatchObject({ organisation: "stopped" });
    await changePreferenceWithToken(token, { scope: "organisation", subscribed: true });
    expect(await rowsFor(email)).toEqual([{ organisationId: orgA, eventId: eventA1, category: "event_messages" }]);
  });

  it("ends following the organisation when all its emails are stopped, and only for this address and organisation", async () => {
    const email = address("page-follow");
    const other = address("page-follow-other");
    const follow = (organisationId: string, value: string) =>
      prisma.organisationFollower.create({ data: { organisationId, email: value, emailKey: emailKey(value), source: "organisation_page", confirmedAt: new Date() } });
    await follow(orgA, email);
    await follow(orgB, email);
    await follow(orgA, other);
    expect(await changePreferenceWithToken(tokenFor(email, orgA, eventA1), { scope: "organisation", subscribed: false })).toMatchObject({ ok: true });
    const remaining = await prisma.organisationFollower.findMany({ where: { emailKey: { in: [emailKey(email), emailKey(other)] } }, select: { organisationId: true, email: true } });
    expect(remaining).toHaveLength(2);
    expect(remaining).toEqual(expect.arrayContaining([{ organisationId: orgB, email }, { organisationId: orgA, email: other }]));
    // Subscribing again does not restore the follow (docs/FOLLOWERS.md).
    await changePreferenceWithToken(tokenFor(email, orgA, eventA1), { scope: "organisation", subscribed: true });
    expect(await prisma.organisationFollower.count({ where: { organisationId: orgA, emailKey: emailKey(email) } })).toBe(0);
    await prisma.organisationFollower.deleteMany({ where: { emailKey: { in: [emailKey(email), emailKey(other)] } } });
  });

  it("shows the event as covered by an organisation-wide event_messages row alone, as delivery treats it", async () => {
    const email = address("page-covered");
    await optOutOfEmail({ emailKey: emailKey(email), organisationId: orgA, eventId: null, category: "event_messages" });
    const token = tokenFor(email, orgA, eventA1);
    expect(await loadPreferencesForToken(token)).toMatchObject({ event: { title: "Spring Build Night", optedOut: false, coveredByOrganisation: true }, organisation: "partial" });
    expect(await isOptedOut(prisma, { emailKey: emailKey(email), organisationId: orgA, eventId: eventA1, category: "event_messages" })).toBe(true);
    // An organisation-wide announcements row alone does not cover the event.
    await prisma.emailPreference.deleteMany({ where: { emailKey: emailKey(email) } });
    await optOutOfEmail({ emailKey: emailKey(email), organisationId: orgA, eventId: null, category: "org_announcements" });
    expect(await loadPreferencesForToken(token)).toMatchObject({ event: { coveredByOrganisation: false }, organisation: "partial" });
  });

  it("reports a partial organisation opt-out and never touches another organisation or address", async () => {
    const email = address("page-partial");
    const other = address("page-other");
    await optOutOfEmail({ emailKey: emailKey(email), organisationId: orgA, eventId: null, category: "org_announcements" });
    await optOutOfEmail({ emailKey: emailKey(email), organisationId: orgB, eventId: null, category: "event_messages" });
    await optOutOfEmail({ emailKey: emailKey(other), organisationId: orgA, eventId: null, category: "event_messages" });
    const token = tokenFor(email, orgA, null);
    expect(await loadPreferencesForToken(token)).toEqual({ organisationName: `Fictional Makers ${suffix}`, event: null, organisation: "partial" });
    expect(await changePreferenceWithToken(token, { scope: "event", subscribed: false })).toEqual({ ok: false, error: "This email was not about one event." });
    await changePreferenceWithToken(token, { scope: "organisation", subscribed: true });
    expect(await rowsFor(email)).toEqual([{ organisationId: orgB, eventId: null, category: "event_messages" }]);
    expect(await rowsFor(other)).toHaveLength(1);
  });
});

describe("Account → Email preferences", () => {
  it("lists the organisations and events the person registered for, with their states", async () => {
    await optOutOfEmail({ emailKey: emailKey(address("attendee")), organisationId: orgA, eventId: eventA1, category: "event_messages" });
    const preferences = await loadAccountEmailPreferences(attendeeId);
    expect(preferences.state).toBe("ready");
    if (preferences.state !== "ready") return;
    expect(preferences.email).toBe(address("attendee"));
    const a = preferences.organisations.find((organisation) => organisation.id === orgA)!;
    expect(a.state).toBe("subscribed");
    expect(a.events.map((event) => [event.title, event.optedOut])).toEqual([["Spring Build Night", true]]);
    expect(preferences.organisations.find((organisation) => organisation.id === orgB)?.events.map((event) => event.title)).toEqual(["Guild Meetup"]);
    expect(JSON.stringify(preferences)).not.toContain(emailKey(address("attendee")));
  });

  it("marks an organisation's events covered by its organisation-wide event_messages row, without org_announcements", async () => {
    await optOutOfEmail({ emailKey: emailKey(address("attendee")), organisationId: orgA, eventId: null, category: "event_messages" });
    const preferences = await loadAccountEmailPreferences(attendeeId);
    if (preferences.state !== "ready") throw new Error("expected ready");
    const a = preferences.organisations.find((organisation) => organisation.id === orgA)!;
    expect(a.state).toBe("partial");
    expect(a.events.map((event) => [event.title, event.coveredByOrganisation])).toEqual([["Spring Build Night", true]]);
    expect(preferences.organisations.find((organisation) => organisation.id === orgB)?.events.map((event) => event.coveredByOrganisation)).toEqual([false]);
  });

  it("shows and changes nothing for an unverified address", async () => {
    expect(await loadAccountEmailPreferences(unverifiedId)).toEqual({ state: "unverified" });
    identity.userId = unverifiedId;
    expect(await changeAccountEmailPreference({ organisationId: orgA, eventId: null, subscribed: false })).toMatchObject({ ok: false });
    expect(await rowsFor(address("unverified"))).toEqual([]);
  });

  it("stops and restarts an organisation's and an event's emails for the person's own address", async () => {
    identity.userId = attendeeId;
    expect(await changeAccountEmailPreference({ organisationId: orgA, eventId: null, subscribed: false })).toEqual({ ok: true });
    expect(await changeAccountEmailPreference({ organisationId: orgA, eventId: eventA1, subscribed: false })).toEqual({ ok: true });
    expect(await rowsFor(address("attendee"))).toHaveLength(3);
    expect((await loadAccountEmailPreferences(attendeeId)).state === "ready").toBe(true);
    expect(await changeAccountEmailPreference({ organisationId: orgA, eventId: null, subscribed: true })).toEqual({ ok: true });
    expect(await rowsFor(address("attendee"))).toEqual([{ organisationId: orgA, eventId: eventA1, category: "event_messages" }]);
  });

  it("ends following an organisation when its emails are stopped from the account", async () => {
    identity.userId = attendeeId;
    const email = address("attendee");
    await prisma.organisationFollower.create({ data: { organisationId: orgA, userId: attendeeId, email, emailKey: emailKey(email), source: "organisation_page", confirmedAt: new Date() } });
    expect(await changeAccountEmailPreference({ organisationId: orgA, eventId: null, subscribed: false })).toEqual({ ok: true });
    expect(await prisma.organisationFollower.count({ where: { organisationId: orgA, emailKey: emailKey(email) } })).toBe(0);
  });

  it("refuses organisations and events the person has no registration with, and mismatched pairs", async () => {
    identity.userId = memberId;
    // A member who never registered: nothing to stop.
    expect(await changeAccountEmailPreference({ organisationId: orgA, eventId: null, subscribed: false })).toMatchObject({ ok: false });
    identity.userId = attendeeId;
    // Registered at orgA's event A1, not A2.
    expect(await changeAccountEmailPreference({ organisationId: orgA, eventId: eventA2, subscribed: false })).toMatchObject({ ok: false });
    // orgB's event under orgA's id.
    expect(await changeAccountEmailPreference({ organisationId: orgA, eventId: eventB1, subscribed: false })).toMatchObject({ ok: false });
    expect(await changeAccountEmailPreference({ organisationId: "unknown-org", eventId: null, subscribed: false })).toMatchObject({ ok: false });
    expect(await rowsFor(address("attendee"))).toEqual([]);
    identity.userId = null;
    expect(await changeAccountEmailPreference({ organisationId: orgA, eventId: null, subscribed: false })).toEqual({ ok: false, error: "You must be signed in." });
  });

  it("restarting only ever removes the person's own rows", async () => {
    const other = address("someone-else");
    await optOutOfEmail({ emailKey: emailKey(other), organisationId: orgA, eventId: null, category: "event_messages" });
    identity.userId = attendeeId;
    expect(await changeAccountEmailPreference({ organisationId: orgA, eventId: null, subscribed: true })).toEqual({ ok: true });
    expect(await rowsFor(other)).toHaveLength(1);
  });
});

describe("organiser surfaces", () => {
  let skipped = "";
  let kept = "";
  let orgWide = "";

  beforeAll(async () => {
    skipped = address("skipped");
    kept = address("kept");
    orgWide = address("org-wide");
    await addGuest(eventA2, skipped);
    await addGuest(eventA2, kept);
    await addGuest(eventA2, orgWide);
  });

  beforeEach(async () => {
    await optOutOfEmail({ emailKey: emailKey(skipped), organisationId: orgA, eventId: eventA2, category: "event_messages" });
    await optOutOfEmail({ emailKey: emailKey(orgWide), organisationId: orgA, eventId: null, category: "event_messages" });
    // Another organisation's opt-out never marks a guest here.
    await optOutOfEmail({ emailKey: emailKey(kept), organisationId: orgB, eventId: null, category: "event_messages" });
  });

  it("the broadcast count says how many unsubscribed, for owners and admins only", async () => {
    const input = { organisationSlug: orgASlug, eventId: eventA2, statuses: [RsvpStatus.CONFIRMED] };
    expect(await countBroadcastRecipientsForUser(adminId, input)).toEqual({ ok: true, data: { count: 3, unsubscribed: 2 } });
    expect(await countBroadcastRecipientsForUser(memberId, input)).toMatchObject({ ok: false });
    expect(await countBroadcastRecipientsForUser(adminId, { ...input, eventId: eventB1 })).toMatchObject({ ok: false });
  });

  it("marks unsubscribed guests in Guests · People", async () => {
    const page = await listAttendeesPage({ kind: "event", eventId: eventA2, organisationId: orgA }, {}, { origin: "https://events.example.test", teamMode: false });
    const marks = Object.fromEntries(page.rows.map((row) => [row.guestEmail, row.emailUnsubscribed]));
    expect(marks).toEqual({ [skipped]: true, [kept]: false, [orgWide]: true });
    expect(JSON.stringify(page.rows)).not.toContain(emailKey(skipped));
  });

  it("adds an \"Unsubscribed from event emails\" column to the attendee CSV, in the same access as before", async () => {
    identity.userId = adminId;
    const response = await exportAttendees(new Request(`https://events.example.test/api/exports/events/${eventA2}/attendees`), { params: Promise.resolve({ eventId: eventA2 }) });
    expect(response.status).toBe(200);
    const [header, ...lines] = (await response.text()).replace(/^﻿/, "").trim().split(/\r?\n/);
    expect(header!.endsWith(",Unsubscribed from event emails")).toBe(true);
    expect(lines.find((line) => line.includes(skipped))!.endsWith(",Yes")).toBe(true);
    expect(lines.find((line) => line.includes(orgWide))!.endsWith(",Yes")).toBe(true);
    expect(lines.find((line) => line.includes(kept))!.endsWith(",")).toBe(true);
    identity.userId = memberId;
    expect((await exportAttendees(new Request(`https://events.example.test/api/exports/events/${eventA2}/attendees`), { params: Promise.resolve({ eventId: eventA2 }) })).status).toBe(404);
  });

  it("leaves unsubscribed guests out of the attendance card's \"not asked\" count", async () => {
    const status = await loadAttendanceCheckStatus({ id: eventA2, organisationId: orgA, attendanceCheckReleaseOnDecline: false });
    expect(status.notAsked).toBe(1);
    expect(status.notAskedUnsubscribed).toBe(2);
    await prisma.emailPreference.deleteMany({ where: { organisationId: orgA } });
    const after = await loadAttendanceCheckStatus({ id: eventA2, organisationId: orgA, attendanceCheckReleaseOnDecline: false });
    expect(after).toMatchObject({ notAsked: 3, notAskedUnsubscribed: 0 });
  });
});

// Last: it uses up the shared rate limit buckets of this process.
describe("the preferences page action", () => {
  it("the action refuses a malformed token and bad input, and limits changes per link", async () => {
    const email = address("page-action");
    const token = tokenFor(email, orgA, eventA1);
    expect(await changeEmailPreference("nonsense", { scope: "event", subscribed: false })).toMatchObject({ ok: false });
    expect(await changeEmailPreference(token, { scope: "everything", subscribed: false })).toEqual({ ok: false, error: "Choose what to change." });
    expect(await changeEmailPreference(token, { scope: "event", subscribed: false, extra: 1 })).toEqual({ ok: false, error: "Choose what to change." });
    let refused = 0;
    for (let index = 0; index < 32; index += 1) {
      const result = await changeEmailPreference(token, { scope: "event", subscribed: index % 2 === 0 });
      if (!result.ok) refused += 1;
    }
    expect(refused).toBeGreaterThan(0);
  });
});
