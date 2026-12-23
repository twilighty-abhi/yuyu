import { randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, MembershipRole, RsvpStatus, type Event, type EventGroup } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Event-group passes in the rest of the product (docs/EVENT_GROUPS.md): the
 * PASS_REQUIRED refusal, reserved event slugs, editing, deleting and undoing
 * a pass registration, feedback lookup by email, and attendance confirmation
 * being off for grouped events.
 */

const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/publicUrl", () => ({ getRequestOrigin: async () => "https://yuyu.example.test" }));

import { prisma } from "@/lib/db";
import { GROUPED_EVENT_REGISTRATION, submitManualGuestRsvpCore, submitRsvpCore } from "@/lib/rsvpCore";
import { flushWebhookEmits } from "@/lib/webhooks/emit";
import { createEvent } from "@/app/actions/event";
import { deleteRsvpForUser, restoreRsvpForUser, updateRsvpRegistrationForUser } from "@/lib/core/rsvpAdmin";
import { addEventToGroup, removeEventFromGroup } from "@/lib/core/eventGroups";
import { bookGroupPasses } from "@/lib/core/groupPasses";
import { submitFeedback } from "@/lib/feedback";
import {
  GROUPED_EVENT_ATTENDANCE_ERROR,
  issueAttendanceLinkForUser,
  previewAttendanceCheckSendForUser,
  remindAttendanceChecksForUser,
  sendAttendanceChecksForUser,
  setAttendanceReleaseOnDeclineForUser,
} from "@/lib/core/attendanceCheck";

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `pass-guards-${suffix}`;
const startedAt = new Date();
let organisationId = "";
let ownerId = "";
let sequence = 0;

function email(label: string) {
  sequence += 1;
  return `${label}-${sequence}-${suffix}@example.test`;
}

async function makeGroup(isPublished = true) {
  sequence += 1;
  return prisma.eventGroup.create({
    data: { organisationId, title: `Fest ${sequence}`, slug: `fest-${sequence}`, startDateTime: new Date("2035-03-01T00:00:00.000Z"), endDateTime: new Date("2035-03-05T00:00:00.000Z"), timezone: "UTC", isPublished },
  });
}

async function makeEvent(group: EventGroup | null, options: { capacity?: number } = {}): Promise<Event> {
  sequence += 1;
  return prisma.event.create({
    data: {
      organisationId,
      title: `Talk ${sequence}`,
      slug: `talk-${suffix}-${sequence}`,
      startDateTime: new Date("2035-03-02T10:00:00.000Z"),
      endDateTime: new Date("2035-03-02T12:00:00.000Z"),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      capacity: options.capacity ?? null,
      eventGroupId: group?.id ?? null,
      groupRole: group ? EventGroupRole.ACTIVITY : null,
      page: { create: { isPublished: true } },
    },
  });
}

async function bookPass(group: EventGroup, eventIds: string[], contactEmail = email("contact"), name = "Asha Contact") {
  const result = await bookGroupPasses(
    { orgSlug, groupSlug: group.slug, contactName: name, contactEmail, people: [{ name, eventIds }] },
    { userId: null, preview: true },
  );
  if (!result.ok || result.data.kind !== "created") throw new Error(`booking failed: ${JSON.stringify(result)}`);
  const pass = await prisma.pass.findUniqueOrThrow({ where: { viewToken: result.data.viewToken }, include: { rsvps: true } });
  return { pass, contactEmail };
}

const ctx = () => ({ organisationId, actorUserId: ownerId });

describe.sequential("event-group pass guards", () => {
  beforeAll(async () => {
    const owner = await prisma.user.create({ data: { name: "Guard owner", email: `guard-owner-${suffix}@example.test`, emailVerified: new Date() } });
    ownerId = owner.id;
    const org = await prisma.organisation.create({ data: { name: `Pass guards ${suffix}`, slug: orgSlug, memberships: { create: { userId: ownerId, role: MembershipRole.OWNER } } } });
    organisationId = org.id;
  });

  beforeEach(() => {
    identity.id = "";
  });

  afterAll(async () => {
    await flushWebhookEmits();
    if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
    if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } });
    await prisma.outboxMessage.deleteMany({ where: { createdAt: { gte: startedAt } } });
    await prisma.$disconnect();
  });

  describe("PASS_REQUIRED", () => {
    it("points to the group page only once the group is published", async () => {
      const hidden = await makeGroup(false);
      const hiddenEvent = await makeEvent(hidden);
      const refused = await submitRsvpCore({ orgSlug, eventSlug: hiddenEvent.slug, guestEmail: email("direct"), name: "Direct Person", answers: {} }, { userId: null });
      expect(refused).toEqual({ ok: false, error: GROUPED_EVENT_REGISTRATION, code: "PASS_REQUIRED" });
      expect(JSON.stringify(refused)).not.toContain(hidden.slug);

      const published = await makeGroup(true);
      const publishedEvent = await makeEvent(published);
      const pointed = await submitRsvpCore({ orgSlug, eventSlug: publishedEvent.slug, guestEmail: email("direct"), name: "Direct Person", answers: {} }, { userId: null });
      expect(pointed).toMatchObject({ ok: false, code: "PASS_REQUIRED", error: expect.stringContaining(`/${orgSlug}/g/${published.slug}`) });

      const manual = await submitManualGuestRsvpCore({ organisationSlug: orgSlug, eventId: publishedEvent.id, guestEmail: email("manual"), name: "Manual Person" }, { organisationId });
      expect(manual).toMatchObject({ ok: false, code: "PASS_REQUIRED" });
      await expect(prisma.rSVP.count({ where: { eventId: { in: [hiddenEvent.id, publishedEvent.id] } } })).resolves.toBe(0);
    });
  });

  describe("reserved event slugs", () => {
    it("never generates g or i as an event address", async () => {
      identity.id = ownerId;
      const start = new Date(Date.now() + 400 * 24 * 60 * 60_000);
      const base = {
        organisationSlug: orgSlug,
        aboutHtml: "<p>A short event.</p>",
        startDateTime: start.toISOString(),
        endDateTime: new Date(start.getTime() + 2 * 60 * 60_000).toISOString(),
        timezone: "UTC",
        isOnline: false,
        location: "Main hall",
      };
      const g = await createEvent({ ...base, title: "G" });
      const i = await createEvent({ ...base, title: "I" });
      expect(g).toMatchObject({ ok: true, data: { slug: "g-1" } });
      expect(i).toMatchObject({ ok: true, data: { slug: "i-1" } });
    });
  });

  describe("editing, deleting and undoing a pass registration", () => {
    it("keeps the pass attendee key when the guest's email is edited", async () => {
      identity.id = ownerId;
      const group = await makeGroup();
      const event = await makeEvent(group);
      const { pass } = await bookPass(group, [event.id]);
      const rsvp = pass.rsvps[0]!;
      const result = await updateRsvpRegistrationForUser(ownerId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: rsvp.id, name: "Renamed Person", guestEmail: email("edited") });
      expect(result).toMatchObject({ ok: true });
      await expect(prisma.rSVP.findUniqueOrThrow({ where: { id: rsvp.id } })).resolves.toMatchObject({ attendeeKey: `pass:${pass.id}`, passId: pass.id, guestName: "Renamed Person" });
    });

    it("restores a deleted pass registration onto its pass", async () => {
      identity.id = ownerId;
      const group = await makeGroup();
      const event = await makeEvent(group);
      const { pass } = await bookPass(group, [event.id]);
      const rsvp = pass.rsvps[0]!;
      const removed = await deleteRsvpForUser(ownerId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: rsvp.id });
      if (!removed.ok || !removed.data) throw new Error("delete failed");
      await expect(prisma.rSVP.count({ where: { passId: pass.id } })).resolves.toBe(0);
      await expect(restoreRsvpForUser(ownerId, { organisationSlug: orgSlug, undoId: removed.data.undoId })).resolves.toEqual({ ok: true });
      await expect(prisma.rSVP.findUniqueOrThrow({ where: { eventId_passId: { eventId: event.id, passId: pass.id } } })).resolves.toMatchObject({
        checkInToken: rsvp.checkInToken,
        attendeeKey: `pass:${pass.id}`,
        status: RsvpStatus.CONFIRMED,
      });
    });

    it("refuses the undo when the pass is gone", async () => {
      const group = await makeGroup();
      const event = await makeEvent(group);
      const { pass } = await bookPass(group, [event.id]);
      const removed = await deleteRsvpForUser(ownerId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: pass.rsvps[0]!.id });
      if (!removed.ok || !removed.data) throw new Error("delete failed");
      await prisma.pass.delete({ where: { id: pass.id } });
      await expect(restoreRsvpForUser(ownerId, { organisationSlug: orgSlug, undoId: removed.data.undoId })).resolves.toMatchObject({ ok: false, error: expect.stringContaining("event group") });
      await expect(prisma.rSVP.count({ where: { eventId: event.id } })).resolves.toBe(0);
    });

    it("refuses the undo when the event moved to another group", async () => {
      const group = await makeGroup();
      const other = await makeGroup();
      const event = await makeEvent(group);
      const { pass } = await bookPass(group, [event.id]);
      const removed = await deleteRsvpForUser(ownerId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: pass.rsvps[0]!.id });
      if (!removed.ok || !removed.data) throw new Error("delete failed");
      await expect(removeEventFromGroup(ctx(), group.id, event.id)).resolves.toMatchObject({ ok: true });
      await expect(addEventToGroup(ctx(), other.id, event.id, "ACTIVITY")).resolves.toMatchObject({ ok: true });
      await expect(restoreRsvpForUser(ownerId, { organisationSlug: orgSlug, undoId: removed.data.undoId })).resolves.toMatchObject({ ok: false, error: expect.stringContaining("event group") });
      await expect(prisma.rSVP.count({ where: { eventId: event.id } })).resolves.toBe(0);
    });

    it("refuses the undo when the event left its group", async () => {
      const group = await makeGroup();
      const event = await makeEvent(group);
      const { pass } = await bookPass(group, [event.id]);
      const removed = await deleteRsvpForUser(ownerId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: pass.rsvps[0]!.id });
      if (!removed.ok || !removed.data) throw new Error("delete failed");
      await expect(removeEventFromGroup(ctx(), group.id, event.id)).resolves.toMatchObject({ ok: true });
      await expect(restoreRsvpForUser(ownerId, { organisationSlug: orgSlug, undoId: removed.data.undoId })).resolves.toMatchObject({ ok: false, error: expect.stringContaining("no longer part of its event group") });
      await expect(prisma.rSVP.count({ where: { eventId: event.id } })).resolves.toBe(0);
    });

    it("refuses the undo when the pass registered for the event again", async () => {
      const group = await makeGroup();
      const event = await makeEvent(group);
      const { pass } = await bookPass(group, [event.id]);
      const removed = await deleteRsvpForUser(ownerId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: pass.rsvps[0]!.id });
      if (!removed.ok || !removed.data) throw new Error("delete failed");
      await prisma.rSVP.create({ data: { eventId: event.id, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestEmail: "again@example.test", guestName: "Again" } });
      await expect(restoreRsvpForUser(ownerId, { organisationSlug: orgSlug, undoId: removed.data.undoId })).resolves.toMatchObject({ ok: false, error: expect.stringContaining("already registered") });
      await expect(prisma.rSVP.count({ where: { eventId: event.id, passId: pass.id } })).resolves.toBe(1);
    });
  });

  describe("feedback lookup by email (which registration a typed address mails)", () => {
    async function feedbackEvent(group: EventGroup | null) {
      const event = await makeEvent(group);
      const form = await prisma.eventFeedbackForm.create({ data: { eventId: event.id, isOpen: true, certificateEnabled: true } });
      await prisma.eventFeedbackField.create({ data: { formId: form.id, key: "comment", label: "Comment", type: "TEXTAREA", required: true, sortOrder: 1 } });
      return event;
    }
    const usedRsvp = async (eventId: string) => (await prisma.eventFeedbackResponse.findMany({ where: { form: { eventId } }, select: { rsvpId: true } })).map((row) => row.rsvpId);
    // A typed address never links the response (docs/SECURITY.md): the
    // registration it picks is the one whose own address gets the certificate link.
    const mailedRsvps = async (eventId: string) => {
      const ids = new Set((await prisma.rSVP.findMany({ where: { eventId }, select: { id: true } })).map((row) => row.id));
      const rows = await prisma.outboxMessage.findMany({ where: { kind: "feedback-certificate" }, select: { payload: true } });
      return rows.map((row) => (row.payload as { rsvpId: string }).rsvpId).filter((id) => ids.has(id));
    };

    it("uses a single pass registration for that email", async () => {
      const group = await makeGroup();
      const event = await feedbackEvent(group);
      const { pass, contactEmail } = await bookPass(group, [event.id]);
      const result = await submitFeedback({ orgSlug, eventSlug: event.slug, email: contactEmail.toUpperCase(), answers: { comment: "Great" } });
      expect(result).toEqual({ ok: true, data: { certificateToken: null } });
      await expect(usedRsvp(event.id)).resolves.toEqual([null]);
      await expect(mailedRsvps(event.id)).resolves.toEqual([pass.rsvps[0]!.id]);
    });

    it("refuses when several pass registrations share the email", async () => {
      const group = await makeGroup();
      const event = await feedbackEvent(group);
      const shared = email("family");
      await bookPass(group, [event.id], shared);
      // A second person on the same email (registering others arrives later; seeded directly).
      const booking = await prisma.passBooking.findFirstOrThrow({ where: { eventGroupId: group.id, contactEmail: shared } });
      const second = await prisma.pass.create({ data: { bookingId: booking.id, eventGroupId: group.id, name: "Second Person", scanCode: `yyp_${randomUUID().replaceAll("-", "")}`, viewToken: `${randomUUID().replaceAll("-", "")}${randomUUID().replaceAll("-", "")}`.slice(0, 43), sortOrder: 1 } });
      await prisma.rSVP.create({ data: { eventId: event.id, passId: second.id, attendeeKey: `pass:${second.id}`, guestEmail: shared, guestName: "Second Person" } });
      const result = await submitFeedback({ orgSlug, eventSlug: event.slug, email: shared, answers: { comment: "Great" } });
      // The same answer as for any address; the address can't say whose certificate it is, so nobody is mailed.
      expect(result).toEqual({ ok: true, data: { certificateToken: null } });
      await expect(usedRsvp(event.id)).resolves.toEqual([null]);
      await expect(mailedRsvps(event.id)).resolves.toEqual([]);
    });

    it("prefers the person's own registration over pass registrations", async () => {
      const event = await feedbackEvent(null);
      const shared = email("own");
      const group = await makeGroup();
      const booking = await prisma.passBooking.create({ data: { eventGroupId: group.id, contactName: "Contact", contactEmail: shared, manageTokenHash: randomUUID().replaceAll("-", "").padEnd(64, "0") } });
      const pass = await prisma.pass.create({ data: { bookingId: booking.id, eventGroupId: group.id, name: "Pass Person", scanCode: `yyp_${randomUUID().replaceAll("-", "")}`, viewToken: `${randomUUID().replaceAll("-", "")}${randomUUID().replaceAll("-", "")}`.slice(0, 43) } });
      // A leftover pass registration on an event that has since left its group.
      const passRsvp = await prisma.rSVP.create({ data: { eventId: event.id, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestEmail: shared, guestName: "Pass Person" } });
      const own = await prisma.rSVP.create({ data: { eventId: event.id, attendeeKey: `guest:${shared}`, guestEmail: shared, guestName: "Own Person" } });
      const result = await submitFeedback({ orgSlug, eventSlug: event.slug, email: shared, answers: { comment: "Great" } });
      expect(result.ok).toBe(true);
      await expect(mailedRsvps(event.id)).resolves.toEqual([own.id]);
      expect(passRsvp.id).not.toBe(own.id);
    });
  });

  describe("attendance confirmation", () => {
    it("is refused for every action on a grouped event", async () => {
      const group = await makeGroup();
      const event = await makeEvent(group);
      await bookPass(group, [event.id]);
      const ref = { organisationSlug: orgSlug, eventId: event.id };
      const refusal = { ok: false, error: GROUPED_EVENT_ATTENDANCE_ERROR };
      await expect(previewAttendanceCheckSendForUser(ownerId, ref)).resolves.toEqual(refusal);
      await expect(sendAttendanceChecksForUser(ownerId, ref)).resolves.toEqual(refusal);
      await expect(remindAttendanceChecksForUser(ownerId, ref)).resolves.toEqual(refusal);
      await expect(setAttendanceReleaseOnDeclineForUser(ownerId, { ...ref, releaseOnDecline: true })).resolves.toEqual(refusal);
      const rsvp = await prisma.rSVP.findFirstOrThrow({ where: { eventId: event.id } });
      await expect(issueAttendanceLinkForUser(ownerId, { ...ref, rsvpId: rsvp.id })).resolves.toEqual(refusal);
      await expect(prisma.attendanceCheck.count({ where: { eventId: event.id } })).resolves.toBe(0);
      await expect(prisma.outboxMessage.count({ where: { kind: "attendance-check", createdAt: { gte: startedAt } } })).resolves.toBe(0);
    });
  });
});
