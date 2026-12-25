import { randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, MembershipRole, RsvpStatus, type Event, type EventGroup } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({
  isActionRateLimited: async () => false,
  isUserRateLimited: async () => false,
  isRegistrationRateLimited: async () => false,
  isPassManageLinkRateLimited: async () => false,
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { submitRsvpCore } from "@/lib/rsvpCore";
import { cancelRsvpForUser } from "@/lib/core/rsvpCancel";
import { deleteRsvpForUser, restoreRsvpForUser, updateRsvpRegistrationForUser } from "@/lib/core/rsvpAdmin";
import { approveRsvpForUser, promoteFromWaitlistForUser, rejectRsvpForUser } from "@/lib/core/rsvpLifecycle";
import { respondToAttendanceCheck, resolveAttendanceCheckByToken, sendAttendanceChecksForUser, setAttendanceReleaseOnDeclineForUser } from "@/lib/core/attendanceCheck";
import { resolveBroadcastRecipients } from "@/lib/eventBroadcast";
import { eligibleRegistrationByEmail } from "@/lib/feedback";
import { registrationRateLimit } from "@/lib/rateLimit";
import { bookGroupPasses, cancelEventWithManageToken, cancelManyWithManageToken } from "@/lib/core/groupPasses";
import { generatePassManageToken, generateScanCode, generateViewToken } from "@/lib/passTokens";
import { flushWebhookEmits } from "@/lib/webhooks/emit";

/*
 * A family is one unit (docs/FEATURES.md, "Registering children";
 * lib/familyUnits.ts): a parent and the children registered with them move
 * from the waitlist together and only when all of them fit, are approved,
 * declined, promoted and cancelled together (one person only when asked
 * explicitly), get one email per family, and stay whole under races. Email
 * lookups (certificates, broadcasts, attendance checks) go to the parent.
 */

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `families-${suffix}`;
let organisationId = "";
let organiserId = "";
let sequence = 0;
const startedAt = new Date();

const fresh = (label: string) => `fam-${label}-${randomUUID().slice(0, 8)}-${suffix}@example.test`;

async function createEvent(input: { capacity?: number | null; privacyType?: EventPrivacyType } = {}): Promise<Event> {
  sequence += 1;
  return prisma.event.create({
    data: {
      organisationId,
      title: `Family event ${sequence}`,
      slug: `fam-${suffix}-${sequence}`,
      startDateTime: new Date("2035-01-01T10:00:00.000Z"),
      endDateTime: new Date("2035-01-01T12:00:00.000Z"),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: input.privacyType ?? EventPrivacyType.PUBLIC,
      capacity: input.capacity ?? null,
      allowChildren: true,
      maxChildrenPerRegistration: 5,
      page: { create: { isPublished: true } },
    },
  });
}

/** Registers a guest (with children when given) and returns the rows, parent first. */
async function register(event: Event, label: string, children: string[] = []) {
  const email = fresh(label);
  const result = await submitRsvpCore(
    { orgSlug, eventSlug: event.slug, guestEmail: email, name: `${label} Parent`, answers: {} },
    { userId: null, ...(children.length ? { children: { children: children.map((name) => ({ name })), guardianConsent: true } } : {}) },
  );
  if (!result.ok) throw new Error(result.error);
  const rows = await prisma.rSVP.findMany({ where: { eventId: event.id, guestEmail: email }, orderBy: { attendeeKey: "asc" } });
  const parent = rows.find((row) => row.attendeeKey.startsWith("guest:"))!;
  return { email, parent, children: rows.filter((row) => row.id !== parent.id), all: [parent, ...rows.filter((row) => row.id !== parent.id)] };
}

/** Statuses in the order of `ids` (missing rows are undefined). */
const statusOf = async (ids: string[]) => {
  const rows = await prisma.rSVP.findMany({ where: { id: { in: ids } }, select: { id: true, status: true } });
  const byId = new Map(rows.map((row) => [row.id, row.status]));
  return ids.map((id) => byId.get(id));
};
const confirmedAt = (event: Event) => prisma.rSVP.count({ where: { eventId: event.id, status: RsvpStatus.CONFIRMED } });
const statusEmails = (to: string) => prisma.outboxMessage.findMany({ where: { kind: "rsvp-status", createdAt: { gte: startedAt }, payload: { path: ["to"], equals: to } } });

describe.sequential("families move as one unit", () => {
  beforeAll(async () => {
    organiserId = (await prisma.user.create({ data: { email: `fam-owner-${suffix}@example.test`, name: "Family Owner", emailVerified: new Date() } })).id;
    organisationId = (await prisma.organisation.create({ data: { name: `Families ${suffix}`, slug: orgSlug } })).id;
    await prisma.membership.create({ data: { userId: organiserId, organisationId, role: MembershipRole.OWNER } });
  });

  afterAll(async () => {
    await flushWebhookEmits();
    await prisma.outboxMessage.deleteMany({ where: { createdAt: { gte: startedAt } } });
    if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
    await prisma.user.deleteMany({ where: { email: { endsWith: `-${suffix}@example.test` } } });
    await prisma.$disconnect();
  });

  it("promotes a waiting family only when every member fits, passing it over for a single meanwhile, with one email", async () => {
    const event = await createEvent({ capacity: 3 });
    const a = await register(event, "a");
    const b = await register(event, "b");
    const c = await register(event, "c");
    const family = await register(event, "fam", ["Kid One"]);
    const d = await register(event, "d");
    expect(await statusOf(family.all.map((row) => row.id))).toEqual([RsvpStatus.WAITLISTED, RsvpStatus.WAITLISTED]);

    // One place: the family of two doesn't fit, so the next single moves up.
    expect(await cancelRsvpForUser(null, { checkInToken: a.parent.checkInToken })).toMatchObject({ ok: true });
    expect(await statusOf([d.parent.id])).toEqual([RsvpStatus.CONFIRMED]);
    expect(await statusOf(family.all.map((row) => row.id))).toEqual([RsvpStatus.WAITLISTED, RsvpStatus.WAITLISTED]);

    // Still one place: nobody is split off the family.
    expect(await cancelRsvpForUser(null, { checkInToken: b.parent.checkInToken })).toMatchObject({ ok: true });
    expect(await statusOf(family.all.map((row) => row.id))).toEqual([RsvpStatus.WAITLISTED, RsvpStatus.WAITLISTED]);

    // Two places: the whole family moves up together, with one email to the parent listing the child.
    expect(await cancelRsvpForUser(null, { checkInToken: c.parent.checkInToken })).toMatchObject({ ok: true });
    expect(await statusOf(family.all.map((row) => row.id))).toEqual([RsvpStatus.CONFIRMED, RsvpStatus.CONFIRMED]);
    expect(await confirmedAt(event)).toBe(3);
    const emails = await statusEmails(family.email);
    expect(emails).toHaveLength(1);
    expect(emails[0]!.payload).toMatchObject({ approved: true, checkInToken: family.parent.checkInToken, children: [family.children[0]!.checkInToken] });
  });

  it("cancels the parent with the children only after confirming, frees every place, and lets a child cancel alone", async () => {
    const event = await createEvent({ capacity: 3 });
    const family = await register(event, "cancel", ["Kid A", "Kid B"]);
    const waiting = await register(event, "waiting", ["Kid C", "Kid D"]);
    expect(await statusOf(waiting.all.map((row) => row.id))).toEqual([RsvpStatus.WAITLISTED, RsvpStatus.WAITLISTED, RsvpStatus.WAITLISTED]);

    const refused = await cancelRsvpForUser(null, { checkInToken: family.parent.checkInToken });
    expect(refused).toMatchObject({ ok: false, code: "HAS_CHILDREN", error: expect.stringContaining("Kid A and Kid B") });
    expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(6);

    expect(await cancelRsvpForUser(null, { checkInToken: family.parent.checkInToken, withChildren: true })).toEqual({ ok: true, data: { cancelled: true, children: 2 } });
    expect(await prisma.rSVP.count({ where: { id: { in: family.all.map((row) => row.id) } } })).toBe(0);
    // Three places freed: the waiting family of three moves up whole.
    expect(await statusOf(waiting.all.map((row) => row.id))).toEqual([RsvpStatus.CONFIRMED, RsvpStatus.CONFIRMED, RsvpStatus.CONFIRMED]);

    // A child's own ticket cancels that child only; the parent keeps theirs.
    expect(await cancelRsvpForUser(null, { checkInToken: waiting.children[0]!.checkInToken })).toEqual({ ok: true, data: { cancelled: true } });
    expect(await statusOf([waiting.parent.id, waiting.children[1]!.id])).toEqual([RsvpStatus.CONFIRMED, RsvpStatus.CONFIRMED]);
    // A family with a checked-in child is not cancelled from the ticket.
    await prisma.rSVP.update({ where: { id: waiting.children[1]!.id }, data: { checkedInAt: new Date() } });
    expect(await cancelRsvpForUser(null, { checkInToken: waiting.parent.checkInToken, withChildren: true })).toMatchObject({ ok: false, error: expect.stringContaining("has already checked in") });
  });

  it("approves, declines and gives a spot to the whole family by default, and to one child only when asked", async () => {
    const event = await createEvent({ capacity: 3, privacyType: EventPrivacyType.APPROVAL_REQUIRED });
    const family = await register(event, "approve", ["Kid E", "Kid F"]);
    expect(await statusOf(family.all.map((row) => row.id))).toEqual([RsvpStatus.PENDING_APPROVAL, RsvpStatus.PENDING_APPROVAL, RsvpStatus.PENDING_APPROVAL]);
    // Acting on a child's row approves the family; one email to the parent lists both children.
    expect(await approveRsvpForUser(organiserId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: family.children[0]!.id })).toEqual({ ok: true });
    expect(await statusOf(family.all.map((row) => row.id))).toEqual([RsvpStatus.CONFIRMED, RsvpStatus.CONFIRMED, RsvpStatus.CONFIRMED]);
    const approved = await statusEmails(family.email);
    expect(approved).toHaveLength(1);
    expect((approved[0]!.payload as { children?: string[] }).children).toHaveLength(2);

    // Not enough places for a family: refused whole; one child on their own only when explicit.
    const small = await createEvent({ capacity: 2, privacyType: EventPrivacyType.APPROVAL_REQUIRED });
    const big = await register(small, "big", ["Kid G", "Kid H"]);
    expect(await approveRsvpForUser(organiserId, { organisationSlug: orgSlug, eventId: small.id, rsvpId: big.parent.id })).toMatchObject({ ok: false, error: expect.stringContaining("family of 3") });
    expect(await confirmedAt(small)).toBe(0);
    expect(await approveRsvpForUser(organiserId, { organisationSlug: orgSlug, eventId: small.id, rsvpId: big.children[0]!.id, onlyThisPerson: true })).toEqual({ ok: true });
    expect(await statusOf(big.all.map((row) => row.id))).toEqual([RsvpStatus.PENDING_APPROVAL, RsvpStatus.CONFIRMED, RsvpStatus.PENDING_APPROVAL]);
    // Declining the parent declines everyone still pending, with one email naming them.
    expect(await rejectRsvpForUser(organiserId, { organisationSlug: orgSlug, eventId: small.id, rsvpId: big.parent.id })).toEqual({ ok: true });
    expect(await statusOf(big.all.map((row) => row.id))).toEqual([RsvpStatus.REJECTED, RsvpStatus.CONFIRMED, RsvpStatus.REJECTED]);
    const declined = (await statusEmails(big.email)).filter((row) => (row.payload as { approved: boolean }).approved === false);
    expect(declined).toHaveLength(1);
    expect((declined[0]!.payload as { children?: string[] }).children).toEqual([big.children[1]!.checkInToken]);

    // Give a spot: the family together, once there is room for all of it.
    const full = await createEvent({ capacity: 1 });
    await register(full, "first");
    const waiting = await register(full, "spot", ["Kid I"]);
    expect(await promoteFromWaitlistForUser(organiserId, { organisationSlug: orgSlug, eventId: full.id, rsvpId: waiting.parent.id })).toMatchObject({ ok: false });
    await prisma.event.update({ where: { id: full.id }, data: { capacity: 3 } });
    expect(await promoteFromWaitlistForUser(organiserId, { organisationSlug: orgSlug, eventId: full.id, rsvpId: waiting.children[0]!.id })).toEqual({ ok: true });
    expect(await statusOf(waiting.all.map((row) => row.id))).toEqual([RsvpStatus.CONFIRMED, RsvpStatus.CONFIRMED]);
  });

  it("never splits or oversells when families cancel at once and waiting families move up", async () => {
    const event = await createEvent({ capacity: 4 });
    const first = await register(event, "f1", ["F1 Kid"]);
    const second = await register(event, "f2", ["F2 Kid"]);
    const waiting = [await register(event, "w1", ["W1 Kid"]), await register(event, "w2", ["W2 Kid"]), await register(event, "w3", ["W3 Kid"])];
    const results = await Promise.all([first, second].map((family) => cancelRsvpForUser(null, { checkInToken: family.parent.checkInToken, withChildren: true })));
    expect(results.every((result) => result.ok)).toBe(true);
    expect(await confirmedAt(event)).toBe(4);
    for (const family of waiting) {
      const statuses = await statusOf(family.all.map((row) => row.id));
      expect(new Set(statuses).size).toBe(1);
    }
    expect((await statusOf(waiting[2]!.all.map((row) => row.id)))[0]).toBe(RsvpStatus.WAITLISTED);
  });

  it("asks only the parent whether the family is still coming, and a release lets the whole family go", async () => {
    const event = await createEvent({ capacity: 10 });
    const family = await register(event, "attend", ["Kid J"]);
    const single = await register(event, "single");
    expect(await setAttendanceReleaseOnDeclineForUser(organiserId, { organisationSlug: orgSlug, eventId: event.id, releaseOnDecline: true })).toMatchObject({ ok: true });
    expect(await sendAttendanceChecksForUser(organiserId, { organisationSlug: orgSlug, eventId: event.id })).toEqual({ ok: true, data: { queued: 2, skipped: 0 } });
    expect(await prisma.attendanceCheck.count({ where: { rsvpId: family.children[0]!.id } })).toBe(0);
    const message = await prisma.outboxMessage.findFirstOrThrow({ where: { kind: "attendance-check", payload: { path: ["rsvpId"], equals: family.parent.id } } });
    const token = (message.payload as { token: string }).token;
    expect((await resolveAttendanceCheckByToken(token))?.children).toEqual(["Kid J"]);
    expect(await respondToAttendanceCheck({ token, response: "NOT_ATTENDING" })).toMatchObject({ ok: true, data: { released: true } });
    expect(await prisma.rSVP.count({ where: { id: { in: family.all.map((row) => row.id) } } })).toBe(0);
    expect(await statusOf([single.parent.id])).toEqual([RsvpStatus.CONFIRMED]);
  });

  it("addresses broadcasts and certificates through the parent's own registration", async () => {
    const event = await createEvent();
    const family = await register(event, "mail", ["Kid K"]);
    // The child registration is the older row: the parent's still wins.
    await prisma.rSVP.update({ where: { id: family.children[0]!.id }, data: { createdAt: new Date("2030-01-01T00:00:00Z") } });
    const recipients = await resolveBroadcastRecipients(prisma, event.id, { statuses: [RsvpStatus.CONFIRMED], attendance: "ANY" });
    expect(recipients.filter((row) => row.email === family.email)).toEqual([{ rsvpId: family.parent.id, email: family.email }]);
    const match = await prisma.$transaction((tx) => eligibleRegistrationByEmail(tx, event.id, family.email, { certificateRequiresCheckIn: false }));
    expect(match?.id).toBe(family.parent.id);
  });

  it("counts every place a request takes against the per-network limits", async () => {
    const ip = `198.51.120.${sequence % 200}`;
    // rsvpIp allows 100 a minute: nine requests of a parent and ten children use 99 places.
    for (let index = 0; index < 9; index += 1) expect((await registrationRateLimit(ip, fresh(`rate${index}`), 11)).ok).toBe(true);
    expect((await registrationRateLimit(ip, fresh("rate-last"), 11)).ok).toBe(false);
  });

  it("Undo after removing one child links them to the parent again, or restores them on their own when the parent has gone", async () => {
    const event = await createEvent();
    const family = await register(event, "undo", ["Kid L", "Kid M"]);
    const [kidL, kidM] = family.children;
    const removed = await deleteRsvpForUser(organiserId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: kidL!.id });
    if (!removed.ok) throw new Error(removed.error);
    expect(await restoreRsvpForUser(organiserId, { organisationSlug: orgSlug, undoId: removed.data!.undoId })).toEqual({ ok: true });
    expect((await prisma.rSVP.findUniqueOrThrow({ where: { checkInToken: kidL!.checkInToken } })).guardianRsvpId).toBe(family.parent.id);

    // The parent (with Kid L) leaves after Kid M was removed: Kid M's Undo brings them back alone, with the parent recorded.
    const removedM = await deleteRsvpForUser(organiserId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: kidM!.id });
    if (!removedM.ok) throw new Error(removedM.error);
    expect(await cancelRsvpForUser(null, { checkInToken: family.parent.checkInToken, withChildren: true })).toMatchObject({ ok: true });
    expect(await restoreRsvpForUser(organiserId, { organisationSlug: orgSlug, undoId: removedM.data!.undoId })).toEqual({ ok: true, data: { restoredWithoutParent: true } });
    expect(await prisma.rSVP.findUniqueOrThrow({ where: { checkInToken: kidM!.checkInToken } })).toMatchObject({ guardianRsvpId: null, guardianEmail: family.email, guardianName: "undo Parent" });
  });

  it("Undo of a removed family restores the children's check-in list records too", async () => {
    const event = await createEvent();
    const family = await register(event, "lists", ["Kid N"]);
    const list = await prisma.checkInList.create({ data: { eventId: event.id, name: "Workshop" } });
    await prisma.checkInListRecord.create({ data: { listId: list.id, rsvpId: family.children[0]!.id, source: "online" } });
    const removed = await deleteRsvpForUser(organiserId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: family.parent.id, withChildren: true });
    if (!removed.ok) throw new Error(removed.error);
    expect(await prisma.checkInListRecord.count({ where: { listId: list.id } })).toBe(0);
    expect(await restoreRsvpForUser(organiserId, { organisationSlug: orgSlug, undoId: removed.data!.undoId })).toEqual({ ok: true });
    const child = await prisma.rSVP.findUniqueOrThrow({ where: { checkInToken: family.children[0]!.checkInToken } });
    expect(await prisma.checkInListRecord.count({ where: { listId: list.id, rsvpId: child.id } })).toBe(1);
  });

  it("moves the children to the parent's new address when an organiser corrects it", async () => {
    const event = await createEvent();
    const family = await register(event, "moved", ["Kid O"]);
    const corrected = fresh("corrected");
    expect(await updateRsvpRegistrationForUser(organiserId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: family.parent.id, name: "moved Parent", guestEmail: corrected, answers: {} })).toEqual({ ok: true });
    expect(await prisma.rSVP.findUniqueOrThrow({ where: { id: family.children[0]!.id } })).toMatchObject({ guestEmail: corrected, guardianEmail: corrected, guardianRsvpId: family.parent.id });
  });

  it("tells an already-registered signed-in parent they are registered, even when their children wouldn't fit", async () => {
    const user = await prisma.user.create({ data: { email: fresh("account"), name: "Account Parent", emailVerified: new Date() } });
    const event = await createEvent({ capacity: 2 });
    expect(await submitRsvpCore({ orgSlug, eventSlug: event.slug, name: "", answers: {} }, { userId: user.id })).toMatchObject({ ok: true });
    await register(event, "fills");
    const again = await submitRsvpCore({ orgSlug, eventSlug: event.slug, name: "", answers: {} }, { userId: user.id, children: { children: [{ name: "Kid P" }, { name: "Kid Q" }], guardianConsent: true } });
    expect(again).toMatchObject({ ok: false, error: expect.stringMatching(/^You have already RSVP.d for this event\. Your children were not added/) });
  });

  describe("event groups", () => {
    async function makeGroup(): Promise<EventGroup> {
      sequence += 1;
      return prisma.eventGroup.create({
        data: { organisationId, title: `Fam fair ${sequence}`, slug: `fam-fair-${suffix}-${sequence}`, startDateTime: new Date("2035-02-01T00:00:00Z"), endDateTime: new Date("2035-02-03T00:00:00Z"), timezone: "UTC", isPublished: true, allowChildren: true, maxChildrenPerRegistration: 4 },
      });
    }
    async function makeGroupEvent(group: EventGroup, capacity: number | null = null) {
      sequence += 1;
      return prisma.event.create({
        data: { organisationId, title: `Fam activity ${sequence}`, slug: `fam-act-${suffix}-${sequence}`, startDateTime: new Date("2035-02-02T10:00:00Z"), endDateTime: new Date("2035-02-02T12:00:00Z"), timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, capacity, eventGroupId: group.id, groupRole: EventGroupRole.ACTIVITY, page: { create: { isPublished: true } } },
      });
    }
    async function manageTokenFor(bookingId: string) {
      const rows = await prisma.outboxMessage.findMany({ where: { kind: "group-booking" }, orderBy: { createdAt: "asc" } });
      return rows.map((row) => row.payload as { bookingId: string; manageToken: string }).filter((payload) => payload.bookingId === bookingId).at(-1)!.manageToken;
    }

    it("marks child passes, cancels the children's places with the parent's after confirming, and the parent's 'cancel all' cancels the family", async () => {
      const group = await makeGroup();
      const one = await makeGroupEvent(group);
      const two = await makeGroupEvent(group);
      const contactEmail = fresh("booking");
      const booked = await bookGroupPasses({ orgSlug, groupSlug: group.slug, contactName: "Grace Parent", contactEmail, bookingAnswers: {}, guardianConsent: true, people: [{ name: "Grace Parent", eventIds: [one.id, two.id] }, { name: "Hal Kid", eventIds: [one.id, two.id] }] }, { userId: null });
      expect(booked).toMatchObject({ ok: true });
      const booking = await prisma.passBooking.findUniqueOrThrow({ where: { eventGroupId_contactEmail: { eventGroupId: group.id, contactEmail } }, include: { passes: { orderBy: { sortOrder: "asc" } } } });
      expect(booking.passes.map((pass) => pass.isChild)).toEqual([false, true]);
      const token = await manageTokenFor(booking.id);
      const [parent, child] = booking.passes;
      expect(await cancelEventWithManageToken(token, { passId: parent!.id, eventId: one.id })).toMatchObject({ ok: false, code: "HAS_CHILDREN" });
      expect(await cancelEventWithManageToken(token, { passId: parent!.id, eventId: one.id, withChildren: true })).toEqual({ ok: true, data: undefined });
      expect(await prisma.rSVP.count({ where: { eventId: one.id } })).toBe(0);
      expect(await prisma.rSVP.count({ where: { eventId: two.id } })).toBe(2);
      // The child's own place can go alone.
      expect(await cancelEventWithManageToken(token, { passId: child!.id, eventId: two.id })).toEqual({ ok: true, data: undefined });
      expect(await prisma.rSVP.count({ where: { eventId: two.id } })).toBe(1);
      // "Cancel all" for the parent cancels the whole family.
      expect(await cancelManyWithManageToken(token, { passId: parent!.id })).toMatchObject({ ok: true });
      expect(await prisma.rSVP.count({ where: { passId: { in: [parent!.id, child!.id] } } })).toBe(0);
    });

    it("finds the booking contact's own registration for a certificate, not a child's", async () => {
      const group = await makeGroup();
      const event = await makeGroupEvent(group);
      const contactEmail = fresh("cert");
      expect(await bookGroupPasses({ orgSlug, groupSlug: group.slug, contactName: "Ivy Parent", contactEmail, bookingAnswers: {}, guardianConsent: true, people: [{ name: "Ivy Parent", eventIds: [event.id] }, { name: "Jay Kid", eventIds: [event.id] }] }, { userId: null })).toMatchObject({ ok: true });
      const contact = await prisma.rSVP.findFirstOrThrow({ where: { eventId: event.id, pass: { isChild: false } } });
      const match = await prisma.$transaction((tx) => eligibleRegistrationByEmail(tx, event.id, contactEmail, { certificateRequiresCheckIn: false }));
      expect(match?.id).toBe(contact.id);
    });

    it("leaves legacy 'Me and others' bookings as before: the contact cancels only their own place", async () => {
      const group = await makeGroup();
      const event = await makeGroupEvent(group);
      const manage = generatePassManageToken();
      const booking = await prisma.passBooking.create({ data: { eventGroupId: group.id, contactName: "Old Contact", contactEmail: fresh("legacy"), manageTokenHash: manage.hash } });
      const passes = [];
      for (const [index, name] of ["Old Contact", "Old Friend"].entries()) {
        const pass = await prisma.pass.create({ data: { bookingId: booking.id, eventGroupId: group.id, name, scanCode: generateScanCode(), viewToken: generateViewToken(), sortOrder: index } });
        await prisma.rSVP.create({ data: { eventId: event.id, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestEmail: booking.contactEmail, guestName: name, status: RsvpStatus.CONFIRMED } });
        passes.push(pass);
      }
      expect(await cancelEventWithManageToken(manage.raw, { passId: passes[0]!.id, eventId: event.id })).toEqual({ ok: true, data: undefined });
      expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(1);
    });

    it("moves a waiting booking family up together", async () => {
      const group = await makeGroup();
      const event = await makeGroupEvent(group, 2);
      const book = (label: string, children: string[]) => bookGroupPasses({ orgSlug, groupSlug: group.slug, contactName: `${label} Parent`, contactEmail: fresh(label), bookingAnswers: {}, guardianConsent: children.length > 0, people: [{ name: `${label} Parent`, eventIds: [event.id] }, ...children.map((name) => ({ name, eventIds: [event.id] }))] }, { userId: null });
      expect(await book("solo1", [])).toMatchObject({ ok: true });
      expect(await book("solo2", [])).toMatchObject({ ok: true });
      expect(await book("gfam", ["G Kid"])).toMatchObject({ ok: true, data: { waitlisted: [event.title] } });
      const solo = await prisma.rSVP.findFirstOrThrow({ where: { eventId: event.id, guestName: "solo1 Parent" } });
      expect(await cancelRsvpForUser(null, { checkInToken: solo.checkInToken })).toMatchObject({ ok: true });
      // One place: the family of two waits.
      expect(await prisma.rSVP.count({ where: { eventId: event.id, status: RsvpStatus.WAITLISTED } })).toBe(2);
      const other = await prisma.rSVP.findFirstOrThrow({ where: { eventId: event.id, guestName: "solo2 Parent" } });
      expect(await cancelRsvpForUser(null, { checkInToken: other.checkInToken })).toMatchObject({ ok: true });
      expect(await prisma.rSVP.count({ where: { eventId: event.id, status: RsvpStatus.CONFIRMED } })).toBe(2);
      expect(await prisma.rSVP.count({ where: { eventId: event.id, status: RsvpStatus.WAITLISTED } })).toBe(0);
    });
  });
});
