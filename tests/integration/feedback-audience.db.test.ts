import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EventPrivacyType, EventStatus, RsvpStatus } from "@prisma/client";

const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: vi.fn(),
}));

import { prisma } from "@/lib/db";
import { submitFeedback } from "@/lib/feedback";
import { loadPublicFeedbackForm } from "@/lib/mobile/publicEvents";
import FeedbackPage from "@/app/[orgSlug]/[eventSlug]/feedback/page";

/*
 * The public feedback form has the event page's audience
 * (`canReachFeedbackForm`, lib/feedback.ts): a published event whose website
 * is not released, and an invite-only event for anyone but a signed-in
 * invited viewer or an organiser, answer exactly like an event that does not
 * exist, on the page, on the mobile form endpoint and on submission. A
 * personal feedback link (`?t=`, the guest's ticket token for a confirmed
 * registration of that event) also opens it, for invited guests without an
 * account.
 */

const suffix = randomUUID().replace(/-/g, "");
const orgSlug = `feedback-audience-${suffix}`;
const SECRET_TITLE = `Private gathering feedback ${suffix}`;
const SECRET_QUESTION = `Which board members did you meet ${suffix}?`;
const NOT_OPEN = { ok: false, error: "Feedback is not open for this event." };
let organisationId = "";
const tickets = { invited: "", otherEvent: "", waitlisted: "" };
const users = { invited: "", stranger: "", unverified: "", admin: "" };
const slugs = { inviteOnly: `invite-only-${suffix}`, unreleased: `unreleased-${suffix}`, open: `open-${suffix}`, missing: `missing-${suffix}` };

async function event(slug: string, privacyType: EventPrivacyType, released: boolean) {
  return prisma.event.create({
    data: {
      organisationId, title: `Gathering ${slug}`, slug, timezone: "UTC",
      startDateTime: new Date("2031-01-01T10:00:00.000Z"), endDateTime: new Date("2031-01-01T11:00:00.000Z"),
      status: EventStatus.PUBLISHED, privacyType,
      page: { create: { isPublished: released } },
      feedbackForm: { create: { isOpen: true, title: SECRET_TITLE, fields: { create: [{ key: "q1", label: SECRET_QUESTION, type: "TEXT", sortOrder: 0 }] } } },
    },
  });
}

const submit = (eventSlug: string, viewerUserId: string | null, ticketToken?: string) => submitFeedback({ orgSlug, eventSlug, answers: { q1: "Everyone" }, ...(ticketToken ? { ticketToken } : {}) }, { viewerUserId });
const responses = (eventSlug: string) => prisma.eventFeedbackResponse.count({ where: { form: { event: { organisationId, slug: eventSlug } } } });

async function page(eventSlug: string, viewerUserId: string | null, ticketToken?: string) {
  identity.id = viewerUserId ?? "";
  try {
    return await FeedbackPage({ params: Promise.resolve({ orgSlug, eventSlug }), searchParams: Promise.resolve(ticketToken ? { t: ticketToken } : {}) });
  } finally {
    identity.id = "";
  }
}

describe.sequential("the feedback form follows the event page's audience", () => {
  beforeAll(async () => {
    organisationId = (await prisma.organisation.create({ data: { name: "Feedback audience", slug: orgSlug } })).id;
    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      const user = await prisma.user.create({ data: { name: `Audience ${key}`, email: `audience-${key}-${suffix}@example.test`, emailVerified: key === "unverified" ? null : new Date() } });
      users[key] = user.id;
    }
    await prisma.membership.create({ data: { userId: users.admin, organisationId, role: "ADMIN" } });
    const inviteOnly = await event(slugs.inviteOnly, EventPrivacyType.INVITE_ONLY, true);
    await prisma.eventInvite.createMany({
      data: [
        { eventId: inviteOnly.id, email: `audience-invited-${suffix}@example.test` },
        // On the list, but the account never proved it owns the address.
        { eventId: inviteOnly.id, email: `audience-unverified-${suffix}@example.test` },
      ],
    });
    await event(slugs.unreleased, EventPrivacyType.PUBLIC, false);
    const open = await event(slugs.open, EventPrivacyType.PUBLIC, true);
    // Invited guests registered without an account, and a ticket of another event.
    tickets.invited = (await prisma.rSVP.create({ data: { eventId: inviteOnly.id, attendeeKey: `guest:ticket-${suffix}@example.test`, guestEmail: `ticket-${suffix}@example.test`, guestName: "Ticket Holder", status: RsvpStatus.CONFIRMED } })).checkInToken;
    tickets.waitlisted = (await prisma.rSVP.create({ data: { eventId: inviteOnly.id, attendeeKey: `guest:waiting-${suffix}@example.test`, guestEmail: `waiting-${suffix}@example.test`, guestName: "Waiting", status: RsvpStatus.WAITLISTED } })).checkInToken;
    tickets.otherEvent = (await prisma.rSVP.create({ data: { eventId: open.id, attendeeKey: `guest:other-${suffix}@example.test`, guestEmail: `other-${suffix}@example.test`, guestName: "Other", status: RsvpStatus.CONFIRMED } })).checkInToken;
  });

  afterAll(async () => {
    if (organisationId) await prisma.organisation.deleteMany({ where: { id: organisationId } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(users).filter(Boolean) } } });
    await prisma.$disconnect();
  });

  it("keeps a public, released event's form open to everyone", async () => {
    await expect(loadPublicFeedbackForm(orgSlug, slugs.open, null)).resolves.toMatchObject({ title: SECRET_TITLE, open: true });
    await expect(page(slugs.open, null)).resolves.toBeTruthy();
    await expect(submit(slugs.open, null)).resolves.toEqual({ ok: true, data: { certificateToken: null } });
    await expect(responses(slugs.open)).resolves.toBe(1);
  });

  it.each([
    ["a signed-out caller", () => null],
    ["a signed-in account that is not invited", () => users.stranger],
    ["an invited address whose account is not verified", () => users.unverified],
  ])("hides an invite-only event's form from %s, like an event that does not exist", async (_label, viewer) => {
    const missing = await submit(slugs.missing, viewer());
    expect(missing).toEqual(NOT_OPEN);
    await expect(submit(slugs.inviteOnly, viewer())).resolves.toEqual(missing);
    await expect(loadPublicFeedbackForm(orgSlug, slugs.inviteOnly, viewer())).resolves.toBeNull();
    await expect(page(slugs.inviteOnly, viewer())).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(page(slugs.missing, viewer())).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(responses(slugs.inviteOnly)).resolves.toBe(0);
  });

  it("opens an invite-only event's form to a signed-in invited attendee and to an organiser", async () => {
    await expect(loadPublicFeedbackForm(orgSlug, slugs.inviteOnly, users.invited)).resolves.toMatchObject({ title: SECRET_TITLE, fields: [{ label: SECRET_QUESTION }] });
    await expect(page(slugs.inviteOnly, users.invited)).resolves.toBeTruthy();
    await expect(submit(slugs.inviteOnly, users.invited)).resolves.toEqual({ ok: true, data: { certificateToken: null } });
    await expect(loadPublicFeedbackForm(orgSlug, slugs.inviteOnly, users.admin)).resolves.toMatchObject({ open: true });
    await expect(page(slugs.inviteOnly, users.admin)).resolves.toBeTruthy();
    // The viewer only opens the form: the response itself stays anonymous.
    const stored = await prisma.eventFeedbackResponse.findMany({ where: { form: { event: { organisationId, slug: slugs.inviteOnly } } }, select: { rsvpId: true, certificateToken: true } });
    expect(stored).toEqual([{ rsvpId: null, certificateToken: null }]);
  });

  it("hides the form of a published event whose website is not released", async () => {
    await expect(loadPublicFeedbackForm(orgSlug, slugs.unreleased, null)).resolves.toBeNull();
    await expect(page(slugs.unreleased, null)).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(submit(slugs.unreleased, null)).resolves.toEqual(NOT_OPEN);
    await expect(submit(slugs.unreleased, users.stranger)).resolves.toEqual(NOT_OPEN);
    await expect(responses(slugs.unreleased)).resolves.toBe(0);
    // An organiser previews it, as on the event page.
    await expect(loadPublicFeedbackForm(orgSlug, slugs.unreleased, users.admin)).resolves.toMatchObject({ open: true });
  });

  it("opens an invite-only event's form to the holder of a personal feedback link for that event", async () => {
    const before = await responses(slugs.inviteOnly);
    await expect(page(slugs.inviteOnly, null, tickets.invited)).resolves.toBeTruthy();
    await expect(submit(slugs.inviteOnly, null, tickets.invited)).resolves.toEqual({ ok: true, data: { certificateToken: null } });
    await expect(responses(slugs.inviteOnly)).resolves.toBe(before + 1);
  });

  it("does not open it for another event's ticket, a waitlisted ticket or a made-up token", async () => {
    for (const token of [tickets.otherEvent, tickets.waitlisted, "x".repeat(43)]) {
      await expect(page(slugs.inviteOnly, null, token)).rejects.toThrow("NEXT_NOT_FOUND");
      await expect(submit(slugs.inviteOnly, null, token)).resolves.toEqual(NOT_OPEN);
    }
  });
});
