import { randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, GroupQuestionScope, MembershipRole, RegistrationFieldType, RsvpStatus, type Event, type EventGroup } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/*
 * Event-group passes, task 1B (docs/EVENT_GROUPS.md): the public group page,
 * booking a pass (capacity, waitlist, questions, minors, the main-entry rule),
 * the pass and manage pages, lost passes, and the database constraints.
 */

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
const mail = vi.hoisted(() => ({ sendGroupBookingEmail: vi.fn() }));
vi.mock("@/lib/email", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/email")>()), sendGroupBookingEmail: mail.sendGroupBookingEmail }));

import { prisma } from "@/lib/db";
import { deliverOutboxBatch } from "@/lib/outbox";
import { clearOutboxQueue } from "../helpers/queues";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";
import { submitRsvpCore } from "@/lib/rsvpCore";
import { flushWebhookEmits } from "@/lib/webhooks/emit";
import { deleteEventGroup, removeEventFromGroup, type OrganiserGroupContext } from "@/lib/core/eventGroups";
import { hashPassManageToken, isPassTokenShape, isScanCodeShape, passManagePath, PENDING_PASS_MANAGE_KEPT, PENDING_PASS_MANAGE_TTL_MS, pendingPassManageIdentifier } from "@/lib/passTokens";
import {
  GUARDIAN_CONSENT_VERSION,
  LOST_PASS_REPLY,
  MANAGE_LINK_RESEND_MS,
  addEventsWithManageToken,
  bookGroupPasses,
  cancelEventWithManageToken,
  getManageView,
  getPassView,
  loadPublicGroup,
  passViewTokenForTicket,
  requestLostPass,
} from "@/lib/core/groupPasses";

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `passes-${suffix}`;
const otherOrgSlug = `passes-other-${suffix}`;
const startedAt = new Date();
let organisationId = "";
let otherOrganisationId = "";
let organiserId = "";
let sequence = 0;

const ctx = (): OrganiserGroupContext => ({ organisationId, actorUserId: organiserId });

function email(label: string) {
  sequence += 1;
  return `${label}-${sequence}-${suffix}@example.test`;
}

type GroupOptions = Partial<Pick<EventGroup, "isPublished" | "timezone" | "collectMinorDetails" | "activitiesNeedMainEntry" | "maxPeoplePerBooking">> & { organisationId?: string };

async function makeGroup(options: GroupOptions = {}) {
  sequence += 1;
  return prisma.eventGroup.create({
    data: {
      organisationId: options.organisationId ?? organisationId,
      title: `Science weekend ${sequence}`,
      slug: `science-weekend-${sequence}`,
      startDateTime: new Date("2035-03-01T00:00:00.000Z"),
      endDateTime: new Date("2035-03-05T00:00:00.000Z"),
      timezone: options.timezone ?? "UTC",
      isPublished: options.isPublished ?? true,
      collectMinorDetails: options.collectMinorDetails ?? false,
      activitiesNeedMainEntry: options.activitiesNeedMainEntry ?? false,
      maxPeoplePerBooking: options.maxPeoplePerBooking ?? 1,
    },
  });
}

type EventOptions = {
  role?: EventGroupRole | null;
  capacity?: number | null;
  start?: string;
  end?: string;
  status?: EventStatus;
  released?: boolean;
  registrationClosesAt?: Date | null;
  organisationId?: string;
};

async function makeEvent(group: EventGroup | null, options: EventOptions = {}): Promise<Event> {
  sequence += 1;
  const role = options.role === undefined ? EventGroupRole.ACTIVITY : options.role;
  return prisma.event.create({
    data: {
      organisationId: options.organisationId ?? group?.organisationId ?? organisationId,
      title: `Session ${sequence}`,
      slug: `session-${suffix}-${sequence}`,
      startDateTime: new Date(options.start ?? "2035-03-02T10:00:00.000Z"),
      endDateTime: new Date(options.end ?? "2035-03-02T12:00:00.000Z"),
      timezone: "UTC",
      status: options.status ?? EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      capacity: options.capacity ?? null,
      registrationClosesAt: options.registrationClosesAt ?? null,
      eventGroupId: group && role ? group.id : null,
      groupRole: group && role ? role : null,
      page: { create: { isPublished: options.released ?? true } },
    },
  });
}

type PersonInput = { name?: string; eventIds: string[]; answers?: Record<string, unknown>; isMinor?: boolean; guardianName?: string; guardianPhone?: string };

function booking(group: EventGroup, people: PersonInput[], extra: Record<string, unknown> = {}) {
  return {
    orgSlug: extra.orgSlug ?? orgSlug,
    groupSlug: group.slug,
    contactName: "Asha Contact",
    contactEmail: (extra.contactEmail as string | undefined) ?? email("contact"),
    bookingAnswers: {},
    people: people.map((person) => ({ name: person.name ?? "Asha Contact", answers: {}, ...person })),
    ...Object.fromEntries(Object.entries(extra).filter(([key]) => key !== "orgSlug" && key !== "contactEmail")),
  };
}

async function book(group: EventGroup, eventIds: string[], extra: Record<string, unknown> = {}) {
  const contactEmail = (extra.contactEmail as string | undefined) ?? email("contact");
  const result = await bookGroupPasses(booking(group, [{ eventIds }], { ...extra, contactEmail }), { userId: null });
  return { result, contactEmail };
}

async function bookOk(group: EventGroup, eventIds: string[], extra: Record<string, unknown> = {}) {
  const { result, contactEmail } = await book(group, eventIds, extra);
  if (!result.ok || result.data.kind !== "created") throw new Error(`booking failed: ${JSON.stringify(result)}`);
  const stored = await prisma.passBooking.findUniqueOrThrow({
    where: { eventGroupId_contactEmail: { eventGroupId: group.id, contactEmail } },
    include: { passes: { include: { rsvps: true } } },
  });
  return { data: result.data, booking: stored, pass: stored.passes[0]!, contactEmail, manageToken: await latestManageToken(stored.id) };
}

async function outboxFor(bookingId: string) {
  const rows = await prisma.outboxMessage.findMany({ where: { kind: "group-booking", createdAt: { gte: startedAt } }, orderBy: { createdAt: "asc" } });
  return rows.map((row) => row.payload as { to: string; bookingId: string; manageToken: string; reason: string }).filter((payload) => payload.bookingId === bookingId);
}

async function latestManageToken(bookingId: string): Promise<string> {
  const rows = await outboxFor(bookingId);
  return rows.at(-1)!.manageToken;
}

/** Moves a booking's last change back past the manage-link resend cooldown. */
async function ageBooking(bookingId: string) {
  const past = new Date(Date.now() - MANAGE_LINK_RESEND_MS - 60_000);
  await prisma.$executeRaw`UPDATE "PassBooking" SET "updatedAt" = ${sqlUtcTimestamp(past)} WHERE "id" = ${bookingId}`;
}

async function addField(group: EventGroup, input: { key: string; label?: string; type?: RegistrationFieldType; required?: boolean; askPer?: GroupQuestionScope; options?: string[]; settings?: object; sortOrder?: number }) {
  return prisma.eventGroupField.create({
    data: {
      groupId: group.id,
      key: input.key,
      label: input.label ?? input.key,
      type: input.type ?? RegistrationFieldType.TEXT,
      required: input.required ?? false,
      askPer: input.askPer ?? GroupQuestionScope.PERSON,
      options: input.options ?? [],
      settings: input.settings ?? {},
      sortOrder: input.sortOrder ?? 0,
    },
  });
}

describe.sequential("event-group passes", () => {
  beforeAll(async () => {
    const [org, otherOrg] = await Promise.all([
      prisma.organisation.create({ data: { name: `Passes ${suffix}`, slug: orgSlug } }),
      prisma.organisation.create({ data: { name: `Passes other ${suffix}`, slug: otherOrgSlug } }),
    ]);
    organisationId = org.id;
    otherOrganisationId = otherOrg.id;
    const user = await prisma.user.create({ data: { name: "Pass organiser", email: `pass-organiser-${suffix}@example.test`, emailVerified: new Date() } });
    organiserId = user.id;
    await prisma.membership.create({ data: { userId: organiserId, organisationId, role: MembershipRole.ADMIN } });
  });

  afterAll(async () => {
    await flushWebhookEmits();
    if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
    if (otherOrganisationId) await prisma.organisation.delete({ where: { id: otherOrganisationId } });
    if (organiserId) await prisma.user.deleteMany({ where: { id: organiserId } });
    await prisma.outboxMessage.deleteMany({ where: { createdAt: { gte: startedAt } } });
    await prisma.$disconnect();
  });

  describe("public group page", () => {
    it("hides an unpublished group unless previewed, and another organisation's slug pair", async () => {
      const group = await makeGroup({ isPublished: false });
      await makeEvent(group);
      await expect(loadPublicGroup(orgSlug, group.slug)).resolves.toBeNull();
      await expect(loadPublicGroup(orgSlug, group.slug, { preview: true })).resolves.toMatchObject({ id: group.id, isPublished: false });
      await expect(loadPublicGroup(otherOrgSlug, group.slug, { preview: true })).resolves.toBeNull();
    });

    it("lists only open events, main entry first then by start, with places left", async () => {
      const group = await makeGroup();
      const activityEarly = await makeEvent(group, { role: EventGroupRole.ACTIVITY, capacity: 2, start: "2035-03-02T08:00:00.000Z", end: "2035-03-02T09:00:00.000Z" });
      const mainLate = await makeEvent(group, { role: EventGroupRole.MAIN_ENTRY, start: "2035-03-02T09:00:00.000Z", end: "2035-03-02T18:00:00.000Z" });
      const activityLate = await makeEvent(group, { role: EventGroupRole.ACTIVITY, capacity: 1, start: "2035-03-02T11:00:00.000Z", end: "2035-03-02T12:00:00.000Z" });
      const draft = await makeEvent(group, { status: EventStatus.DRAFT });
      const unreleased = await makeEvent(group, { released: false });
      const ended = await makeEvent(group, { start: "2020-01-01T10:00:00.000Z", end: "2020-01-01T12:00:00.000Z" });
      const cutoff = await makeEvent(group, { registrationClosesAt: new Date("2020-01-01T00:00:00.000Z") });
      await bookOk(group, [activityEarly.id]);
      await bookOk(group, [activityLate.id]);

      const view = await loadPublicGroup(orgSlug, group.slug);
      expect(view?.events.map((event) => event.id)).toEqual([mainLate.id, activityEarly.id, activityLate.id]);
      const ids = view!.events.map((event) => event.id);
      for (const hidden of [draft, unreleased, ended, cutoff]) expect(ids).not.toContain(hidden.id);
      const byId = new Map(view!.events.map((event) => [event.id, event]));
      expect(byId.get(mainLate.id)).toMatchObject({ role: "MAIN_ENTRY", placesLeft: null, full: false });
      expect(byId.get(activityEarly.id)).toMatchObject({ placesLeft: 1, full: false });
      expect(byId.get(activityLate.id)).toMatchObject({ placesLeft: 0, full: true });
    });
  });

  describe("booking", () => {
    it("creates a booking, a pass, answers split by scope, pass registrations and one email", async () => {
      const group = await makeGroup();
      const phone = await addField(group, { key: "phone", type: RegistrationFieldType.PHONE, askPer: GroupQuestionScope.BOOKING, required: true, sortOrder: 1 });
      const size = await addField(group, { key: "tshirt", type: RegistrationFieldType.SELECT, options: ["S", "M"], required: true, sortOrder: 2 });
      const main = await makeEvent(group, { role: EventGroupRole.MAIN_ENTRY });
      const activity = await makeEvent(group);
      const contactEmail = email("Mixed.Case").toUpperCase();
      const result = await bookGroupPasses(
        booking(group, [{ name: "Ravi Person", eventIds: [main.id, activity.id, main.id], answers: { tshirt: "M" } }], { contactEmail, bookingAnswers: { phone: "+14155550123" } }),
        { userId: null },
      );
      expect(result.ok).toBe(true);
      if (!result.ok || result.data.kind !== "created") throw new Error("expected created");
      expect(result.data.waitlisted).toEqual([]);
      expect(isPassTokenShape(result.data.viewToken)).toBe(true);

      const stored = await prisma.passBooking.findUniqueOrThrow({
        where: { eventGroupId_contactEmail: { eventGroupId: group.id, contactEmail: contactEmail.toLowerCase() } },
        include: { passes: { include: { rsvps: true, answers: true } }, answers: true },
      });
      expect(stored.contactName).toBe("Asha Contact");
      expect(stored.guardianConsentAt).toBeNull();
      expect(stored.passes).toHaveLength(1);
      const pass = stored.passes[0]!;
      expect(pass).toMatchObject({ name: "Ravi Person", eventGroupId: group.id, isMinor: false, viewToken: result.data.viewToken });
      expect(isScanCodeShape(pass.scanCode)).toBe(true);
      expect(pass.scanCode).not.toBe(pass.viewToken);

      const bookingLevel = stored.answers.filter((answer) => answer.passId === null);
      expect(bookingLevel.map((answer) => [answer.fieldId, answer.valueText])).toEqual([[phone.id, "+14155550123"]]);
      expect(pass.answers.map((answer) => [answer.fieldId, answer.valueText, answer.bookingId])).toEqual([[size.id, "M", stored.id]]);

      expect(pass.rsvps).toHaveLength(2);
      for (const rsvp of pass.rsvps) {
        expect(rsvp).toMatchObject({ passId: pass.id, attendeeKey: `pass:${pass.id}`, guestEmail: contactEmail.toLowerCase(), guestName: "Ravi Person", status: RsvpStatus.CONFIRMED, userId: null });
      }
      expect(new Set(pass.rsvps.map((rsvp) => rsvp.eventId))).toEqual(new Set([main.id, activity.id]));

      const emails = await outboxFor(stored.id);
      expect(emails).toHaveLength(1);
      expect(emails[0]).toMatchObject({ to: contactEmail.toLowerCase(), reason: "booked" });
      expect(hashPassManageToken(emails[0]!.manageToken)).toBe(stored.manageTokenHash);
      expect(isPassTokenShape(emails[0]!.manageToken)).toBe(true);
    });

    it("enforces required questions and show-only-if", async () => {
      const group = await makeGroup();
      await addField(group, { key: "name_badge", label: "Name on badge", required: true, sortOrder: 1 });
      await addField(group, { key: "bringing", label: "Bringing a robot", type: RegistrationFieldType.CHECKBOX, sortOrder: 2 });
      await addField(group, { key: "robot", label: "Robot name", required: true, sortOrder: 3, settings: { showIf: { fieldKey: "bringing", values: ["Yes"] } } });
      const event = await makeEvent(group);

      const missing = await bookGroupPasses(booking(group, [{ eventIds: [event.id] }]), { userId: null });
      expect(missing).toMatchObject({ ok: false, error: expect.stringContaining("Name on badge") });

      const hiddenSkipped = await bookGroupPasses(booking(group, [{ eventIds: [event.id], answers: { name_badge: "Asha" } }]), { userId: null });
      expect(hiddenSkipped.ok).toBe(true);

      const shownMissing = await bookGroupPasses(booking(group, [{ eventIds: [event.id], answers: { name_badge: "Asha", bringing: true } }]), { userId: null });
      expect(shownMissing).toMatchObject({ ok: false, error: expect.stringContaining("Robot name") });

      const shown = await bookGroupPasses(booking(group, [{ eventIds: [event.id], answers: { name_badge: "Asha", bringing: true, robot: "Bolt" } }]), { userId: null });
      expect(shown.ok).toBe(true);
    });

    it("refuses events from another group and closed events, writing nothing", async () => {
      const group = await makeGroup();
      const other = await makeGroup();
      const open = await makeEvent(group);
      const foreign = await makeEvent(other);
      const cancelled = await makeEvent(group, { status: EventStatus.CANCELLED });
      const draft = await makeEvent(group, { status: EventStatus.DRAFT });
      const unreleased = await makeEvent(group, { released: false });

      const before = await prisma.passBooking.count({ where: { eventGroupId: group.id } });
      const crossGroup = await book(group, [open.id, foreign.id]);
      expect(crossGroup.result).toMatchObject({ ok: false, error: expect.stringContaining("not part of this group") });
      for (const closed of [cancelled, draft, unreleased]) {
        const { result } = await book(group, [open.id, closed.id]);
        expect(result).toMatchObject({ ok: false, error: expect.stringContaining("has closed") });
      }
      await expect(prisma.passBooking.count({ where: { eventGroupId: group.id } })).resolves.toBe(before);
      await expect(prisma.rSVP.count({ where: { eventId: { in: [open.id, cancelled.id, draft.id, unreleased.id] } } })).resolves.toBe(0);
    });

    it("refuses an unpublished group unless previewed", async () => {
      const group = await makeGroup({ isPublished: false });
      const event = await makeEvent(group);
      const refused = await bookGroupPasses(booking(group, [{ eventIds: [event.id] }]), { userId: null });
      expect(refused).toMatchObject({ ok: false, error: "Event group not found." });
      const preview = await bookGroupPasses(booking(group, [{ eventIds: [event.id] }]), { userId: null, preview: true });
      expect(preview.ok).toBe(true);
    });

    it("needs a main-entry event on the same date in the group's time zone", async () => {
      // Asia/Kolkata is UTC+05:30. The main entry starts 00:30 local on 2 March.
      const group = await makeGroup({ timezone: "Asia/Kolkata", activitiesNeedMainEntry: true });
      const main = await makeEvent(group, { role: EventGroupRole.MAIN_ENTRY, start: "2035-03-01T19:00:00.000Z", end: "2035-03-02T12:00:00.000Z" });
      // 10:30 local on 2 March: same local date as the main entry, different UTC date.
      const sameDay = await makeEvent(group, { start: "2035-03-02T05:00:00.000Z", end: "2035-03-02T06:00:00.000Z" });
      // 22:30 local on 1 March: same UTC date as the main entry, different local date.
      const dayBefore = await makeEvent(group, { start: "2035-03-01T17:00:00.000Z", end: "2035-03-01T18:00:00.000Z" });

      const alone = await book(group, [sameDay.id]);
      expect(alone.result).toMatchObject({ ok: false, error: expect.stringContaining("main-entry event") });
      const wrongDay = await book(group, [main.id, dayBefore.id]);
      expect(wrongDay.result).toMatchObject({ ok: false, error: expect.stringContaining(dayBefore.title) });
      const ok = await book(group, [main.id, sameDay.id]);
      expect(ok.result.ok).toBe(true);
      const mainOnly = await book(group, [main.id]);
      expect(mainOnly.result.ok).toBe(true);
    });

    it("needs guardian details and consent for a minor when the group asks", async () => {
      const group = await makeGroup({ collectMinorDetails: true });
      const event = await makeEvent(group);
      const ask = (person: Partial<PersonInput>, consent: boolean) =>
        bookGroupPasses(booking(group, [{ eventIds: [event.id], ...person }], { guardianConsent: consent }), { userId: null });

      await expect(ask({}, true)).resolves.toMatchObject({ ok: false, error: expect.stringContaining("under the age limit") });
      await expect(ask({ isMinor: true, guardianPhone: "+14155550123" }, true)).resolves.toMatchObject({ ok: false, error: expect.stringContaining("parent or guardian") });
      await expect(ask({ isMinor: true, guardianName: "Meera Guardian" }, true)).resolves.toMatchObject({ ok: false, error: expect.stringContaining("phone number") });
      await expect(ask({ isMinor: true, guardianName: "Meera Guardian", guardianPhone: "+14155550123" }, false)).resolves.toMatchObject({ ok: false, error: expect.stringContaining("must agree") });
      await expect(prisma.passBooking.count({ where: { eventGroupId: group.id } })).resolves.toBe(0);

      const adult = await ask({ isMinor: false }, false);
      expect(adult.ok).toBe(true);

      const contactEmail = email("guardian");
      const minor = await bookGroupPasses(
        booking(group, [{ eventIds: [event.id], isMinor: true, guardianName: "Meera Guardian", guardianPhone: "+1 (415) 555-0123" }], { guardianConsent: true, contactEmail }),
        { userId: null },
      );
      expect(minor.ok).toBe(true);
      const stored = await prisma.passBooking.findUniqueOrThrow({ where: { eventGroupId_contactEmail: { eventGroupId: group.id, contactEmail } }, include: { passes: true } });
      expect(stored.guardianConsentAt).toBeInstanceOf(Date);
      expect(stored.consentTextVersion).toBe(GUARDIAN_CONSENT_VERSION);
      expect(stored.passes[0]).toMatchObject({ isMinor: true, guardianName: "Meera Guardian", guardianPhone: "+14155550123" });
    });

    it("accepts a guardian phone from any country and checks only Indian numbers for format", async () => {
      const group = await makeGroup({ collectMinorDetails: true });
      const event = await makeEvent(group);
      const ask = (guardianPhone: string, contactEmail = email("phone")) =>
        bookGroupPasses(booking(group, [{ eventIds: [event.id], isMinor: true, guardianName: "Meera Guardian", guardianPhone }], { guardianConsent: true, contactEmail }), { userId: null });

      await expect(ask("+91 58765 43210")).resolves.toMatchObject({ ok: false, error: expect.stringContaining("10-digit Indian mobile") });
      await expect(ask("+91 98765 4321")).resolves.toMatchObject({ ok: false, error: expect.stringContaining("10-digit Indian mobile") });
      await expect(ask("+44")).resolves.toMatchObject({ ok: false, error: expect.stringContaining("phone number") });
      for (const [typed, stored] of [["+91 98765 43210", "+919876543210"], ["00971 50 123 4567", "+971501234567"], ["+44 7700 900123", "+447700900123"], ["+1 415.555.0123", "+14155550123"]] as const) {
        const contactEmail = email("phone");
        await expect(ask(typed, contactEmail)).resolves.toMatchObject({ ok: true });
        const booked = await prisma.passBooking.findUniqueOrThrow({ where: { eventGroupId_contactEmail: { eventGroupId: group.id, contactEmail } }, include: { passes: true } });
        expect(booked.passes[0]?.guardianPhone).toBe(stored);
      }
    });

    it("ignores minor details when the group doesn't collect them", async () => {
      const group = await makeGroup();
      const event = await makeEvent(group);
      const contactEmail = email("nominor");
      const result = await bookGroupPasses(booking(group, [{ eventIds: [event.id], isMinor: true, guardianName: "Someone" }], { contactEmail }), { userId: null });
      expect(result.ok).toBe(true);
      const stored = await prisma.passBooking.findUniqueOrThrow({ where: { eventGroupId_contactEmail: { eventGroupId: group.id, contactEmail } }, include: { passes: true } });
      expect(stored.passes[0]).toMatchObject({ isMinor: false, guardianName: null, guardianPhone: null });
      expect(stored.guardianConsentAt).toBeNull();
    });

    it("registers one person per booking while the group allows only one", async () => {
      const group = await makeGroup({ maxPeoplePerBooking: 1 });
      const event = await makeEvent(group);
      const result = await bookGroupPasses(booking(group, [{ eventIds: [event.id] }, { name: "Second Person", eventIds: [event.id] }]), { userId: null });
      expect(result).toMatchObject({ ok: false, error: "Register one person at a time." });
    });

    it("answers a repeat email with a fresh manage link and reveals nothing", async () => {
      const group = await makeGroup();
      const event = await makeEvent(group);
      const first = await bookOk(group, [event.id]);
      const before = { passes: await prisma.pass.count({ where: { eventGroupId: group.id } }), rsvps: await prisma.rSVP.count({ where: { eventId: event.id } }) };
      await ageBooking(first.booking.id);

      const again = await bookGroupPasses(booking(group, [{ name: "Someone Else", eventIds: [event.id] }], { contactEmail: first.contactEmail.toUpperCase() }), { userId: null });
      expect(again).toEqual({ ok: true, data: { kind: "existing" } });
      await expect(prisma.passBooking.count({ where: { eventGroupId: group.id } })).resolves.toBe(1);
      await expect(prisma.pass.count({ where: { eventGroupId: group.id } })).resolves.toBe(before.passes);
      await expect(prisma.rSVP.count({ where: { eventId: event.id } })).resolves.toBe(before.rsvps);

      const emails = await outboxFor(first.booking.id);
      expect(emails.map((row) => row.reason)).toEqual(["booked", "existing"]);
      // The contact's current link keeps working; the new one waits beside it.
      const stored = await prisma.passBooking.findUniqueOrThrow({ where: { id: first.booking.id } });
      expect(stored.manageTokenHash).toBe(first.booking.manageTokenHash);
      await expect(getManageView(first.manageToken)).resolves.not.toBeNull();

      // Within the cooldown a third attempt sends nothing, with the same answer.
      const third = await bookGroupPasses(booking(group, [{ eventIds: [event.id] }], { contactEmail: first.contactEmail }), { userId: null });
      expect(third).toEqual(again);
      expect((await outboxFor(first.booking.id)).map((row) => row.reason)).toEqual(["booked", "existing"]);

      // Opening the new link (a mail scanner, say) only reads: both links keep working.
      await expect(getManageView(emails[1]!.manageToken)).resolves.not.toBeNull();
      await expect(prisma.passBooking.findUniqueOrThrow({ where: { id: first.booking.id } })).resolves.toMatchObject({ manageTokenHash: first.booking.manageTokenHash });
      await expect(getManageView(first.manageToken)).resolves.not.toBeNull();
      // The first manage action through it makes it the booking's link and retires the old one.
      await cancelEventWithManageToken(emails[1]!.manageToken, { passId: "not-a-pass", eventId: event.id });
      await expect(prisma.passBooking.findUniqueOrThrow({ where: { id: first.booking.id } })).resolves.toMatchObject({ manageTokenHash: hashPassManageToken(emails[1]!.manageToken) });
      await expect(getManageView(first.manageToken)).resolves.toBeNull();
      await expect(getManageView(emails[1]!.manageToken)).resolves.not.toBeNull();
    });
  });

  describe("capacity", () => {
    it("never oversells under concurrent bookings", async () => {
      const group = await makeGroup();
      const event = await makeEvent(group, { capacity: 3 });
      const results = await Promise.all(Array.from({ length: 10 }, () => book(group, [event.id])));
      expect(results.every(({ result }) => result.ok)).toBe(true);
      const counts = await prisma.rSVP.groupBy({ by: ["status"], where: { eventId: event.id }, _count: { _all: true } });
      const byStatus = Object.fromEntries(counts.map((row) => [row.status, row._count._all]));
      expect(byStatus).toEqual({ CONFIRMED: 3, WAITLISTED: 7 });
      const waitlistedReports = results.filter(({ result }) => result.ok && result.data.kind === "created" && result.data.waitlisted.length === 1);
      expect(waitlistedReports).toHaveLength(7);
    });

    it("waitlists only the event that is full", async () => {
      const group = await makeGroup();
      const roomy = await makeEvent(group, { capacity: 5 });
      const full = await makeEvent(group, { capacity: 1 });
      await bookOk(group, [full.id]);
      const second = await bookOk(group, [roomy.id, full.id]);
      expect(second.data.waitlisted).toEqual([full.title]);
      const statuses = Object.fromEntries(second.pass.rsvps.map((rsvp) => [rsvp.eventId, rsvp.status]));
      expect(statuses).toEqual({ [roomy.id]: RsvpStatus.CONFIRMED, [full.id]: RsvpStatus.WAITLISTED });
    });

    it("locks events in a fixed order, so opposite choices don't deadlock", async () => {
      const group = await makeGroup();
      const first = await makeEvent(group, { capacity: 4 });
      const second = await makeEvent(group, { capacity: 4 });
      const results = await Promise.all(Array.from({ length: 8 }, (_, index) => book(group, index % 2 === 0 ? [first.id, second.id] : [second.id, first.id])));
      expect(results.every(({ result }) => result.ok)).toBe(true);
      for (const event of [first, second]) {
        await expect(prisma.rSVP.count({ where: { eventId: event.id, status: RsvpStatus.CONFIRMED } })).resolves.toBe(4);
        await expect(prisma.rSVP.count({ where: { eventId: event.id, status: RsvpStatus.WAITLISTED } })).resolves.toBe(4);
      }
    });
  });

  describe("pass and manage pages", () => {
    it("shows one pass read-only, without the contact's email or manage link", async () => {
      const group = await makeGroup();
      const main = await makeEvent(group, { role: EventGroupRole.MAIN_ENTRY, start: "2035-03-02T09:00:00.000Z", end: "2035-03-02T18:00:00.000Z" });
      const activity = await makeEvent(group, { start: "2035-03-02T08:00:00.000Z", end: "2035-03-02T08:30:00.000Z" });
      const booked = await bookOk(group, [activity.id, main.id]);
      const view = await getPassView(booked.data.viewToken);
      expect(view).toMatchObject({ name: "Asha Contact", scanCode: booked.pass.scanCode, group: { title: group.title, slug: group.slug, organisationSlug: orgSlug } });
      expect(view!.events.map((event) => [event.eventId, event.status, event.checkedInAt])).toEqual([
        [main.id, RsvpStatus.CONFIRMED, null],
        [activity.id, RsvpStatus.CONFIRMED, null],
      ]);
      const serialized = JSON.stringify(view);
      expect(serialized).not.toContain(booked.contactEmail);
      expect(serialized).not.toContain(booked.manageToken);
      expect(serialized).not.toContain(booked.booking.manageTokenHash);
      expect(serialized).not.toContain("manage");

      await expect(getPassView("not-a-token")).resolves.toBeNull();
      await expect(getPassView("A".repeat(43))).resolves.toBeNull();
      await expect(getPassView(booked.pass.scanCode)).resolves.toBeNull();
      await expect(getPassView(undefined)).resolves.toBeNull();
    });

    it("opens the manage page only with a valid token", async () => {
      const group = await makeGroup({ isPublished: false });
      const event = await makeEvent(group);
      const contactEmail = email("manage");
      const result = await bookGroupPasses(booking(group, [{ eventIds: [event.id] }], { contactEmail }), { userId: null, preview: true });
      expect(result.ok).toBe(true);
      const stored = await prisma.passBooking.findUniqueOrThrow({ where: { eventGroupId_contactEmail: { eventGroupId: group.id, contactEmail } }, include: { passes: true } });
      const token = await latestManageToken(stored.id);
      const view = await getManageView(token);
      expect(view).toMatchObject({ contactName: "Asha Contact", group: { id: group.id }, passes: [{ id: stored.passes[0]!.id, events: [{ eventId: event.id }] }] });
      await expect(getManageView("B".repeat(43))).resolves.toBeNull();
      await expect(getManageView("short")).resolves.toBeNull();
      await expect(getManageView(stored.manageTokenHash)).resolves.toBeNull();
    });

    it("adds events, refusing other groups' events and enforcing the main-entry rule with held main entries", async () => {
      const group = await makeGroup({ activitiesNeedMainEntry: true });
      const other = await makeGroup();
      const dayOne = await makeEvent(group, { role: EventGroupRole.MAIN_ENTRY, start: "2035-03-02T08:00:00.000Z", end: "2035-03-02T18:00:00.000Z" });
      const sameDay = await makeEvent(group, { start: "2035-03-02T10:00:00.000Z", end: "2035-03-02T11:00:00.000Z" });
      const otherDay = await makeEvent(group, { start: "2035-03-03T10:00:00.000Z", end: "2035-03-03T11:00:00.000Z" });
      const foreign = await makeEvent(other);
      const booked = await bookOk(group, [dayOne.id]);

      await expect(addEventsWithManageToken(booked.manageToken, { passId: booked.pass.id, eventIds: [foreign.id] })).resolves.toMatchObject({ ok: false, error: expect.stringContaining("no longer part of this group") });
      await expect(addEventsWithManageToken(booked.manageToken, { passId: booked.pass.id, eventIds: [otherDay.id] })).resolves.toMatchObject({ ok: false, error: expect.stringContaining("main-entry event") });
      await expect(addEventsWithManageToken(booked.manageToken, { passId: booked.pass.id, eventIds: [sameDay.id] })).resolves.toEqual({ ok: true, data: { waitlisted: [] } });
      await expect(prisma.rSVP.findUnique({ where: { eventId_passId: { eventId: sameDay.id, passId: booked.pass.id } } })).resolves.toMatchObject({ status: RsvpStatus.CONFIRMED, attendeeKey: `pass:${booked.pass.id}` });
      // Adding again is a no-op, never a second registration.
      await expect(addEventsWithManageToken(booked.manageToken, { passId: booked.pass.id, eventIds: [sameDay.id] })).resolves.toMatchObject({ ok: false, error: expect.stringContaining("already registered") });
      await expect(prisma.rSVP.count({ where: { eventId: sameDay.id, passId: booked.pass.id } })).resolves.toBe(1);
      await expect(prisma.rSVP.count({ where: { eventId: foreign.id } })).resolves.toBe(0);

      await expect(addEventsWithManageToken("C".repeat(43), { passId: booked.pass.id, eventIds: [sameDay.id] })).resolves.toMatchObject({ ok: false, error: expect.stringContaining("no longer valid") });
    });

    it("cancels through the ordinary path, promoting the waitlist; refuses checked-in and other bookings' passes", async () => {
      const group = await makeGroup();
      const event = await makeEvent(group, { capacity: 1 });
      const extra = await makeEvent(group);
      const first = await bookOk(group, [event.id, extra.id]);
      const second = await bookOk(group, [event.id]);
      expect(second.data.waitlisted).toEqual([event.title]);

      await expect(cancelEventWithManageToken(first.manageToken, { passId: second.pass.id, eventId: event.id })).resolves.toMatchObject({ ok: false, error: "Pass not found." });
      await expect(cancelEventWithManageToken(first.manageToken, { passId: first.pass.id, eventId: event.id })).resolves.toEqual({ ok: true, data: undefined });
      await expect(prisma.rSVP.findUnique({ where: { eventId_passId: { eventId: event.id, passId: first.pass.id } } })).resolves.toBeNull();
      await expect(prisma.rSVP.findUniqueOrThrow({ where: { eventId_passId: { eventId: event.id, passId: second.pass.id } } })).resolves.toMatchObject({ status: RsvpStatus.CONFIRMED });

      await prisma.rSVP.update({ where: { eventId_passId: { eventId: extra.id, passId: first.pass.id } }, data: { checkedInAt: new Date() } });
      await expect(cancelEventWithManageToken(first.manageToken, { passId: first.pass.id, eventId: extra.id })).resolves.toMatchObject({ ok: false, error: expect.stringContaining("checked in") });
      await expect(cancelEventWithManageToken(first.manageToken, { passId: first.pass.id, eventId: event.id })).resolves.toMatchObject({ ok: false, error: expect.stringContaining("isn't registered") });
    });
  });

  describe("lost pass", () => {
    it("gives the same reply for known and unknown emails and never breaks the link the contact holds", async () => {
      const group = await makeGroup();
      const event = await makeEvent(group);
      const booked = await bookOk(group, [event.id]);
      await ageBooking(booked.booking.id);

      const known = await requestLostPass({ orgSlug, groupSlug: group.slug, email: booked.contactEmail.toUpperCase() });
      const unknown = await requestLostPass({ orgSlug, groupSlug: group.slug, email: email("nobody") });
      expect(known).toEqual({ ok: true, data: { message: LOST_PASS_REPLY } });
      expect(unknown).toEqual(known);

      const emails = await outboxFor(booked.booking.id);
      expect(emails.map((row) => row.reason)).toEqual(["booked", "lost"]);
      // Asking (anyone who knows the address can) leaves the current link working.
      await expect(prisma.passBooking.findUniqueOrThrow({ where: { id: booked.booking.id } })).resolves.toMatchObject({ manageTokenHash: booked.booking.manageTokenHash });
      await expect(getManageView(booked.manageToken)).resolves.not.toBeNull();

      // A second request inside the cooldown: same reply, no new email.
      const repeat = await requestLostPass({ orgSlug, groupSlug: group.slug, email: booked.contactEmail });
      expect(repeat).toEqual(known);
      expect((await outboxFor(booked.booking.id)).map((row) => row.reason)).toEqual(["booked", "lost"]);

      // After the cooldown a further link also waits; both reissued links work until one is used.
      await ageBooking(booked.booking.id);
      await requestLostPass({ orgSlug, groupSlug: group.slug, email: booked.contactEmail });
      const reissued = (await outboxFor(booked.booking.id)).slice(1).map((row) => row.manageToken);
      expect(reissued).toHaveLength(2);
      await expect(getManageView(booked.manageToken)).resolves.not.toBeNull();

      // Opening either changes nothing.
      await expect(getManageView(reissued[0])).resolves.not.toBeNull();
      await expect(getManageView(reissued[1])).resolves.not.toBeNull();
      await expect(prisma.passBooking.findUniqueOrThrow({ where: { id: booked.booking.id } })).resolves.toMatchObject({ manageTokenHash: booked.booking.manageTokenHash });

      // Both used at once: one becomes the link, the other is then no longer valid, and neither fails.
      const pass = booked.pass;
      const attempts = await Promise.all(reissued.map((token) => cancelEventWithManageToken(token, { passId: pass.id, eventId: "not-an-event" })));
      const stored = await prisma.passBooking.findUniqueOrThrow({ where: { id: booked.booking.id } });
      const winner = reissued.find((token) => hashPassManageToken(token!) === stored.manageTokenHash);
      expect(winner).toBeDefined();
      expect(attempts.filter((result) => !result.ok && result.error.startsWith("This link is no longer valid"))).toHaveLength(1);
      const loser = reissued.find((token) => token !== winner);
      await expect(getManageView(booked.manageToken)).resolves.toBeNull();
      await expect(getManageView(loser)).resolves.toBeNull();
      await expect(getManageView(winner)).resolves.not.toBeNull();

      await expect(requestLostPass({ orgSlug, groupSlug: group.slug, email: "not an email" })).resolves.toMatchObject({ ok: false });
    });

    it("lets a reissued link expire unused, and keeps only the newest few waiting", async () => {
      // This test drives the outbox worker: only its own messages may be waiting.
      await clearOutboxQueue();
      const group = await makeGroup();
      const event = await makeEvent(group);
      const booked = await bookOk(group, [event.id]);
      for (let index = 0; index < PENDING_PASS_MANAGE_KEPT + 1; index += 1) {
        await ageBooking(booked.booking.id);
        await requestLostPass({ orgSlug, groupSlug: group.slug, email: booked.contactEmail });
      }
      const reissued = (await outboxFor(booked.booking.id)).slice(1).map((row) => row.manageToken);
      expect(reissued).toHaveLength(PENDING_PASS_MANAGE_KEPT + 1);
      await expect(prisma.verificationToken.count({ where: { identifier: pendingPassManageIdentifier(booked.booking.id) } })).resolves.toBe(PENDING_PASS_MANAGE_KEPT);
      // The oldest was dropped; an expired one opens nothing and changes nothing.
      await expect(getManageView(reissued[0])).resolves.toBeNull();
      await prisma.verificationToken.updateMany({ where: { token: hashPassManageToken(reissued[1]!) }, data: { expires: new Date(Date.now() - 1000) } });
      await expect(getManageView(reissued[1])).resolves.toBeNull();
      await expect(prisma.passBooking.findUniqueOrThrow({ where: { id: booked.booking.id } })).resolves.toMatchObject({ manageTokenHash: booked.booking.manageTokenHash });
      await expect(getManageView(booked.manageToken)).resolves.not.toBeNull();
      expect(PENDING_PASS_MANAGE_TTL_MS).toBeGreaterThanOrEqual(7 * 24 * 60 * 60_000);

      // The worker sends the booking email (its link is still the current
      // one) and the waiting links that still work, and drops the dropped and
      // expired ones.
      mail.sendGroupBookingEmail.mockClear();
      await deliverOutboxBatch(50);
      const sentPaths = mail.sendGroupBookingEmail.mock.calls.map(([params]) => (params as { managePath: string }).managePath);
      expect(sentPaths).toHaveLength(1 + PENDING_PASS_MANAGE_KEPT - 1);
      expect(sentPaths).not.toContain(passManagePath(reissued[0]!));
      expect(sentPaths).not.toContain(passManagePath(reissued[1]!));
      for (const token of reissued.slice(2)) expect(sentPaths).toContain(passManagePath(token));
      await expect(prisma.outboxMessage.count({ where: { status: "PENDING", payload: { path: ["bookingId"], equals: booked.booking.id } } })).resolves.toBe(0);
    });

    it("sends nothing for an unpublished group", async () => {
      const group = await makeGroup({ isPublished: false });
      const event = await makeEvent(group);
      const contactEmail = email("hidden");
      await bookGroupPasses(booking(group, [{ eventIds: [event.id] }], { contactEmail }), { userId: null, preview: true });
      await prisma.passBooking.findUniqueOrThrow({ where: { eventGroupId_contactEmail: { eventGroupId: group.id, contactEmail } } }).then((row) => ageBooking(row.id));
      const stored = await prisma.passBooking.findUniqueOrThrow({ where: { eventGroupId_contactEmail: { eventGroupId: group.id, contactEmail } } });
      const result = await requestLostPass({ orgSlug, groupSlug: group.slug, email: contactEmail });
      expect(result).toEqual({ ok: true, data: { message: LOST_PASS_REPLY } });
      expect((await outboxFor(stored.id)).map((row) => row.reason)).toEqual(["booked"]);
      await expect(prisma.passBooking.findUniqueOrThrow({ where: { id: stored.id } })).resolves.toMatchObject({ manageTokenHash: stored.manageTokenHash });
    });
  });

  describe("tickets and guards", () => {
    it("maps a pass registration's ticket to its pass, and leaves ordinary tickets alone", async () => {
      const group = await makeGroup();
      const event = await makeEvent(group);
      const booked = await bookOk(group, [event.id]);
      const rsvp = booked.pass.rsvps[0]!;
      await expect(passViewTokenForTicket(rsvp.checkInToken)).resolves.toBe(booked.pass.viewToken);

      const plain = await makeEvent(null);
      const guest = email("plain");
      const ordinary = await prisma.rSVP.create({ data: { eventId: plain.id, attendeeKey: `guest:${guest}`, guestEmail: guest, guestName: "Plain Guest" } });
      await expect(passViewTokenForTicket(ordinary.checkInToken)).resolves.toBeNull();
      await expect(passViewTokenForTicket("unknown-token")).resolves.toBeNull();
    });

    it("still refuses an ordinary sign-up on a grouped event", async () => {
      const group = await makeGroup();
      const event = await makeEvent(group);
      const result = await submitRsvpCore({ orgSlug, eventSlug: event.slug, guestEmail: email("direct"), name: "Direct Person", answers: {} }, { userId: null });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toContain("event group");
      if ("code" in result && result.code !== undefined) expect(result.code).toBe("PASS_REQUIRED");
      await expect(prisma.rSVP.count({ where: { eventId: event.id } })).resolves.toBe(0);
    });

    it("keeps events with pass registrations in their group", async () => {
      const group = await makeGroup();
      const event = await makeEvent(group);
      await bookOk(group, [event.id]);
      await expect(removeEventFromGroup(ctx(), group.id, event.id)).resolves.toMatchObject({ ok: false });
      await expect(deleteEventGroup(ctx(), group.id)).resolves.toMatchObject({ ok: false });
      await expect(prisma.event.findUniqueOrThrow({ where: { id: event.id } })).resolves.toMatchObject({ eventGroupId: group.id });
    });
  });

  describe("database constraints", () => {
    it("keeps a pass registration's attendee key, crew without passes, one registration per pass per event, and a hex accent", async () => {
      const group = await makeGroup();
      const event = await makeEvent(group);
      const booked = await bookOk(group, [event.id]);
      const rsvp = booked.pass.rsvps[0]!;

      await expect(prisma.rSVP.update({ where: { id: rsvp.id }, data: { attendeeKey: `guest:${booked.contactEmail}` } })).rejects.toThrow();
      await expect(prisma.rSVP.update({ where: { id: rsvp.id }, data: { isCrew: true } })).rejects.toThrow();
      await expect(prisma.rSVP.create({ data: { eventId: event.id, passId: booked.pass.id, attendeeKey: `pass:${booked.pass.id}`, guestEmail: booked.contactEmail, guestName: "Duplicate" } })).rejects.toThrow();

      await expect(prisma.eventGroup.update({ where: { id: group.id }, data: { accentColor: "red" } })).rejects.toThrow();
      await expect(prisma.eventGroup.update({ where: { id: group.id }, data: { accentColor: "#ABCDEF" } })).rejects.toThrow();
      await expect(prisma.eventGroup.update({ where: { id: group.id }, data: { accentColor: "#0a7c5b" } })).resolves.toMatchObject({ accentColor: "#0a7c5b" });
      await expect(prisma.eventGroup.update({ where: { id: group.id }, data: { accentColor: null } })).resolves.toMatchObject({ accentColor: null });
    });
  });
});
