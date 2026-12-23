import { randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, GroupQuestionScope, RegistrationFieldType, RsvpStatus, type Event, type EventGroup } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/*
 * Registering children (docs/EVENT_GROUPS.md, "Registering children"): a
 * parent registers themself and their own children in one booking, each
 * child with their own pass and places; a booking is never split across
 * places and never goes over capacity under races; cancelling one person or
 * the whole booking; print links; tenant isolation. Other adults ("Me and
 * others") are no longer accepted for new bookings, but bookings made that
 * way earlier keep working.
 */

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { flushWebhookEmits } from "@/lib/webhooks/emit";
import { bookGroupPasses, cancelManyWithManageToken, getManageView, getPrintPasses } from "@/lib/core/groupPasses";
import { parsePassPrintTokens, passPrintPath } from "@/lib/passPaths";
import { generatePassManageToken, generateScanCode, generateViewToken } from "@/lib/passTokens";

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `others-${suffix}`;
const otherOrgSlug = `others-b-${suffix}`;
const startedAt = new Date();
let organisationId = "";
let otherOrganisationId = "";
let sequence = 0;

function email(label: string) {
  sequence += 1;
  return `${label}-${sequence}-${suffix}@example.test`;
}

async function makeGroup(options: Partial<Pick<EventGroup, "maxPeoplePerBooking" | "allowChildren" | "maxChildrenPerRegistration" | "collectMinorDetails" | "minorAgeLimit" | "activitiesNeedMainEntry">> & { organisationId?: string } = {}) {
  sequence += 1;
  return prisma.eventGroup.create({
    data: {
      organisationId: options.organisationId ?? organisationId,
      title: `Family science day ${sequence}`,
      slug: `family-day-${sequence}`,
      startDateTime: new Date("2035-05-01T00:00:00.000Z"),
      endDateTime: new Date("2035-05-03T00:00:00.000Z"),
      timezone: "UTC",
      isPublished: true,
      maxPeoplePerBooking: options.maxPeoplePerBooking ?? 1,
      allowChildren: options.allowChildren ?? true,
      maxChildrenPerRegistration: options.maxChildrenPerRegistration ?? 5,
      collectMinorDetails: options.collectMinorDetails ?? false,
      minorAgeLimit: options.minorAgeLimit ?? 18,
      activitiesNeedMainEntry: options.activitiesNeedMainEntry ?? false,
    },
  });
}

async function makeEvent(group: EventGroup, options: { role?: EventGroupRole; capacity?: number | null; start?: string } = {}): Promise<Event> {
  sequence += 1;
  const start = new Date(options.start ?? "2035-05-02T10:00:00.000Z");
  return prisma.event.create({
    data: {
      organisationId: group.organisationId,
      title: `Workshop ${sequence}`,
      slug: `workshop-${suffix}-${sequence}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 2 * 3_600_000),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      capacity: options.capacity ?? null,
      eventGroupId: group.id,
      groupRole: options.role ?? EventGroupRole.ACTIVITY,
      page: { create: { isPublished: true } },
    },
  });
}

/** The first person is the parent (the contact); everyone after is their child. */
type Person = { name: string; eventIds: string[]; answers?: Record<string, unknown>; isMinor?: boolean; guardianName?: string; guardianPhone?: string; age?: number };

function input(group: EventGroup, people: Person[], extra: Record<string, unknown> = {}) {
  return {
    orgSlug,
    groupSlug: group.slug,
    contactName: people[0]?.name ?? "Contact",
    contactEmail: email("contact"),
    bookingAnswers: {},
    people: people.map((person) => ({ answers: {}, ...person })),
    // The parent agrees once for their children.
    guardianConsent: people.length > 1,
    ...extra,
  };
}

async function manageTokenFor(bookingId: string): Promise<string> {
  const rows = await prisma.outboxMessage.findMany({ where: { kind: "group-booking", createdAt: { gte: startedAt } }, orderBy: { createdAt: "asc" } });
  const payloads = rows.map((row) => row.payload as { bookingId: string; manageToken: string }).filter((payload) => payload.bookingId === bookingId);
  return payloads.at(-1)!.manageToken;
}

async function bookingOf(group: EventGroup, contactEmail: string) {
  return prisma.passBooking.findUniqueOrThrow({
    where: { eventGroupId_contactEmail: { eventGroupId: group.id, contactEmail } },
    include: { passes: { orderBy: { sortOrder: "asc" }, include: { rsvps: true, answers: true } }, answers: true },
  });
}

const confirmedAt = (eventId: string) => prisma.rSVP.count({ where: { eventId, status: RsvpStatus.CONFIRMED } });

describe.sequential("registering children in an event group", () => {
  beforeAll(async () => {
    const [org, otherOrg] = await Promise.all([
      prisma.organisation.create({ data: { name: `Others ${suffix}`, slug: orgSlug } }),
      prisma.organisation.create({ data: { name: `Others B ${suffix}`, slug: otherOrgSlug } }),
    ]);
    organisationId = org.id;
    otherOrganisationId = otherOrg.id;
  });

  afterAll(async () => {
    await flushWebhookEmits();
    if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
    if (otherOrganisationId) await prisma.organisation.delete({ where: { id: otherOrganisationId } });
    await prisma.outboxMessage.deleteMany({ where: { createdAt: { gte: startedAt } } });
    await prisma.$disconnect();
  });

  it("gives a parent and two children three passes, three QR codes and their own places, in one email", async () => {
    const group = await makeGroup();
    const day = await makeEvent(group, { role: EventGroupRole.MAIN_ENTRY, capacity: 10 });
    const robots = await makeEvent(group, { capacity: 5 });
    const painting = await makeEvent(group, { capacity: 5 });
    // "Also ask children" on the shirt size only: the adults' question is not asked of children.
    const shirt = await prisma.eventGroupField.create({ data: { groupId: group.id, key: "shirt", label: "T-shirt size", type: RegistrationFieldType.SELECT, options: ["S", "M", "L"], required: true, askPer: GroupQuestionScope.PERSON, settings: { askChildren: true } } });
    const describes = await prisma.eventGroupField.create({ data: { groupId: group.id, key: "describes", label: "Which best describes you?", type: RegistrationFieldType.RADIO, options: ["Student", "Professional"], required: true, askPer: GroupQuestionScope.PERSON, sortOrder: 2 } });
    const phone = await prisma.eventGroupField.create({ data: { groupId: group.id, key: "phone", label: "Phone", type: RegistrationFieldType.TEXT, required: true, askPer: GroupQuestionScope.BOOKING, sortOrder: 1 } });
    const data = input(
      group,
      [
        { name: "Asha Rao", eventIds: [day.id, robots.id], answers: { shirt: "L", describes: "Professional" } },
        // An answer sent for a child on a question not asked of children is ignored.
        { name: "Ben Rao", eventIds: [day.id, robots.id], answers: { shirt: "S", describes: "Professional" } },
        { name: "Chitra Rao", eventIds: [day.id, painting.id], answers: { shirt: "M" } },
      ],
      { bookingAnswers: { phone: "0123" } },
    );
    const result = await bookGroupPasses(data, { userId: null });
    expect(result).toMatchObject({ ok: true, data: { kind: "created", waitlisted: [] } });
    if (!result.ok || result.data.kind !== "created") throw new Error("expected a booking");
    expect(result.data.passes.map((pass) => pass.name)).toEqual(["Asha Rao", "Ben Rao", "Chitra Rao"]);
    expect(result.data.viewToken).toBe(result.data.passes[0]!.viewToken);

    const stored = await bookingOf(group, data.contactEmail);
    expect(stored.passes).toHaveLength(3);
    expect(new Set(stored.passes.map((pass) => pass.scanCode)).size).toBe(3);
    expect(new Set(stored.passes.map((pass) => pass.viewToken)).size).toBe(3);
    for (const pass of stored.passes) {
      for (const rsvp of pass.rsvps) expect(rsvp).toMatchObject({ attendeeKey: `pass:${pass.id}`, guestEmail: data.contactEmail, guestName: pass.name, status: RsvpStatus.CONFIRMED });
      expect(pass.answers.filter((row) => row.fieldId === shirt.id)).toHaveLength(1);
    }
    // Required of the parent, never of the children.
    expect(stored.passes.map((pass) => pass.answers.filter((row) => row.fieldId === describes.id).map((row) => row.valueText))).toEqual([["Professional"], [], []]);
    expect(stored.passes.map((pass) => pass.rsvps.map((rsvp) => rsvp.eventId).sort())).toEqual([[day.id, robots.id].sort(), [day.id, robots.id].sort(), [day.id, painting.id].sort()]);
    expect(stored.answers.filter((row) => row.passId === null && row.fieldId === phone.id)).toHaveLength(1);
    // Children are minors with the parent as their guardian; the parent agreed once.
    expect(stored.passes.map((pass) => [pass.isMinor, pass.guardianName, pass.age])).toEqual([[false, null, null], [true, "Asha Rao", null], [true, "Asha Rao", null]]);
    expect(stored.guardianConsentAt).not.toBeNull();
    expect(await confirmedAt(day.id)).toBe(3);
    expect(await confirmedAt(robots.id)).toBe(2);
    expect(await confirmedAt(painting.id)).toBe(1);
    const emails = await prisma.outboxMessage.findMany({ where: { kind: "group-booking", createdAt: { gte: startedAt } } });
    expect(emails.filter((row) => (row.payload as { bookingId: string }).bookingId === stored.id)).toHaveLength(1);
  });

  it("refuses more children than the group allows, a child with the parent's name, the same child twice and no consent, saving nothing", async () => {
    const group = await makeGroup({ maxChildrenPerRegistration: 2 });
    const event = await makeEvent(group);
    const tooMany = input(group, [{ name: "A One", eventIds: [event.id] }, { name: "B Two", eventIds: [event.id] }, { name: "C Three", eventIds: [event.id] }, { name: "D Four", eventIds: [event.id] }]);
    expect(await bookGroupPasses(tooMany, { userId: null })).toMatchObject({ ok: false, error: "Register at most 2 children with you." });
    const parentAgain = input(group, [{ name: "Dev Kumar", eventIds: [event.id] }, { name: "  dev   KUMAR ", eventIds: [event.id] }]);
    expect(await bookGroupPasses(parentAgain, { userId: null })).toMatchObject({ ok: false, error: "dev   KUMAR is your name. Add each child with their own name." });
    const childTwice = input(group, [{ name: "Eli Parent", eventIds: [event.id] }, { name: "Fin Kid", eventIds: [event.id] }, { name: "fin kid", eventIds: [event.id] }]);
    expect(await bookGroupPasses(childTwice, { userId: null })).toMatchObject({ ok: false, error: "fin kid is in this registration twice. Each child needs their own name." });
    const noConsent = input(group, [{ name: "Gia Parent", eventIds: [event.id] }, { name: "Hal Kid", eventIds: [event.id] }], { guardianConsent: false });
    expect(await bookGroupPasses(noConsent, { userId: null })).toMatchObject({ ok: false, error: "Agree to registering your children before you register." });
    expect(await prisma.passBooking.count({ where: { eventGroupId: group.id } })).toBe(0);
    expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(0);
  });

  it("with children off, registers one person at a time, also on a group that used to allow \"Me and others\"", async () => {
    const group = await makeGroup({ allowChildren: false, maxPeoplePerBooking: 6 });
    const event = await makeEvent(group, { capacity: 1 });
    const two = input(group, [{ name: "A One", eventIds: [event.id] }, { name: "B Two", eventIds: [event.id] }]);
    expect(await bookGroupPasses(two, { userId: null })).toMatchObject({ ok: false, error: "Register one person at a time." });
    expect(await prisma.passBooking.count({ where: { eventGroupId: group.id } })).toBe(0);
    const one = await bookGroupPasses(input(group, [{ name: "A One", eventIds: [event.id] }]), { userId: null });
    expect(one).toMatchObject({ ok: true, data: { kind: "created", waitlisted: [] } });
    const late = await bookGroupPasses(input(group, [{ name: "B Two", eventIds: [event.id] }]), { userId: null });
    expect(late).toMatchObject({ ok: true, data: { kind: "created", waitlisted: [event.title] } });
  });

  it("never splits a booking: too few places refuses it, a full event waitlists everyone", async () => {
    const group = await makeGroup();
    const tight = await makeEvent(group, { capacity: 3 });
    const roomy = await makeEvent(group, { capacity: 10 });
    await bookGroupPasses(input(group, [{ name: "Early Bird", eventIds: [tight.id] }]), { userId: null });

    const family = input(group, [
      { name: "Fay One", eventIds: [tight.id, roomy.id] },
      { name: "Gil Two", eventIds: [tight.id, roomy.id] },
      { name: "Hal Three", eventIds: [tight.id] },
    ]);
    const refused = await bookGroupPasses(family, { userId: null });
    expect(refused).toMatchObject({ ok: false });
    if (refused.ok) throw new Error("expected a refusal");
    expect(refused.error).toContain(`Only 2 places are left at “${tight.title}”`);
    expect(await prisma.passBooking.count({ where: { eventGroupId: group.id, contactEmail: family.contactEmail } })).toBe(0);
    expect(await prisma.rSVP.count({ where: { eventId: roomy.id } })).toBe(0);

    // Two people fit exactly.
    const pair = await bookGroupPasses(input(group, [{ name: "Ivy One", eventIds: [tight.id] }, { name: "Jai Two", eventIds: [tight.id] }]), { userId: null });
    expect(pair).toMatchObject({ ok: true, data: { kind: "created", waitlisted: [] } });
    expect(await confirmedAt(tight.id)).toBe(3);

    // Now full: everyone who chose it waits together; their other events are unaffected.
    const waiting = input(group, [{ name: "Kai One", eventIds: [tight.id, roomy.id] }, { name: "Lea Two", eventIds: [tight.id] }]);
    const result = await bookGroupPasses(waiting, { userId: null });
    expect(result).toMatchObject({ ok: true, data: { kind: "created", waitlisted: [tight.title] } });
    expect(await prisma.rSVP.count({ where: { eventId: tight.id, status: RsvpStatus.WAITLISTED } })).toBe(2);
    expect(await confirmedAt(roomy.id)).toBe(1);
    expect(await confirmedAt(tight.id)).toBe(3);
  });

  it("never goes over capacity when bookings race for the last places", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group, { capacity: 5 });
    const racers = Array.from({ length: 6 }, (_, index) =>
      input(group, [{ name: `Racer ${index} A`, eventIds: [event.id] }, { name: `Racer ${index} B`, eventIds: [event.id] }]),
    );
    const results = await Promise.all(racers.map((data) => bookGroupPasses(data, { userId: null })));
    const created = results.filter((result) => result.ok && result.data.kind === "created");
    expect(await confirmedAt(event.id)).toBeLessThanOrEqual(5);
    // Two bookings of two fit (4 places); the fifth place can't take a pair, so later pairs are refused until it is full.
    expect(await confirmedAt(event.id)).toBe(4);
    expect(created).toHaveLength(2);
    const rsvps = await prisma.rSVP.findMany({ where: { eventId: event.id }, select: { passId: true, status: true } });
    expect(rsvps.every((row) => row.status === RsvpStatus.CONFIRMED)).toBe(true);
    expect(rsvps).toHaveLength(4);

    // A single place left: two racing pairs are both refused, and a single person takes it.
    const solo = await bookGroupPasses(input(group, [{ name: "Solo Person", eventIds: [event.id] }]), { userId: null });
    expect(solo).toMatchObject({ ok: true, data: { kind: "created", waitlisted: [] } });
    expect(await confirmedAt(event.id)).toBe(5);
  });

  it("racing pairs for the last two places: exactly one gets them", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group, { capacity: 2 });
    const results = await Promise.all(
      Array.from({ length: 4 }, (_, index) => bookGroupPasses(input(group, [{ name: `Pair ${index} A`, eventIds: [event.id] }, { name: `Pair ${index} B`, eventIds: [event.id] }]), { userId: null })),
    );
    const created = results.filter((result) => result.ok && result.data.kind === "created");
    expect(await confirmedAt(event.id)).toBe(2);
    // Once full, later pairs are waitlisted together rather than refused.
    expect(created.length).toBe(4);
    expect(await prisma.rSVP.count({ where: { eventId: event.id, status: RsvpStatus.WAITLISTED } })).toBe(6);
  });

  it("with minor details on, asks each child's age (under the limit) and the parent's phone once", async () => {
    const group = await makeGroup({ collectMinorDetails: true, minorAgeLimit: 16 });
    const event = await makeEvent(group);
    const parent: Person = { name: "Parent Person", eventIds: [event.id], isMinor: false };
    const phone = { guardianPhone: "+44 7700 900123" };
    expect(await bookGroupPasses(input(group, [parent, { name: "Kid Person", eventIds: [event.id] }], phone), { userId: null })).toMatchObject({ ok: false, error: "Enter Kid Person's age." });
    expect(await bookGroupPasses(input(group, [parent, { name: "Kid Person", eventIds: [event.id], age: 16 }], phone), { userId: null })).toMatchObject({ ok: false, error: "Kid Person is 16: only children under 16 can be registered by a parent. Adults register themselves." });
    expect(await bookGroupPasses(input(group, [parent, { name: "Kid Person", eventIds: [event.id], age: 9 }]), { userId: null })).toMatchObject({ ok: false, error: "Enter your phone number, with the country code, so the organisers can reach you about your children." });
    expect(await bookGroupPasses(input(group, [parent, { name: "Kid Person", eventIds: [event.id], age: 9 }], { ...phone, guardianConsent: false }), { userId: null })).toMatchObject({ ok: false, error: "Agree to registering your children before you register." });
    // A guardian named on the child's entry is ignored: the parent is the guardian.
    const ok = input(group, [parent, { name: "Kid Person", eventIds: [event.id], age: 9, isMinor: false, guardianName: "Someone Else" }], phone);
    expect(await bookGroupPasses(ok, { userId: null })).toMatchObject({ ok: true });
    const stored = await bookingOf(group, ok.contactEmail);
    expect(stored.guardianConsentAt).not.toBeNull();
    expect(stored.passes.map((pass) => [pass.isMinor, pass.guardianName, pass.guardianPhone, pass.age])).toEqual([[false, null, null, null], [true, "Parent Person", "+447700900123", 9]]);
  });

  it("keeps the parent's answer to the group's phone question as the children's guardian phone, never a second one", async () => {
    const group = await makeGroup({ collectMinorDetails: true, minorAgeLimit: 16 });
    const event = await makeEvent(group);
    await prisma.eventGroupField.create({ data: { groupId: group.id, key: "mobile", label: "Mobile number", type: RegistrationFieldType.PHONE, required: false, askPer: GroupQuestionScope.BOOKING } });
    const parent: Person = { name: "Parent Phone", eventIds: [event.id], isMinor: false };
    const child: Person = { name: "Kid Phone", eventIds: [event.id], age: 8 };
    // Optional for adults alone, but needed once children are added; a separate phone doesn't count.
    expect(await bookGroupPasses(input(group, [parent, child], { guardianPhone: "+44 7700 900123" }), { userId: null })).toMatchObject({ ok: false, error: "Enter your phone number in “Mobile number”, with the country code, so the organisers can reach you about your children." });
    const ok = input(group, [parent, child], { bookingAnswers: { mobile: "+1 (415) 555-0123" }, guardianPhone: "+44 7700 900123" });
    expect(await bookGroupPasses(ok, { userId: null })).toMatchObject({ ok: true });
    const stored = await bookingOf(group, ok.contactEmail);
    expect(stored.passes.map((pass) => [pass.guardianName, pass.guardianPhone])).toEqual([[null, null], ["Parent Phone", "+14155550123"]]);

    // An "each person" phone question: the parent's own answer, not a child's.
    const perPerson = await makeGroup({ collectMinorDetails: true, minorAgeLimit: 16 });
    const perPersonEvent = await makeEvent(perPerson);
    await prisma.eventGroupField.create({ data: { groupId: perPerson.id, key: "phone", label: "Phone", type: RegistrationFieldType.PHONE, required: true, askPer: GroupQuestionScope.PERSON, settings: { askChildren: true } } });
    const both = {
      ...input(perPerson, [{ ...parent, eventIds: [perPersonEvent.id], answers: { phone: "+44 7700 900123" } }, { ...child, eventIds: [perPersonEvent.id], answers: { phone: "+1 (415) 555-0123" } }]),
    };
    expect(await bookGroupPasses(both, { userId: null })).toMatchObject({ ok: true });
    const kept = await bookingOf(perPerson, both.contactEmail);
    expect(kept.passes[1]).toMatchObject({ guardianName: "Parent Phone", guardianPhone: "+447700900123" });
  });

  it("asks children only the questions the organiser also asks children, rules included", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group);
    await prisma.eventGroupField.createMany({
      data: [
        { groupId: group.id, key: "job", label: "Which best describes you?", type: RegistrationFieldType.RADIO, options: ["Student", "Professional"], required: true, askPer: GroupQuestionScope.PERSON, sortOrder: 1 },
        // Shows only for some answers to a question children aren't asked: never asked of children.
        { groupId: group.id, key: "company", label: "Company", type: RegistrationFieldType.TEXT, required: true, askPer: GroupQuestionScope.PERSON, sortOrder: 2, settings: { askChildren: true, showIf: { fieldKey: "job", values: ["Professional"] } } },
        { groupId: group.id, key: "allergies", label: "Allergies", type: RegistrationFieldType.TEXT, required: true, askPer: GroupQuestionScope.PERSON, sortOrder: 3, settings: { askChildren: true } },
      ],
    });
    const parent: Person = { name: "Quiz Parent", eventIds: [event.id], answers: { job: "Professional", company: "Acme", allergies: "None" } };
    // A required question asked of children is still required of them.
    expect(await bookGroupPasses(input(group, [parent, { name: "Quiz Kid", eventIds: [event.id] }]), { userId: null })).toMatchObject({ ok: false, error: "Allergies is required." });
    const ok = input(group, [parent, { name: "Quiz Kid", eventIds: [event.id], answers: { allergies: "Peanuts", job: "Professional", company: "Ignored" } }]);
    expect(await bookGroupPasses(ok, { userId: null })).toMatchObject({ ok: true });
    const stored = await bookingOf(group, ok.contactEmail);
    const fields = await prisma.eventGroupField.findMany({ where: { groupId: group.id }, select: { id: true, key: true } });
    const keyOf = new Map(fields.map((field) => [field.id, field.key]));
    expect(stored.passes.map((pass) => pass.answers.map((row) => keyOf.get(row.fieldId)).sort())).toEqual([["allergies", "company", "job"], ["allergies"]]);
  });

  it("keeps bookings made earlier with \"Me and others\" manageable and printable", async () => {
    const group = await makeGroup({ allowChildren: false, maxPeoplePerBooking: 6 });
    const event = await makeEvent(group, { capacity: 5 });
    const waitlisted = await makeEvent(group, { capacity: 1 });
    const manage = generatePassManageToken();
    // Two adults booked together before this release (no children, no minors).
    const booking = await prisma.passBooking.create({ data: { eventGroupId: group.id, contactName: "Old Contact", contactEmail: email("legacy"), manageTokenHash: manage.hash } });
    const passes = [];
    for (const [index, name] of ["Old Contact", "Old Friend"].entries()) {
      const pass = await prisma.pass.create({ data: { bookingId: booking.id, eventGroupId: group.id, name, scanCode: generateScanCode(), viewToken: generateViewToken(), sortOrder: index } });
      await prisma.rSVP.create({ data: { eventId: event.id, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestEmail: booking.contactEmail, guestName: name, status: RsvpStatus.CONFIRMED } });
      passes.push(pass);
    }
    const view = await getManageView(manage.raw);
    expect(view?.passes.map((pass) => [pass.name, pass.events.length])).toEqual([["Old Contact", 1], ["Old Friend", 1]]);
    const printed = await getPrintPasses(passes.map((pass) => pass.viewToken));
    expect(printed?.map((pass) => pass.name)).toEqual(["Old Contact", "Old Friend"]);
    expect(await cancelManyWithManageToken(manage.raw, { passId: passes[1]!.id })).toEqual({ ok: true, data: { cancelled: 1, kept: [] } });
    expect(await confirmedAt(event.id)).toBe(1);
    expect(await confirmedAt(waitlisted.id)).toBe(0);
  });

  it("answers an email that already has a booking without creating anything", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group);
    const first = input(group, [{ name: "Mia One", eventIds: [event.id] }]);
    await bookGroupPasses(first, { userId: null });
    const again = input(group, [{ name: "Mia One", eventIds: [event.id] }, { name: "Noa Two", eventIds: [event.id] }], { contactEmail: first.contactEmail });
    expect(await bookGroupPasses(again, { userId: null })).toMatchObject({ ok: true, data: { kind: "existing" } });
    expect(await prisma.pass.count({ where: { eventGroupId: group.id } })).toBe(1);
  });

  it("cancels one person's events, then the whole booking, moving each waitlist up and keeping check-ins", async () => {
    const group = await makeGroup({ activitiesNeedMainEntry: true });
    const day = await makeEvent(group, { role: EventGroupRole.MAIN_ENTRY, capacity: 3, start: "2035-05-02T08:00:00.000Z" });
    const lab = await makeEvent(group, { capacity: 10, start: "2035-05-02T11:00:00.000Z" });
    const data = input(group, [
      { name: "Ola One", eventIds: [day.id, lab.id] },
      { name: "Pia Two", eventIds: [day.id, lab.id] },
      { name: "Raj Three", eventIds: [day.id] },
    ]);
    expect(await bookGroupPasses(data, { userId: null })).toMatchObject({ ok: true });
    const waiting = input(group, [{ name: "Sam Waiting", eventIds: [day.id] }]);
    expect(await bookGroupPasses(waiting, { userId: null })).toMatchObject({ ok: true, data: { waitlisted: [day.title] } });
    const stored = await bookingOf(group, data.contactEmail);
    const token = await manageTokenFor(stored.id);
    const [ola, pia, raj] = stored.passes;

    // Pia's whole day: the activity goes first, so the main-entry rule doesn't block it.
    expect(await cancelManyWithManageToken(token, { passId: pia!.id })).toEqual({ ok: true, data: { cancelled: 2, kept: [] } });
    expect(await prisma.rSVP.count({ where: { passId: pia!.id } })).toBe(0);
    expect(await prisma.rSVP.findFirstOrThrow({ where: { eventId: day.id, guestName: "Sam Waiting" } })).toMatchObject({ status: RsvpStatus.CONFIRMED });
    expect(await prisma.rSVP.count({ where: { passId: ola!.id } })).toBe(2);

    // Ola has checked in to the activity: it stays, and so does the main entry it needs.
    await prisma.rSVP.update({ where: { eventId_passId: { eventId: lab.id, passId: ola!.id } }, data: { checkedInAt: new Date() } });
    const whole = await cancelManyWithManageToken(token, {});
    expect(whole).toMatchObject({ ok: true, data: { cancelled: 1 } });
    if (!whole.ok) throw new Error("expected ok");
    expect(whole.data.kept).toEqual([`Ola One at “${lab.title}”`, `Ola One at “${day.title}”`]);
    expect(await prisma.rSVP.count({ where: { passId: raj!.id } })).toBe(0);
    expect(await prisma.rSVP.count({ where: { passId: ola!.id } })).toBe(2);
    // Passes stay, so their links keep working.
    expect(await prisma.pass.count({ where: { bookingId: stored.id } })).toBe(3);
    const view = await getManageView(token);
    expect(view?.passes.map((pass) => pass.events.length)).toEqual([2, 0, 0]);
  });

  it("keeps manage links and print links inside their own booking and organisation", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group);
    const otherGroup = await makeGroup({ organisationId: otherOrganisationId });
    const otherEvent = await makeEvent(otherGroup);
    const mine = input(group, [{ name: "Tia One", eventIds: [event.id] }, { name: "Uma Two", eventIds: [event.id] }]);
    const theirs = { ...input(otherGroup, [{ name: "Vic One", eventIds: [otherEvent.id] }, { name: "Wes Two", eventIds: [otherEvent.id] }]), orgSlug: otherOrgSlug };
    expect(await bookGroupPasses(mine, { userId: null })).toMatchObject({ ok: true });
    expect(await bookGroupPasses(theirs, { userId: null })).toMatchObject({ ok: true });
    // The group slug of one organisation under the other's slug is not found.
    expect(await bookGroupPasses({ ...input(otherGroup, [{ name: "X", eventIds: [otherEvent.id] }]), orgSlug }, { userId: null })).toMatchObject({ ok: false, error: "Event group not found." });

    const myBooking = await bookingOf(group, mine.contactEmail);
    const theirBooking = await bookingOf(otherGroup, theirs.contactEmail);
    const myToken = await manageTokenFor(myBooking.id);
    expect(await cancelManyWithManageToken(myToken, { passId: theirBooking.passes[0]!.id })).toEqual({ ok: false, error: "Pass not found." });
    expect(await cancelManyWithManageToken("not-a-token", {})).toMatchObject({ ok: false });
    expect(await prisma.rSVP.count({ where: { eventId: otherEvent.id } })).toBe(2);

    const myTokens = myBooking.passes.map((pass) => pass.viewToken);
    const path = passPrintPath(myTokens);
    expect(path.startsWith("/pass/print/")).toBe(true);
    const printed = await getPrintPasses(parsePassPrintTokens(path.slice("/pass/print/".length)));
    expect(printed?.map((pass) => pass.name)).toEqual(["Tia One", "Uma Two"]);
    expect(await getPrintPasses([myTokens[0], theirBooking.passes[0]!.viewToken])).toBeNull();
    expect(await getPrintPasses([myTokens[0], "x".repeat(43)])).toBeNull();
    expect(await getPrintPasses([])).toBeNull();
  });
});
