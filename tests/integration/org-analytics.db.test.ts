import { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, MembershipRole, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ id: "" }));
const limiter = vi.hoisted(() => ({ allowed: true }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/rateLimit")>()), checkRateLimitById: async () => limiter.allowed }));

import { prisma } from "@/lib/db";
import { loadOrgAnalyticsRows, loadRepeatAttendance } from "@/lib/orgAnalytics";
import { orgAnalyticsWindow } from "@/lib/orgAnalyticsMetrics";
import { GET } from "@/app/api/exports/orgs/[orgSlug]/analytics/route";

/*
 * Organisation analytics (lib/orgAnalytics.ts and the CSV route): counts stay
 * inside one organisation, drafts, cancelled and future events are left out,
 * repeat attendance never reaches into another organisation, and the CSV is
 * owner/admin only, audited, and free of emails.
 */

const suffix = randomUUID().replace(/-/g, "");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const now = new Date();
let counter = 0;
const orgs: Record<"a" | "b", { id: string; slug: string }> = { a: { id: "", slug: "" }, b: { id: "", slug: "" } };
const users: Record<"owner" | "admin" | "member" | "outsider", string> = { owner: "", admin: "", member: "", outsider: "" };

async function makeEvent(org: "a" | "b", overrides: { status?: EventStatus; daysAgo?: number; capacity?: number; feedback?: number } = {}) {
  counter += 1;
  const start = new Date(now.getTime() - (overrides.daysAgo ?? 10) * DAY);
  const event = await prisma.event.create({
    data: {
      organisationId: orgs[org].id,
      title: `Org analytics ${counter}`,
      slug: `org-analytics-${counter}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 2 * HOUR),
      timezone: "UTC",
      status: overrides.status ?? EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      capacity: overrides.capacity ?? null,
      page: { create: { isPublished: overrides.status !== EventStatus.DRAFT } },
    },
  });
  if (overrides.feedback != null) {
    const form = await prisma.eventFeedbackForm.create({ data: { eventId: event.id } });
    for (let index = 0; index < overrides.feedback; index += 1) await prisma.eventFeedbackResponse.create({ data: { formId: form.id } });
  }
  return event;
}

async function addGuest(target: { eventId?: string; eventInstanceId?: string }, email: string, status: RsvpStatus, extra: { checkedIn?: boolean; isCrew?: boolean } = {}) {
  return prisma.rSVP.create({
    data: { ...target, status, attendeeKey: `guest:${email}`, guestName: "Guest", guestEmail: email, checkedInAt: extra.checkedIn ? now : null, isCrew: extra.isCrew ?? false },
  });
}

const person = (name: string) => `${name}-${suffix}@example.test`;

async function exportCsv(slug: string, range = "12m") {
  return GET(new Request(`http://localhost/api/exports/orgs/${slug}/analytics?range=${range}`), { params: Promise.resolve({ orgSlug: slug }) });
}

beforeAll(async () => {
  for (const key of ["a", "b"] as const) {
    const slug = `org-analytics-${key}-${suffix}`;
    orgs[key] = { id: (await prisma.organisation.create({ data: { name: `Analytics ${key.toUpperCase()}`, slug } })).id, slug };
  }
  const user = async (name: string, org: "a" | "b", role: MembershipRole) =>
    (await prisma.user.create({ data: { email: `${name}-${suffix}@example.test`, name, emailVerified: now, memberships: { create: { organisationId: orgs[org].id, role } } } })).id;
  users.owner = await user("owner", "a", MembershipRole.OWNER);
  users.admin = await user("admin", "a", MembershipRole.ADMIN);
  users.member = await user("member", "a", MembershipRole.MEMBER);
  users.outsider = await user("outsider", "b", MembershipRole.OWNER);
});

beforeEach(() => {
  identity.id = "";
  limiter.allowed = true;
});

afterAll(async () => {
  for (const org of Object.values(orgs)) {
    await prisma.event.deleteMany({ where: { organisationId: org.id } });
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

  it("counts started, published or hidden events and series dates of the organisation in the window", async () => {
    const { rows, truncated } = await loadOrgAnalyticsRows(orgs.a.id, orgAnalyticsWindow("12m", now));
    expect(truncated).toBe(false);
    expect(rows.map((row) => row.id).sort()).toEqual([counted.id, hidden.id, instance.id].sort());
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(counted.id)).toMatchObject({ kind: "event", responded: 5, going: 4, waitlisted: 1, checkedIn: 2, crew: 1, capacity: 10, feedback: 2 });
    expect(byId.get(hidden.id)).toMatchObject({ going: 3, checkedIn: 1, crew: 1, feedback: null });
    expect(byId.get(instance.id)).toMatchObject({ kind: "occurrence", title: "Weekly", going: 1, checkedIn: 1, feedback: null });

    const all = await loadOrgAnalyticsRows(orgs.a.id, orgAnalyticsWindow("all", now));
    expect(all.rows).toHaveLength(4);
  });

  it("counts returning people inside the organisation only, without crew", async () => {
    const { rows } = await loadOrgAnalyticsRows(orgs.a.id, orgAnalyticsWindow("12m", now));
    const repeat = await loadRepeatAttendance(rows);
    // Ada (3 events) and Bo (2) had a place at two or more; Cy at one. B's event and the crew are not counted.
    expect(repeat).toMatchObject({ people: 3, repeat: 2, cameBack: 1 });
    expect(await loadRepeatAttendance([])).toMatchObject({ people: 0, repeat: 0 });
  });

  it("exports a CSV to owners and admins, audited with the range and without emails", async () => {
    for (const actor of [users.owner, users.admin]) {
      identity.id = actor;
      const response = await exportCsv(orgs.a.slug);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(response.headers.get("content-type")).toContain("text/csv");
      const body = await response.text();
      expect(body.trim().split("\n")).toHaveLength(4);
      expect(body).toContain("Weekly");
      expect(body).not.toContain("@example.test");
    }
    const audits = await prisma.auditEvent.findMany({ where: { organisationId: orgs.a.id, action: "ORG_ANALYTICS_EXPORTED" } });
    expect(audits).toHaveLength(2);
    expect(audits[0]!.metadata).toEqual({ range: "12m", rows: 3 });
  });

  it("answers every refusal and malformed request with the same empty 404", async () => {
    const refusals: Array<[string, string, string]> = [
      ["", orgs.a.slug, "12m"],
      [users.member, orgs.a.slug, "12m"],
      [users.outsider, orgs.a.slug, "12m"],
      [users.owner, orgs.b.slug, "12m"],
      [users.owner, orgs.a.slug, "forever"],
      [users.owner, "Not A Slug", "12m"],
      [users.owner, `missing-${suffix}`, "12m"],
    ];
    for (const [actor, slug, range] of refusals) {
      identity.id = actor;
      const response = await exportCsv(slug, range);
      expect(response.status, `${actor || "signed out"} ${slug} ${range}`).toBe(404);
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
