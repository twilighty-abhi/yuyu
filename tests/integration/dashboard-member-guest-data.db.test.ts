import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// lib/permissions imports the Auth.js entry point; the loaders under test take the user id directly.
vi.mock("@/lib/auth", () => ({ auth: async () => null }));

import { prisma } from "@/lib/db";
import { getDashboardHome, loadAttendeeScope } from "@/lib/dashboardHome";
import { getOrgDashboard } from "@/lib/orgDashboard";
import { eventCapabilities } from "@/lib/eventDashboard/capabilities";

/*
 * A plain organisation MEMBER (no collaborator grant) gets no guest list, no
 * live numbers and no feedback responses on the event dashboard
 * (docs/PERMISSIONS.md). The dashboard home and the organisation overview
 * must not hand the same member attendee names (including pending-approval
 * applicants), arrivals at the door or feedback authors (audit 2026-12,
 * Y-18). tests/integration/dashboard-member-scope.db.test.ts covers the
 * per-grant rules in detail.
 */

const suffix = randomUUID().replace(/-/g, "");
const PENDING_NAME = `Pending Applicant ${suffix}`;
const DOOR_NAME = `Door Arrival ${suffix}`;
const FEEDBACK_NAME = `Feedback Author ${suffix}`;
const NEXT_NAME = `Nextup Guest ${suffix}`;
let organisationId = "";
let memberId = "";
let ownerId = "";
let orgSlug = "";

describe.sequential("a plain member's dashboard home and organisation overview", () => {
  beforeAll(async () => {
    const now = Date.now();
    const [owner, member, organisation] = await Promise.all([
      prisma.user.create({ data: { name: "Authz owner", email: `guest-data-owner-${suffix}@example.test`, emailVerified: new Date() } }),
      prisma.user.create({ data: { name: "Authz member", email: `guest-data-member-${suffix}@example.test`, emailVerified: new Date() } }),
      prisma.organisation.create({ data: { name: "Guest data org", slug: `guest-data-m1-${suffix}` } }),
    ]);
    ownerId = owner.id;
    memberId = member.id;
    organisationId = organisation.id;
    orgSlug = organisation.slug;
    await prisma.membership.createMany({
      data: [
        { userId: ownerId, organisationId, role: "OWNER" },
        { userId: memberId, organisationId, role: "MEMBER" },
      ],
    });
    // Live now, approval required: the most private kind of guest list.
    const live = await prisma.event.create({
      data: {
        organisationId,
        title: "Authz live event",
        slug: `guest-data-live-${suffix}`,
        status: "PUBLISHED",
        privacyType: "APPROVAL_REQUIRED",
        startDateTime: new Date(now - 60 * 60_000),
        endDateTime: new Date(now + 3 * 60 * 60_000),
        timezone: "UTC",
        page: { create: { isPublished: true } },
      },
    });
    // The soonest upcoming event, for the "Next up" card.
    const next = await prisma.event.create({
      data: {
        organisationId,
        title: "Authz next event",
        slug: `guest-data-next-${suffix}`,
        status: "PUBLISHED",
        privacyType: "INVITE_ONLY",
        startDateTime: new Date(now + 24 * 60 * 60_000),
        endDateTime: new Date(now + 26 * 60 * 60_000),
        timezone: "UTC",
        page: { create: { isPublished: true } },
      },
    });
    await prisma.rSVP.create({
      data: { eventId: live.id, guestName: PENDING_NAME, guestEmail: `pending-${suffix}@example.test`, attendeeKey: `guest:pending-${suffix}@example.test`, status: "PENDING_APPROVAL" },
    });
    await prisma.rSVP.create({
      data: { eventId: live.id, guestName: DOOR_NAME, guestEmail: `door-${suffix}@example.test`, attendeeKey: `guest:door-${suffix}@example.test`, status: "CONFIRMED", checkedInAt: new Date(now - 5 * 60_000) },
    });
    const author = await prisma.rSVP.create({
      data: { eventId: live.id, guestName: FEEDBACK_NAME, guestEmail: `fb-${suffix}@example.test`, attendeeKey: `guest:fb-${suffix}@example.test`, status: "CONFIRMED" },
    });
    await prisma.rSVP.create({
      data: { eventId: next.id, guestName: NEXT_NAME, guestEmail: `next-${suffix}@example.test`, attendeeKey: `guest:next-${suffix}@example.test`, status: "CONFIRMED" },
    });
    const form = await prisma.eventFeedbackForm.create({ data: { eventId: live.id, isOpen: true, certificateEnabled: true } });
    await prisma.eventFeedbackResponse.create({ data: { formId: form.id, rsvpId: author.id, certificateToken: randomUUID().replace(/-/g, "") } });
  });

  afterAll(async () => {
    if (organisationId) await prisma.organisation.deleteMany({ where: { id: organisationId } });
    await prisma.user.deleteMany({ where: { id: { in: [ownerId, memberId].filter(Boolean) } } });
    await prisma.$disconnect();
  });

  it("the event dashboard gives a plain member no guest, analytics, check-in or feedback capability (the documented rule)", () => {
    const member = eventCapabilities("MEMBER", []);
    expect(member.canManageRegistrations).toBe(false);
    expect(member.canViewAnalytics).toBe(false);
    expect(member.canViewFeedbackResponses).toBe(false);
    expect(member.canCheckIn).toBe(false);
  });

  it("the dashboard home never names registrants, pending applicants, arrivals or feedback authors to that member", async () => {
    const home = await getDashboardHome(memberId);
    const serialised = JSON.stringify(home);
    expect(serialised).not.toContain(PENDING_NAME);
    expect(serialised).not.toContain(DOOR_NAME);
    expect(serialised).not.toContain(FEEDBACK_NAME);
    // "Next up" shows first names of the newest confirmed guests.
    expect(home.next?.recentNames ?? []).toEqual([]);
  });

  it("the dashboard home gives that member no live door list or live attendance numbers", async () => {
    const home = await getDashboardHome(memberId);
    expect(home.live?.door ?? []).toEqual([]);
    expect(home.live?.checkedIn ?? 0).toBe(0);
  });

  it("the organisation overview (canManage=false) gives that member no attendee names", async () => {
    const dashboard = await getOrgDashboard({
      organisation: { id: organisationId, slug: orgSlug, logoUrl: null, description: "" },
      canManage: false,
      scope: await loadAttendeeScope(memberId, [{ role: "MEMBER", organisationId }]),
      view: "upcoming",
      query: "",
      pages: 1,
      month: undefined,
    });
    const serialised = JSON.stringify(dashboard);
    expect(serialised).not.toContain(DOOR_NAME);
    expect(serialised).not.toContain(PENDING_NAME);
  });

  it("CONTROL: the owner still sees the names (the fix must not hide them from managers)", async () => {
    const home = await getDashboardHome(ownerId);
    expect(JSON.stringify(home)).toContain(DOOR_NAME);
  });
});
