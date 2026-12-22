import { randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, GroupQuestionScope, MembershipRole, RegistrationFieldType, type Event, type EventGroup } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/*
 * Event-group passes, review fixes (docs/EVENT_GROUPS.md): lock order between
 * bookings and the organiser's group actions, "show only if" rules across
 * question scopes, the main-entry rule on cancel, the manage-link resend
 * gate, and the absolute group link in PASS_REQUIRED.
 */

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";
import { submitRsvpCore } from "@/lib/rsvpCore";
import { flushWebhookEmits } from "@/lib/webhooks/emit";
import { addEventToGroup, deleteEventGroup, removeEventFromGroup, upsertGroupField, type OrganiserGroupContext } from "@/lib/core/eventGroups";
import { MANAGE_LINK_RESEND_MS, bookGroupPasses, cancelEventWithManageToken } from "@/lib/core/groupPasses";

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `pass-fixes-${suffix}`;
const startedAt = new Date();
let organisationId = "";
let organiserId = "";
let sequence = 0;

const ctx = (): OrganiserGroupContext => ({ organisationId, actorUserId: organiserId });

function email(label: string) {
  sequence += 1;
  return `${label}-${sequence}-${suffix}@example.test`;
}

async function makeGroup(options: { activitiesNeedMainEntry?: boolean } = {}) {
  sequence += 1;
  return prisma.eventGroup.create({
    data: {
      organisationId,
      title: `Family science day ${sequence}`,
      slug: `family-science-${sequence}`,
      startDateTime: new Date("2035-04-01T00:00:00.000Z"),
      endDateTime: new Date("2035-04-05T00:00:00.000Z"),
      timezone: "UTC",
      isPublished: true,
      activitiesNeedMainEntry: options.activitiesNeedMainEntry ?? false,
    },
  });
}

async function makeEvent(group: EventGroup | null, options: { role?: EventGroupRole | null; start?: string; end?: string } = {}): Promise<Event> {
  sequence += 1;
  const role = options.role === undefined ? EventGroupRole.ACTIVITY : options.role;
  return prisma.event.create({
    data: {
      organisationId,
      title: `Session ${sequence}`,
      slug: `fix-session-${suffix}-${sequence}`,
      startDateTime: new Date(options.start ?? "2035-04-02T10:00:00.000Z"),
      endDateTime: new Date(options.end ?? "2035-04-02T12:00:00.000Z"),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      eventGroupId: group && role ? group.id : null,
      groupRole: group && role ? role : null,
      page: { create: { isPublished: true } },
    },
  });
}

function bookingInput(group: EventGroup, eventIds: string[], extra: { contactEmail?: string; bookingAnswers?: Record<string, unknown>; answers?: Record<string, unknown> } = {}) {
  return {
    orgSlug,
    groupSlug: group.slug,
    contactName: "Riya Contact",
    contactEmail: extra.contactEmail ?? email("contact"),
    bookingAnswers: extra.bookingAnswers ?? {},
    people: [{ name: "Riya Contact", eventIds, answers: extra.answers ?? {} }],
  };
}

async function latestManageToken(bookingId: string) {
  const rows = await prisma.outboxMessage.findMany({ where: { kind: "group-booking", createdAt: { gte: startedAt } }, orderBy: { createdAt: "asc" } });
  const payloads = rows.map((row) => row.payload as { bookingId: string; manageToken: string; reason: string }).filter((payload) => payload.bookingId === bookingId);
  return payloads;
}

function isDeadlock(reason: unknown) {
  const text = reason instanceof Error ? `${reason.message} ${(reason as { code?: string }).code ?? ""} ${JSON.stringify((reason as { meta?: unknown }).meta ?? {})}` : String(reason);
  return /deadlock|40P01/i.test(text);
}

describe.sequential("event-group passes: review fixes", () => {
  beforeAll(async () => {
    const org = await prisma.organisation.create({ data: { name: `Pass fixes ${suffix}`, slug: orgSlug } });
    organisationId = org.id;
    const user = await prisma.user.create({ data: { name: "Fixes organiser", email: `fixes-organiser-${suffix}@example.test`, emailVerified: new Date() } });
    organiserId = user.id;
    await prisma.membership.create({ data: { userId: organiserId, organisationId, role: MembershipRole.ADMIN } });
  });

  afterAll(async () => {
    await flushWebhookEmits();
    await prisma.event.updateMany({ where: { organisationId }, data: { eventGroupId: null, groupRole: null } }).catch(() => undefined);
    if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
    if (organiserId) await prisma.user.deleteMany({ where: { id: organiserId } });
    await prisma.outboxMessage.deleteMany({ where: { createdAt: { gte: startedAt } } });
    await prisma.$disconnect();
  });

  it("never deadlocks bookings against adding, removing events or deleting the group", async () => {
    for (let round = 0; round < 5; round += 1) {
      const group = await makeGroup();
      const target = await makeEvent(group);
      const removable = await makeEvent(group);
      const addable = await makeEvent(null, { role: null });
      const results = await Promise.allSettled([
        ...Array.from({ length: 6 }, () => bookGroupPasses(bookingInput(group, [target.id]), { userId: null })),
        removeEventFromGroup(ctx(), group.id, removable.id),
        addEventToGroup(ctx(), group.id, addable.id, EventGroupRole.ACTIVITY),
        deleteEventGroup(ctx(), group.id),
      ]);
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
      expect(failures.filter((failure) => isDeadlock(failure.reason))).toEqual([]);
      expect(failures).toEqual([]);
      // Consistent outcome: either the group survived with its bookings, or it was deleted before any booking.
      const stillThere = await prisma.eventGroup.findUnique({ where: { id: group.id }, select: { id: true } });
      const registrations = await prisma.rSVP.count({ where: { eventId: target.id, passId: { not: null } } });
      if (stillThere) {
        expect(await prisma.passBooking.count({ where: { eventGroupId: group.id } })).toBe(registrations);
      } else {
        expect(registrations).toBe(0);
      }
    }
  });

  it("refuses a show-only-if rule on a question asked of different people", async () => {
    const group = await makeGroup();
    const trigger = await upsertGroupField(ctx(), group.id, { label: "Bringing a vehicle?", type: RegistrationFieldType.CHECKBOX, required: false, askPer: GroupQuestionScope.BOOKING });
    if (!trigger.ok) throw new Error(trigger.error);
    const triggerKey = (await prisma.eventGroupField.findUniqueOrThrow({ where: { id: trigger.data.fieldId } })).key;
    const crossScope = await upsertGroupField(ctx(), group.id, { label: "Licence plate", type: RegistrationFieldType.TEXT, required: true, askPer: GroupQuestionScope.PERSON, settings: { showIf: { fieldKey: triggerKey, values: ["Yes"] } } });
    expect(crossScope).toMatchObject({ ok: false, error: expect.stringContaining("same people") });
    const sameScope = await upsertGroupField(ctx(), group.id, { label: "Licence plate", type: RegistrationFieldType.TEXT, required: true, askPer: GroupQuestionScope.BOOKING, settings: { showIf: { fieldKey: triggerKey, values: ["Yes"] } } });
    expect(sameScope).toMatchObject({ ok: true });
    // The trigger can't move to another scope while a question depends on it.
    const moved = await upsertGroupField(ctx(), group.id, { fieldId: trigger.data.fieldId, label: "Bringing a vehicle?", type: RegistrationFieldType.CHECKBOX, required: false, askPer: GroupQuestionScope.PERSON });
    expect(moved).toMatchObject({ ok: false, error: expect.stringContaining("Licence plate") });
    await expect(prisma.eventGroupField.findUniqueOrThrow({ where: { id: trigger.data.fieldId } })).resolves.toMatchObject({ askPer: GroupQuestionScope.BOOKING });
  });

  it("still registers when stored questions already have a cross-scope rule", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group);
    await prisma.eventGroupField.create({ data: { groupId: group.id, key: "with_family", label: "Coming with family?", type: RegistrationFieldType.RADIO, options: ["Yes", "No"], askPer: GroupQuestionScope.BOOKING, sortOrder: 1 } });
    await prisma.eventGroupField.create({ data: { groupId: group.id, key: "family_size", label: "Family size", type: RegistrationFieldType.NUMBER, required: true, askPer: GroupQuestionScope.PERSON, sortOrder: 2, settings: { showIf: { fieldKey: "with_family", values: ["Yes"] } } } });
    // Hidden by the booking answer: no "required" refusal.
    await expect(bookGroupPasses(bookingInput(group, [event.id], { bookingAnswers: { with_family: "No" } }), { userId: null })).resolves.toMatchObject({ ok: true, data: { kind: "created" } });
    // Shown by the booking answer: now required.
    await expect(bookGroupPasses(bookingInput(group, [event.id], { bookingAnswers: { with_family: "Yes" } }), { userId: null })).resolves.toMatchObject({ ok: false, error: expect.stringContaining("required") });
    const ok = await bookGroupPasses(bookingInput(group, [event.id], { bookingAnswers: { with_family: "Yes" }, answers: { family_size: 3 } }), { userId: null });
    expect(ok).toMatchObject({ ok: true, data: { kind: "created" } });
  });

  it("refuses cancelling the only main entry for a day that still has an activity", async () => {
    const group = await makeGroup({ activitiesNeedMainEntry: true });
    const main = await makeEvent(group, { role: EventGroupRole.MAIN_ENTRY, start: "2035-04-02T08:00:00.000Z", end: "2035-04-02T18:00:00.000Z" });
    const activity = await makeEvent(group, { role: EventGroupRole.ACTIVITY, start: "2035-04-02T10:00:00.000Z", end: "2035-04-02T11:00:00.000Z" });
    const contactEmail = email("main");
    const booked = await bookGroupPasses(bookingInput(group, [main.id, activity.id], { contactEmail }), { userId: null });
    expect(booked).toMatchObject({ ok: true, data: { kind: "created" } });
    const stored = await prisma.passBooking.findUniqueOrThrow({ where: { eventGroupId_contactEmail: { eventGroupId: group.id, contactEmail } }, include: { passes: true } });
    const token = (await latestManageToken(stored.id)).at(-1)!.manageToken;
    const passId = stored.passes[0]!.id;
    await expect(cancelEventWithManageToken(token, { passId, eventId: main.id })).resolves.toMatchObject({ ok: false, error: expect.stringContaining(activity.title) });
    await expect(cancelEventWithManageToken(token, { passId, eventId: activity.id })).resolves.toMatchObject({ ok: true });
    await expect(cancelEventWithManageToken(token, { passId, eventId: main.id })).resolves.toMatchObject({ ok: true });
  });

  it("re-sends the manage link to an existing booking only when the gate allows it", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group);
    const contactEmail = email("repeat");
    await bookGroupPasses(bookingInput(group, [event.id], { contactEmail }), { userId: null });
    const stored = await prisma.passBooking.findUniqueOrThrow({ where: { eventGroupId_contactEmail: { eventGroupId: group.id, contactEmail } } });
    const age = () => prisma.$executeRaw`UPDATE "PassBooking" SET "updatedAt" = ${sqlUtcTimestamp(new Date(Date.now() - MANAGE_LINK_RESEND_MS - 60_000))} WHERE "id" = ${stored.id}`;
    await age();
    const refused = await bookGroupPasses(bookingInput(group, [event.id], { contactEmail }), { userId: null, allowManageLinkEmail: async () => false });
    expect(refused).toEqual({ ok: true, data: { kind: "existing", linkSent: false } });
    expect((await latestManageToken(stored.id)).filter((payload) => payload.reason === "existing")).toHaveLength(0);
    const allowed = await bookGroupPasses(bookingInput(group, [event.id], { contactEmail }), { userId: null, allowManageLinkEmail: async () => true });
    expect(allowed).toEqual({ ok: true, data: { kind: "existing", linkSent: true } });
    expect((await latestManageToken(stored.id)).filter((payload) => payload.reason === "existing")).toHaveLength(1);
    // Within the hour, a further allowed request still sends nothing, and says so.
    await expect(bookGroupPasses(bookingInput(group, [event.id], { contactEmail }), { userId: null, allowManageLinkEmail: async () => true })).resolves.toEqual({ ok: true, data: { kind: "existing", linkSent: false } });
    expect((await latestManageToken(stored.id)).filter((payload) => payload.reason === "existing")).toHaveLength(1);
    expect(MANAGE_LINK_RESEND_MS).toBe(60 * 60_000);
  });

  it("links the group page absolutely in PASS_REQUIRED when the public address is set", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group);
    const previous = process.env.NEXT_PUBLIC_BASE_URL;
    process.env.NEXT_PUBLIC_BASE_URL = "https://events.example.test/";
    try {
      const result = await submitRsvpCore({ orgSlug, eventSlug: event.slug, guestEmail: email("direct"), name: "Direct Person", answers: {} }, { userId: null });
      expect(result).toMatchObject({ ok: false, code: "PASS_REQUIRED", error: expect.stringContaining(`https://events.example.test/${orgSlug}/g/${group.slug}`) });
    } finally {
      if (previous === undefined) delete process.env.NEXT_PUBLIC_BASE_URL;
      else process.env.NEXT_PUBLIC_BASE_URL = previous;
    }
  });
});
