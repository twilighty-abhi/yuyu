import { randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, GroupQuestionScope, MembershipRole, RegistrationMode, RsvpStatus, SoloPolicy, type Event } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Event groups, task 1A (docs/EVENT_GROUPS.md): organiser management of a
 * group, its events and its questions; tenant isolation; and the guards that
 * keep a grouped event individual, public or link-only, without questions of
 * its own, and closed to sign-ups outside the group.
 */

const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { GROUPED_EVENT_REGISTRATION, submitManualGuestRsvpCore, submitRsvpCore } from "@/lib/rsvpCore";
import { deleteRsvpForUser, restoreRsvpForUser } from "@/lib/core/rsvpAdmin";
import { addCrewMemberAsOrganiser } from "@/lib/core/crew";
import { flushWebhookEmits } from "@/lib/webhooks/emit";
import { upsertEventRegistrationField } from "@/app/actions/registration-form";
import { updateEvent } from "@/app/actions/event";
import {
  addEventToGroup,
  createEventGroup,
  deleteEventGroup,
  deleteGroupField,
  getEventGroupForOrganiser,
  listEventGroups,
  listGroupCandidates,
  removeEventFromGroup,
  reorderGroupFields,
  setEventGroupRole,
  updateEventGroup,
  upsertGroupField,
  type OrganiserGroupContext,
} from "@/lib/core/eventGroups";

const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `groups-${suffix}`;
const otherOrgSlug = `groups-other-${suffix}`;
const startedAt = new Date();
let organisationId = "";
let otherOrganisationId = "";
let organiserId = "";
let otherOrganiserId = "";
let sequence = 0;

const ctx = (): OrganiserGroupContext => ({ organisationId, actorUserId: organiserId });
const otherCtx = (): OrganiserGroupContext => ({ organisationId: otherOrganisationId, actorUserId: otherOrganiserId });

type EventOptions = {
  organisationId?: string;
  capacity?: number;
  registrationMode?: RegistrationMode;
  privacyType?: EventPrivacyType;
  status?: EventStatus;
  ended?: boolean;
};

async function createEvent(options: EventOptions = {}): Promise<Event> {
  sequence += 1;
  const team = options.registrationMode === RegistrationMode.TEAM;
  return prisma.event.create({ data: {
    organisationId: options.organisationId ?? organisationId,
    title: `Group event ${sequence}`,
    slug: `group-event-${suffix}-${sequence}`,
    startDateTime: options.ended ? new Date("2020-01-01T10:00:00.000Z") : new Date("2035-01-01T10:00:00.000Z"),
    endDateTime: options.ended ? new Date("2020-01-02T10:00:00.000Z") : new Date("2035-01-02T10:00:00.000Z"),
    timezone: "UTC",
    status: options.status ?? EventStatus.PUBLISHED,
    privacyType: options.privacyType ?? EventPrivacyType.PUBLIC,
    capacity: options.capacity,
    registrationMode: options.registrationMode ?? RegistrationMode.INDIVIDUAL,
    teamMaxSize: team ? 4 : undefined,
    soloPolicy: SoloPolicy.SOLO_ALLOWED,
    page: { create: { isPublished: true } },
  } });
}

function groupInput(overrides: Record<string, unknown> = {}) {
  return {
    title: "Science weekend",
    startDateTime: "2035-01-01T09:00:00.000Z",
    endDateTime: "2035-01-02T18:00:00.000Z",
    timezone: "UTC",
    ...overrides,
  };
}

async function newGroup(overrides: Record<string, unknown> = {}, context = ctx()) {
  const result = await createEventGroup(context, groupInput(overrides));
  if (!result.ok) throw new Error(`create group failed: ${result.error}`);
  return result.data;
}

function email(label: string) {
  sequence += 1;
  return `${label}-${sequence}-${suffix}@example.test`;
}

async function insertGuest(event: Event, label = "guest") {
  const address = email(label);
  return prisma.rSVP.create({ data: { eventId: event.id, attendeeKey: `guest:${address}`, guestEmail: address, guestName: "Guest Person", status: RsvpStatus.CONFIRMED } });
}

function register(event: Event, label = "person") {
  return submitRsvpCore({ orgSlug, eventSlug: event.slug, guestEmail: email(label), name: "Test Person", answers: {} }, { userId: null });
}

async function addField(groupId: string, input: Record<string, unknown>) {
  const result = await upsertGroupField(ctx(), groupId, { required: false, ...input });
  if (!result.ok) throw new Error(`add field failed: ${result.error}`);
  return result.data.fieldId;
}

function eventUpdateInput(event: Event, overrides: Record<string, unknown>) {
  return {
    organisationSlug: orgSlug,
    eventId: event.id,
    title: event.title,
    startDateTime: event.startDateTime.toISOString(),
    endDateTime: event.endDateTime.toISOString(),
    timezone: "UTC",
    location: "Main hall",
    status: "PUBLISHED",
    privacyType: "PUBLIC",
    ...overrides,
  };
}

describe.sequential("event groups", () => {
  beforeAll(async () => {
    const [org, otherOrg] = await Promise.all([
      prisma.organisation.create({ data: { name: `Groups ${suffix}`, slug: orgSlug } }),
      prisma.organisation.create({ data: { name: `Groups other ${suffix}`, slug: otherOrgSlug } }),
    ]);
    organisationId = org.id;
    otherOrganisationId = otherOrg.id;
    const [user, otherUser] = await Promise.all([
      prisma.user.create({ data: { name: "Group organiser", email: `organiser-${suffix}@example.test`, emailVerified: new Date() } }),
      prisma.user.create({ data: { name: "Other organiser", email: `other-organiser-${suffix}@example.test`, emailVerified: new Date() } }),
    ]);
    organiserId = user.id;
    otherOrganiserId = otherUser.id;
    await prisma.membership.createMany({ data: [
      { userId: organiserId, organisationId, role: MembershipRole.ADMIN },
      { userId: otherOrganiserId, organisationId: otherOrganisationId, role: MembershipRole.ADMIN },
    ] });
  });

  beforeEach(() => {
    identity.id = "";
  });

  afterAll(async () => {
    await flushWebhookEmits();
    // Groups have NO ACTION from Event; detach before the organisation cascade
    // in case a test left a group mid-state.
    await prisma.event.updateMany({ where: { organisationId: { in: [organisationId, otherOrganisationId] } }, data: { eventGroupId: null, groupRole: null } });
    if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
    if (otherOrganisationId) await prisma.organisation.delete({ where: { id: otherOrganisationId } });
    await prisma.user.deleteMany({ where: { id: { in: [organiserId, otherOrganiserId].filter(Boolean) } } });
    await prisma.outboxMessage.deleteMany({ where: { createdAt: { gte: startedAt } } });
    await prisma.$disconnect();
  });

  describe("groups", () => {
    it("creates a group with off-by-default settings and a unique slug", async () => {
      const first = await newGroup({ title: "Robot Day" });
      const second = await newGroup({ title: "Robot Day" });
      expect(first.slug).toBe("robot-day");
      expect(second.slug).toBe("robot-day-1");
      const stored = await prisma.eventGroup.findUniqueOrThrow({ where: { id: first.id } });
      expect(stored).toMatchObject({
        organisationId,
        isPublished: false,
        maxPeoplePerBooking: 1,
        collectMinorDetails: false,
        minorAgeLimit: 18,
        activitiesNeedMainEntry: false,
        description: "",
        coverImageUrl: null,
        mapLinkUrl: null,
      });
      await expect(prisma.auditEvent.count({ where: { action: "EVENT_GROUP_CREATED", targetId: first.id } })).resolves.toBe(1);
    });

    it("reads wall-clock times in the group's time zone", async () => {
      const group = await newGroup({ startDateTime: "2035-03-01T10:00", endDateTime: "2035-03-01T18:00", timezone: "Asia/Kolkata" });
      const stored = await prisma.eventGroup.findUniqueOrThrow({ where: { id: group.id } });
      expect(stored.startDateTime.toISOString()).toBe("2035-03-01T04:30:00.000Z");
    });

    it("updates details and settings", async () => {
      const group = await newGroup();
      const result = await updateEventGroup(ctx(), group.id, groupInput({ title: "Renamed", maxPeoplePerBooking: 6, collectMinorDetails: true, minorAgeLimit: 16, activitiesNeedMainEntry: true, location: "Hall 2", mapLinkUrl: "https://maps.example.test/x" }));
      expect(result).toEqual({ ok: true, data: undefined });
      await expect(prisma.eventGroup.findUniqueOrThrow({ where: { id: group.id } })).resolves.toMatchObject({
        title: "Renamed", slug: group.slug, maxPeoplePerBooking: 6, collectMinorDetails: true, minorAgeLimit: 16, activitiesNeedMainEntry: true, location: "Hall 2", mapLinkUrl: "https://maps.example.test/x",
      });
    });

    it("refuses out-of-range settings, reversed dates and a foreign cover image", async () => {
      for (const bad of [{ maxPeoplePerBooking: 0 }, { maxPeoplePerBooking: 21 }, { minorAgeLimit: 0 }, { minorAgeLimit: 26 }, { endDateTime: "2034-12-31T00:00:00.000Z" }]) {
        const result = await createEventGroup(ctx(), groupInput(bad));
        expect(result.ok, JSON.stringify(bad)).toBe(false);
      }
      const foreign = await createEventGroup(ctx(), groupInput({ coverImageUrl: `/api/uploads/organisations/${otherOrganisationId}/event-covers/x.webp` }));
      expect(foreign).toEqual({ ok: false, error: "Choose an uploaded cover image." });
      const own = await createEventGroup(ctx(), groupInput({ coverImageUrl: `/api/uploads/organisations/${organisationId}/event-covers/x.webp` }));
      expect(own.ok).toBe(true);
      const group = await newGroup();
      expect((await updateEventGroup(ctx(), group.id, groupInput({ maxPeoplePerBooking: 21 }))).ok).toBe(false);
      await expect(prisma.eventGroup.findUniqueOrThrow({ where: { id: group.id } })).resolves.toMatchObject({ maxPeoplePerBooking: 1 });
    });

    it("rejects out-of-range values and an unpaired role at the database layer", async () => {
      const group = await newGroup();
      await expect(prisma.eventGroup.update({ where: { id: group.id }, data: { maxPeoplePerBooking: 21 } })).rejects.toThrow();
      await expect(prisma.eventGroup.update({ where: { id: group.id }, data: { minorAgeLimit: 0 } })).rejects.toThrow();
      const event = await createEvent();
      await expect(prisma.event.update({ where: { id: event.id }, data: { groupRole: EventGroupRole.ACTIVITY } })).rejects.toThrow(/Event_group_role_pair/);
      await expect(prisma.event.update({ where: { id: event.id }, data: { eventGroupId: group.id } })).rejects.toThrow(/Event_group_role_pair/);
    });

    it("deletes a group, detaching its events", async () => {
      const group = await newGroup();
      const [day, talk] = [await createEvent(), await createEvent()];
      expect((await addEventToGroup(ctx(), group.id, day.id, "MAIN_ENTRY")).ok).toBe(true);
      expect((await addEventToGroup(ctx(), group.id, talk.id, "ACTIVITY")).ok).toBe(true);
      await addField(group.id, { label: "Phone", type: "PHONE" });
      expect(await deleteEventGroup(ctx(), group.id)).toEqual({ ok: true, data: { detached: 2 } });
      await expect(prisma.eventGroup.findUnique({ where: { id: group.id } })).resolves.toBeNull();
      await expect(prisma.eventGroupField.count({ where: { groupId: group.id } })).resolves.toBe(0);
      for (const event of [day, talk]) {
        await expect(prisma.event.findUniqueOrThrow({ where: { id: event.id } })).resolves.toMatchObject({ eventGroupId: null, groupRole: null });
      }
    });

    it("refuses to delete a group whose events have registrations", async () => {
      const group = await newGroup();
      const event = await createEvent();
      expect((await addEventToGroup(ctx(), group.id, event.id, "MAIN_ENTRY")).ok).toBe(true);
      await insertGuest(event);
      const result = await deleteEventGroup(ctx(), group.id);
      expect(result.ok).toBe(false);
      await expect(prisma.eventGroup.findUnique({ where: { id: group.id } })).resolves.not.toBeNull();
      await expect(prisma.event.findUniqueOrThrow({ where: { id: event.id } })).resolves.toMatchObject({ eventGroupId: group.id, groupRole: EventGroupRole.MAIN_ENTRY });
    });
  });

  describe("events in a group", () => {
    it("accepts public, link-only and crew-only events and orders main entry first", async () => {
      const group = await newGroup();
      const publicEvent = await createEvent();
      const linkOnly = await createEvent({ privacyType: EventPrivacyType.HIDDEN_LINK });
      const crewOnly = await createEvent();
      const crew = await addCrewMemberAsOrganiser({ organisationId, eventId: crewOnly.id, actorUserId: organiserId }, { name: "Crew Person", email: email("crew") });
      expect(crew.ok).toBe(true);
      const draft = await createEvent({ status: EventStatus.DRAFT });
      expect(await addEventToGroup(ctx(), group.id, publicEvent.id, "ACTIVITY")).toEqual({ ok: true, data: undefined });
      expect((await addEventToGroup(ctx(), group.id, linkOnly.id, "ACTIVITY")).ok).toBe(true);
      expect((await addEventToGroup(ctx(), group.id, crewOnly.id, "MAIN_ENTRY")).ok).toBe(true);
      expect((await addEventToGroup(ctx(), group.id, draft.id, "ACTIVITY")).ok).toBe(true);
      const detail = await getEventGroupForOrganiser(organisationId, group.id);
      expect(detail?.events.map((event) => event.id)[0]).toBe(crewOnly.id);
      expect(detail?.events).toHaveLength(4);
      expect(detail?.events.find((event) => event.id === crewOnly.id)?.registrations).toBe(0);
    });

    it("refuses an invalid role", async () => {
      const group = await newGroup();
      const event = await createEvent();
      expect((await addEventToGroup(ctx(), group.id, event.id, "SPEAKER")).ok).toBe(false);
      await expect(prisma.event.findUniqueOrThrow({ where: { id: event.id } })).resolves.toMatchObject({ eventGroupId: null });
    });

    it("refuses each kind of ineligible event with a reason", async () => {
      const group = await newGroup();
      const other = await newGroup();
      const inOther = await createEvent();
      expect((await addEventToGroup(ctx(), other.id, inOther.id, "ACTIVITY")).ok).toBe(true);
      const registered = await createEvent();
      await insertGuest(registered);
      const withQuestions = await createEvent();
      await prisma.eventRegistrationForm.create({ data: { eventId: withQuestions.id, fields: { create: { key: "diet", label: "Diet", type: "TEXT" } } } });
      const cases: Array<[Event, RegExp]> = [
        [await createEvent({ registrationMode: RegistrationMode.TEAM }), /team registration/],
        [await createEvent({ privacyType: EventPrivacyType.INVITE_ONLY }), /invite-only/],
        [await createEvent({ privacyType: EventPrivacyType.APPROVAL_REQUIRED }), /approval/],
        [await createEvent({ status: EventStatus.CANCELLED }), /cancelled/],
        [await createEvent({ ended: true }), /ended/],
        [inOther, /already in an event group/],
        [registered, /registered/],
        [withQuestions, /own registration questions/],
      ];
      for (const [event, reason] of cases) {
        const result = await addEventToGroup(ctx(), group.id, event.id, "ACTIVITY");
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error).toMatch(reason);
      }
      await expect(prisma.event.count({ where: { eventGroupId: group.id } })).resolves.toBe(0);
      await expect(prisma.event.findUniqueOrThrow({ where: { id: inOther.id } })).resolves.toMatchObject({ eventGroupId: other.id });
    });

    it("lists candidates with reasons, leaving out grouped, cancelled and past events", async () => {
      const group = await newGroup();
      const free = await createEvent();
      const team = await createEvent({ registrationMode: RegistrationMode.TEAM });
      const grouped = await createEvent();
      const cancelled = await createEvent({ status: EventStatus.CANCELLED });
      const past = await createEvent({ ended: true });
      await addEventToGroup(ctx(), group.id, grouped.id, "ACTIVITY");
      const candidates = await listGroupCandidates(organisationId);
      const byId = new Map(candidates.map((row) => [row.id, row]));
      expect(byId.get(free.id)?.reason).toBeNull();
      expect(byId.get(team.id)?.reason).toMatch(/team/);
      for (const hidden of [grouped, cancelled, past]) expect(byId.has(hidden.id)).toBe(false);
    });

    it("changes an event's role", async () => {
      const group = await newGroup();
      const event = await createEvent();
      await addEventToGroup(ctx(), group.id, event.id, "ACTIVITY");
      expect(await setEventGroupRole(ctx(), group.id, event.id, "MAIN_ENTRY")).toEqual({ ok: true, data: undefined });
      await expect(prisma.event.findUniqueOrThrow({ where: { id: event.id } })).resolves.toMatchObject({ groupRole: EventGroupRole.MAIN_ENTRY });
      expect((await setEventGroupRole(ctx(), group.id, event.id, "NOPE")).ok).toBe(false);
      const outside = await createEvent();
      expect((await setEventGroupRole(ctx(), group.id, outside.id, "ACTIVITY")).ok).toBe(false);
      await expect(prisma.event.findUniqueOrThrow({ where: { id: outside.id } })).resolves.toMatchObject({ groupRole: null });
    });

    it("removes an event, but not once it has registrations", async () => {
      const group = await newGroup();
      const [empty, busy] = [await createEvent(), await createEvent()];
      await addEventToGroup(ctx(), group.id, empty.id, "ACTIVITY");
      await addEventToGroup(ctx(), group.id, busy.id, "ACTIVITY");
      expect(await removeEventFromGroup(ctx(), group.id, empty.id)).toEqual({ ok: true, data: undefined });
      await expect(prisma.event.findUniqueOrThrow({ where: { id: empty.id } })).resolves.toMatchObject({ eventGroupId: null, groupRole: null });
      await insertGuest(busy);
      const refused = await removeEventFromGroup(ctx(), group.id, busy.id);
      expect(refused.ok).toBe(false);
      await expect(prisma.event.findUniqueOrThrow({ where: { id: busy.id } })).resolves.toMatchObject({ eventGroupId: group.id });
      expect((await removeEventFromGroup(ctx(), group.id, empty.id)).ok).toBe(false);
    });
  });

  describe("tenant isolation", () => {
    it("treats another organisation's group, events and questions as unknown", async () => {
      const group = await newGroup({ title: "Private" });
      const member = await createEvent();
      const loose = await createEvent();
      await addEventToGroup(ctx(), group.id, member.id, "ACTIVITY");
      const fieldId = await addField(group.id, { label: "Phone", type: "PHONE" });

      expect((await updateEventGroup(otherCtx(), group.id, groupInput({ title: "Hijacked" }))).ok).toBe(false);
      expect((await deleteEventGroup(otherCtx(), group.id)).ok).toBe(false);
      expect((await addEventToGroup(otherCtx(), group.id, loose.id, "ACTIVITY")).ok).toBe(false);
      expect((await setEventGroupRole(otherCtx(), group.id, member.id, "MAIN_ENTRY")).ok).toBe(false);
      expect((await removeEventFromGroup(otherCtx(), group.id, member.id)).ok).toBe(false);
      expect((await upsertGroupField(otherCtx(), group.id, { label: "Injected", type: "TEXT", required: false })).ok).toBe(false);
      expect((await upsertGroupField(otherCtx(), group.id, { fieldId, label: "Changed", type: "TEXT", required: false })).ok).toBe(false);
      expect((await deleteGroupField(otherCtx(), group.id, fieldId)).ok).toBe(false);
      expect((await reorderGroupFields(otherCtx(), group.id, [fieldId])).ok).toBe(false);

      await expect(getEventGroupForOrganiser(otherOrganisationId, group.id)).resolves.toBeNull();
      expect((await listEventGroups(otherOrganisationId)).some((row) => row.id === group.id)).toBe(false);
      expect((await listGroupCandidates(otherOrganisationId)).some((row) => row.id === loose.id)).toBe(false);

      await expect(prisma.eventGroup.findUniqueOrThrow({ where: { id: group.id } })).resolves.toMatchObject({ title: "Private" });
      await expect(prisma.event.findUniqueOrThrow({ where: { id: member.id } })).resolves.toMatchObject({ eventGroupId: group.id, groupRole: EventGroupRole.ACTIVITY });
      await expect(prisma.event.findUniqueOrThrow({ where: { id: loose.id } })).resolves.toMatchObject({ eventGroupId: null });
      await expect(prisma.eventGroupField.findMany({ where: { groupId: group.id } })).resolves.toEqual([expect.objectContaining({ id: fieldId, label: "Phone" })]);
    });

    it("refuses another organisation's event and another organisation's field in your group", async () => {
      const group = await newGroup();
      const foreignEvent = await createEvent({ organisationId: otherOrganisationId });
      expect((await addEventToGroup(ctx(), group.id, foreignEvent.id, "ACTIVITY")).ok).toBe(false);
      await expect(prisma.event.findUniqueOrThrow({ where: { id: foreignEvent.id } })).resolves.toMatchObject({ eventGroupId: null });

      const foreignGroup = await newGroup({}, otherCtx());
      const foreignField = await upsertGroupField(otherCtx(), foreignGroup.id, { label: "Theirs", type: "TEXT", required: false });
      if (!foreignField.ok) throw new Error(foreignField.error);
      expect((await upsertGroupField(ctx(), group.id, { fieldId: foreignField.data.fieldId, label: "Mine", type: "TEXT", required: false })).ok).toBe(false);
      expect((await deleteGroupField(ctx(), group.id, foreignField.data.fieldId)).ok).toBe(false);
      await expect(prisma.eventGroupField.findUniqueOrThrow({ where: { id: foreignField.data.fieldId } })).resolves.toMatchObject({ label: "Theirs" });
      expect((await listEventGroups(organisationId)).some((row) => row.id === foreignGroup.id)).toBe(false);
    });
  });

  describe("group questions", () => {
    it("creates, updates, deletes and reorders questions", async () => {
      const group = await newGroup();
      const phone = await addField(group.id, { label: "Phone number", type: "PHONE", required: true, placeholder: "+1 555" });
      const age = await addField(group.id, { label: "Age group", type: "RADIO", options: ["Under 12", "12-17", "Adult"], askPer: "PERSON" });
      const where = await addField(group.id, { label: "How did you hear?", type: "TEXT", askPer: GroupQuestionScope.BOOKING });
      const rows = await prisma.eventGroupField.findMany({ where: { groupId: group.id }, orderBy: { sortOrder: "asc" } });
      expect(rows.map((row) => [row.key, row.askPer, row.sortOrder])).toEqual([
        ["phone_number", "PERSON", 1],
        ["age_group", "PERSON", 2],
        ["how_did_you_hear", "BOOKING", 3],
      ]);
      expect(rows[0]).toMatchObject({ required: true, placeholder: "+1 555", options: [] });

      expect((await upsertGroupField(ctx(), group.id, { fieldId: phone, label: "Contact phone", type: "PHONE", required: false, key: "something_else" })).ok).toBe(true);
      await expect(prisma.eventGroupField.findUniqueOrThrow({ where: { id: phone } })).resolves.toMatchObject({ key: "phone_number", label: "Contact phone", required: false });

      expect(await reorderGroupFields(ctx(), group.id, [where, age, phone])).toEqual({ ok: true, data: undefined });
      const reordered = await getEventGroupForOrganiser(organisationId, group.id);
      expect(reordered?.fields.map((field) => field.id)).toEqual([where, age, phone]);
      expect(reordered?.fields[1]?.options).toEqual(["Under 12", "12-17", "Adult"]);

      expect((await reorderGroupFields(ctx(), group.id, [where, age])).ok).toBe(false);
      expect((await reorderGroupFields(ctx(), group.id, [where, age, "missing"])).ok).toBe(false);
      expect((await reorderGroupFields(ctx(), group.id, [where, where, age])).ok).toBe(false);

      expect(await deleteGroupField(ctx(), group.id, where)).toEqual({ ok: true, data: undefined });
      expect((await deleteGroupField(ctx(), group.id, where)).ok).toBe(false);
      await expect(prisma.eventGroupField.count({ where: { groupId: group.id } })).resolves.toBe(2);
    });

    it("keeps \"Also ask children\" on each-person questions only, off unless ticked", async () => {
      const group = await newGroup();
      const plain = await addField(group.id, { label: "Which best describes you?", type: "RADIO", options: ["Student", "Professional"], askPer: "PERSON" });
      const kids = await addField(group.id, { label: "Allergies", type: "TEXT", askPer: "PERSON", settings: { askChildren: true, maxLength: 80 } });
      const once = await addField(group.id, { label: "Where did you hear?", type: "TEXT", askPer: "BOOKING", settings: { askChildren: true } });
      const stored = new Map((await prisma.eventGroupField.findMany({ where: { groupId: group.id } })).map((row) => [row.id, row.settings]));
      expect(stored.get(plain)).toEqual({});
      expect(stored.get(kids)).toEqual({ askChildren: true, maxLength: 80 });
      expect(stored.get(once)).toEqual({});
      const detail = await getEventGroupForOrganiser(organisationId, group.id);
      expect(detail?.fields.find((field) => field.id === kids)?.settings).toEqual({ maxLength: 80, askChildren: true });
      // Switching to "once per booking" drops it.
      expect((await upsertGroupField(ctx(), group.id, { fieldId: kids, label: "Allergies", type: "TEXT", required: false, askPer: "BOOKING", settings: { askChildren: true } })).ok).toBe(true);
      await expect(prisma.eventGroupField.findUniqueOrThrow({ where: { id: kids } })).resolves.toMatchObject({ settings: {} });
    });

    it("needs choices for choice questions", async () => {
      const group = await newGroup();
      for (const type of ["SELECT", "RADIO", "MULTI_SELECT"]) {
        expect(await upsertGroupField(ctx(), group.id, { label: `Pick ${type}`, type, required: false })).toEqual({ ok: false, error: "Add at least one choice." });
      }
      await expect(prisma.eventGroupField.count({ where: { groupId: group.id } })).resolves.toBe(0);
    });

    it("checks show-only-if rules against earlier trigger questions", async () => {
      const group = await newGroup();
      const minor = await addField(group.id, { label: "Under 18?", type: "CHECKBOX" });
      const notes = await addField(group.id, { label: "Notes", type: "TEXT" });
      const guardian = await upsertGroupField(ctx(), group.id, { label: "Guardian name", type: "TEXT", required: false, settings: { showIf: { fieldKey: "under_18", values: ["Yes", "Maybe"] } } });
      expect(guardian.ok).toBe(true);
      if (guardian.ok) {
        await expect(prisma.eventGroupField.findUniqueOrThrow({ where: { id: guardian.data.fieldId } })).resolves.toMatchObject({ settings: { showIf: { fieldKey: "under_18", values: ["Yes"] } } });
      }
      // A non-trigger question, a later question, and no valid answer are all refused.
      expect((await upsertGroupField(ctx(), group.id, { label: "Bad", type: "TEXT", required: false, settings: { showIf: { fieldKey: "notes", values: ["x"] } } })).ok).toBe(false);
      expect((await upsertGroupField(ctx(), group.id, { fieldId: minor, label: "Under 18?", type: "CHECKBOX", required: false, settings: { showIf: { fieldKey: "notes", values: ["Yes"] } } })).ok).toBe(false);
      const later = await addField(group.id, { label: "Shirt", type: "SELECT", options: ["S", "M"] });
      expect((await upsertGroupField(ctx(), group.id, { fieldId: notes, label: "Notes", type: "TEXT", required: false, settings: { showIf: { fieldKey: "shirt", values: ["S"] } } })).ok).toBe(false);
      expect(later).toBeTruthy();
      expect((await upsertGroupField(ctx(), group.id, { label: "Bad", type: "TEXT", required: false, settings: { showIf: { fieldKey: "under_18", values: ["Maybe"] } } })).ok).toBe(false);
    });
  });

  describe("guards on grouped events", () => {
    it("refuses public and manual registrations", async () => {
      const group = await newGroup();
      const event = await createEvent();
      await addEventToGroup(ctx(), group.id, event.id, "ACTIVITY");
      const fresh = await prisma.event.findUniqueOrThrow({ where: { id: event.id } });
      expect(await register(fresh)).toEqual({ ok: false, error: GROUPED_EVENT_REGISTRATION, code: "PASS_REQUIRED" });
      expect(await submitManualGuestRsvpCore({ organisationSlug: orgSlug, eventId: event.id, guestEmail: email("manual"), name: "Manual Person" }, { organisationId })).toEqual({ ok: false, error: GROUPED_EVENT_REGISTRATION, code: "PASS_REQUIRED" });
      await expect(prisma.rSVP.count({ where: { eventId: event.id } })).resolves.toBe(0);
    });

    it("still registers people for events outside a group", async () => {
      const event = await createEvent();
      const result = await register(event);
      expect(result.ok).toBe(true);
    });

    it("refuses the event's own registration questions", async () => {
      identity.id = organiserId;
      const group = await newGroup();
      const grouped = await createEvent();
      const loose = await createEvent();
      await addEventToGroup(ctx(), group.id, grouped.id, "ACTIVITY");
      const refused = await upsertEventRegistrationField({ organisationSlug: orgSlug, eventId: grouped.id, label: "Diet", type: "TEXT", required: false });
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.error).toMatch(/event group/);
      await expect(prisma.eventRegistrationForm.count({ where: { eventId: grouped.id } })).resolves.toBe(0);
      expect((await upsertEventRegistrationField({ organisationSlug: orgSlug, eventId: loose.id, label: "Diet", type: "TEXT", required: false })).ok).toBe(true);
    });

    it("keeps a grouped event individual, public or link-only", async () => {
      identity.id = organiserId;
      const group = await newGroup();
      const grouped = await createEvent();
      const loose = await createEvent();
      await addEventToGroup(ctx(), group.id, grouped.id, "ACTIVITY");
      for (const change of [
        { registrationMode: "TEAM", teamMaxSize: 4 },
        { privacyType: "INVITE_ONLY" },
        { privacyType: "APPROVAL_REQUIRED" },
      ]) {
        const result = await updateEvent(eventUpdateInput(grouped, change));
        expect(result.ok, JSON.stringify(change)).toBe(false);
        if (!result.ok) expect(result.error).toMatch(/event group/);
      }
      await expect(prisma.event.findUniqueOrThrow({ where: { id: grouped.id } })).resolves.toMatchObject({ registrationMode: RegistrationMode.INDIVIDUAL, privacyType: EventPrivacyType.PUBLIC });
      expect(await updateEvent(eventUpdateInput(grouped, { privacyType: "HIDDEN_LINK", title: "Renamed" }))).toEqual({ ok: true });
      await expect(prisma.event.findUniqueOrThrow({ where: { id: grouped.id } })).resolves.toMatchObject({ privacyType: EventPrivacyType.HIDDEN_LINK, title: "Renamed", eventGroupId: group.id });
      expect(await updateEvent(eventUpdateInput(loose, { privacyType: "INVITE_ONLY" }))).toEqual({ ok: true });
    });

    it("refuses to restore a registration once the event joined a group", async () => {
      const event = await createEvent();
      const guest = await insertGuest(event, "undo");
      const deleted = await deleteRsvpForUser(organiserId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: guest.id });
      if (!deleted.ok || !deleted.data) throw new Error(`delete failed: ${deleted.ok ? "no data" : deleted.error}`);
      const group = await newGroup();
      expect((await addEventToGroup(ctx(), group.id, event.id, "ACTIVITY")).ok).toBe(true);
      const restored = await restoreRsvpForUser(organiserId, { organisationSlug: orgSlug, undoId: deleted.data.undoId });
      expect(restored.ok).toBe(false);
      if (!restored.ok) expect(restored.error).toMatch(/event group/);
      await expect(prisma.rSVP.count({ where: { eventId: event.id } })).resolves.toBe(0);
    });

    it("never ends up grouped with registrations when joining races sign-ups", async () => {
      for (let round = 0; round < 5; round += 1) {
        const group = await newGroup();
        const event = await createEvent({ capacity: 10 });
        const results = await Promise.all([
          register(event, "race"),
          register(event, "race"),
          addEventToGroup(ctx(), group.id, event.id, "ACTIVITY"),
          register(event, "race"),
          register(event, "race"),
        ]);
        const stored = await prisma.event.findUniqueOrThrow({ where: { id: event.id } });
        const registrations = await prisma.rSVP.count({ where: { eventId: event.id, isCrew: false } });
        if (stored.eventGroupId) {
          expect(registrations).toBe(0);
          expect(results[2]).toEqual({ ok: true, data: undefined });
        } else {
          expect(registrations).toBeGreaterThan(0);
          expect(results[2].ok).toBe(false);
        }
        expect(registrations).toBe(results.filter((result, index) => index !== 2 && result.ok).length);
      }
    });
  });
});
