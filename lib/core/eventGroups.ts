import "server-only";
import { EventGroupRole, EventPrivacyType, EventStatus, GroupQuestionScope, Prisma, RegistrationFieldType } from "@prisma/client";
import { guestRegistration } from "@/lib/registrationKinds";
import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/audit";
import { slugifyTitle, withSlugSuffix } from "@/lib/slug";
import { isOrganisationUploadUrl } from "@/lib/uploadUrl";
import { releaseUploads } from "@/lib/uploadCleanup";
import { isRegistrationClosed } from "@/lib/registrationCutoff";
import { eventGroupInputSchema } from "@/lib/validators";
import { fieldSettingsSchema, fieldTypeMeta, generateFieldKey, parseFieldSettings, resolveShowIfRule, settingsForType, type FieldSettings } from "@/lib/registrationFields";
import { asksChildren } from "@/lib/childRegistration";
import { MAX_EVENTS_PER_GROUP, MAX_GROUP_QUESTIONS, groupIneligibility } from "@/lib/eventGroupRules";
import { CUSTOM_ROLE_GRANT_SELECT, hasOrgPermission } from "@/lib/permissionCatalogue";

/**
 * An event leaving a group goes back to the default walk-in settings: a
 * group's pass walk-ins don't carry over, and walk-ins outside a group are
 * set up again on purpose (docs/FEATURES.md, "On-the-spot registration").
 */
const WALK_IN_DEFAULTS = { entryMode: "REGISTRATION_ONLY", walkInPlaces: null, stationCanAdmitWalkIns: false, stationCanOverrideCapacity: false } as const;

/**
 * Joining or leaving a group starts the event's walk-in settings afresh
 * (`WALK_IN_DEFAULTS`; docs/DECISIONS.md, 2026-12-25): walk-ins in a group
 * and outside one are different features, so neither carries over. This
 * deletes any door registration link (only made outside a group), so an old
 * QR never works again when walk-ins are turned back on later.
 */
async function dropDoorLinksTx(tx: Prisma.TransactionClient, eventIds: string[]) {
  if (eventIds.length === 0) return;
  await tx.eventDoorRegistration.deleteMany({ where: { eventId: { in: eventIds } } });
}

/**
 * Event groups (docs/EVENT_GROUPS.md): organiser-side management of a set of
 * one-off events that share one registration. Every function takes an
 * `OrganiserGroupContext` whose caller has already checked OWNER/ADMIN on the
 * organisation; every query is scoped by that organisation id, so an id from
 * another tenant behaves exactly like an unknown one.
 *
 * Locking: membership changes lock the EventGroup row, then the Event row(s)
 * in id order. updateEvent, reserveRsvp and the event question builder lock
 * the same Event row, so an event can never gain registrations, questions or
 * an incompatible privacy/team setting while it is joining a group.
 */

export type OrganiserGroupContext = { organisationId: string; actorUserId: string };
export type GroupResult<T = undefined> = { ok: true; data: T } | { ok: false; error: string; fieldErrors?: Record<string, string>; reauthRequired?: boolean };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });
const NOT_FOUND = "Event group not found.";
export const LIVE_GROUP_AUDIENCE_ERROR = "Only people who can publish events can add a live link-only event to a published group, because the group page would list it.";
const CROSS_SCOPE_RULE = "A question can only show for answers to a question asked of the same people: each person, or once per booking.";
const EVENT_NOT_FOUND = "Event not found.";

/** Thrown inside a transaction to abort with a message that is safe to show. */
class GroupRefusal extends Error {}

function fieldErrorsFrom(error: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = issue.path.join(".") || "form";
    if (!out[key]) out[key] = issue.message;
  }
  return out;
}

async function lockGroup(tx: Prisma.TransactionClient, ctx: OrganiserGroupContext, groupId: string) {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "EventGroup" WHERE "id" = ${groupId} AND "organisationId" = ${ctx.organisationId} FOR UPDATE
  `;
  if (rows.length === 0) throw new GroupRefusal(NOT_FOUND);
}

async function audit(ctx: OrganiserGroupContext, action: string, targetType: string, targetId: string, metadata?: Record<string, string | number | boolean | null>) {
  await recordAuditEvent({ action, actorUserId: ctx.actorUserId, organisationId: ctx.organisationId, targetType, targetId, metadata });
}

function toGroupData(input: z.infer<typeof eventGroupInputSchema>) {
  return {
    title: input.title,
    description: input.description,
    coverImageUrl: input.coverImageUrl || null,
    startDateTime: input.startDateTime,
    endDateTime: input.endDateTime,
    timezone: input.timezone,
    location: input.location,
    mapLinkUrl: input.mapLinkUrl || null,
    // Legacy "Me and others": undefined (the current form) leaves the stored value alone.
    maxPeoplePerBooking: input.maxPeoplePerBooking,
    allowChildren: input.allowChildren,
    maxChildrenPerRegistration: input.maxChildrenPerRegistration,
    collectMinorDetails: input.collectMinorDetails,
    minorAgeLimit: input.minorAgeLimit,
    activitiesNeedMainEntry: input.activitiesNeedMainEntry,
    // Undefined (an older form without the field) leaves the stored colour alone.
    accentColor: input.accentColor === undefined ? undefined : input.accentColor || null,
  };
}

function parseGroupInput(ctx: OrganiserGroupContext, input: unknown) {
  const parsed = eventGroupInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "Check the highlighted fields.", fieldErrors: fieldErrorsFrom(parsed.error) };
  if (parsed.data.coverImageUrl && !isOrganisationUploadUrl(parsed.data.coverImageUrl, ctx.organisationId, "event-covers")) {
    return { ok: false as const, error: "Choose an uploaded cover image." };
  }
  return { ok: true as const, data: parsed.data };
}

/* ---------- Groups ---------- */

export async function createEventGroup(ctx: OrganiserGroupContext, input: unknown): Promise<GroupResult<{ id: string; slug: string }>> {
  const parsed = parseGroupInput(ctx, input);
  if (!parsed.ok) return parsed;
  const base = slugifyTitle(parsed.data.title);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const slug = withSlugSuffix(base, attempt);
    try {
      const created = await prisma.eventGroup.create({
        data: { organisationId: ctx.organisationId, slug, ...toGroupData(parsed.data) },
        select: { id: true, slug: true },
      });
      await audit(ctx, "EVENT_GROUP_CREATED", "EventGroup", created.id);
      return { ok: true, data: created };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") continue;
      throw error;
    }
  }
  return fail("Could not generate a unique address for this group. Try a different title.");
}

export async function updateEventGroup(ctx: OrganiserGroupContext, groupId: string, input: unknown): Promise<GroupResult> {
  const parsed = parseGroupInput(ctx, input);
  if (!parsed.ok) return parsed;
  const previous = await prisma.eventGroup.findFirst({ where: { id: groupId, organisationId: ctx.organisationId }, select: { coverImageUrl: true } });
  const updated = await prisma.eventGroup.updateMany({
    where: { id: groupId, organisationId: ctx.organisationId },
    data: toGroupData(parsed.data),
  });
  if (updated.count !== 1) return fail(NOT_FOUND);
  // A replaced or removed cover stops being served (lib/uploadCleanup.ts).
  await releaseUploads([previous?.coverImageUrl], [parsed.data.coverImageUrl || null]);
  await audit(ctx, "EVENT_GROUP_UPDATED", "EventGroup", groupId, {
    allowChildren: parsed.data.allowChildren,
    maxChildrenPerRegistration: parsed.data.maxChildrenPerRegistration,
    collectMinorDetails: parsed.data.collectMinorDetails,
    minorAgeLimit: parsed.data.minorAgeLimit,
    activitiesNeedMainEntry: parsed.data.activitiesNeedMainEntry,
  });
  return { ok: true, data: undefined };
}

/**
 * Deletes a group and detaches its events, which keep everything else and
 * become ordinary events again. Refused while any member event has
 * registrations, because those were made through the group.
 */
export async function deleteEventGroup(ctx: OrganiserGroupContext, groupId: string): Promise<GroupResult<{ detached: number }>> {
  try {
    const detached = await prisma.$transaction(async (tx) => {
      await lockGroup(tx, ctx, groupId);
      const members = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "Event" WHERE "eventGroupId" = ${groupId} ORDER BY "id" FOR UPDATE
      `;
      if (members.length > 0) {
        const registered = await tx.rSVP.count({ where: { eventId: { in: members.map((row) => row.id) }, ...guestRegistration } });
        if (registered > 0) throw new GroupRefusal("People have registered for events in this group, so it can't be deleted.");
      }
      await dropDoorLinksTx(tx, members.map((row) => row.id));
      const result = await tx.event.updateMany({ where: { eventGroupId: groupId, organisationId: ctx.organisationId }, data: { eventGroupId: null, groupRole: null, ...WALK_IN_DEFAULTS } });
      await tx.eventGroup.delete({ where: { id: groupId } });
      return result.count;
    });
    await audit(ctx, "EVENT_GROUP_DELETED", "EventGroup", groupId, { detachedEvents: detached });
    return { ok: true, data: { detached } };
  } catch (error) {
    if (error instanceof GroupRefusal) return fail(error.message);
    throw error;
  }
}

/* ---------- Reads ---------- */

export type EventGroupSummary = {
  id: string;
  title: string;
  slug: string;
  startDateTime: string;
  endDateTime: string;
  timezone: string;
  isPublished: boolean;
  eventCount: number;
};

export async function listEventGroups(organisationId: string): Promise<EventGroupSummary[]> {
  const rows = await prisma.eventGroup.findMany({
    where: { organisationId },
    orderBy: [{ startDateTime: "desc" }, { id: "asc" }],
    take: 200,
    select: { id: true, title: true, slug: true, startDateTime: true, endDateTime: true, timezone: true, isPublished: true, _count: { select: { events: true } } },
  });
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    slug: row.slug,
    startDateTime: row.startDateTime.toISOString(),
    endDateTime: row.endDateTime.toISOString(),
    timezone: row.timezone,
    isPublished: row.isPublished,
    eventCount: row._count.events,
  }));
}

export type GroupEventRow = {
  id: string;
  title: string;
  slug: string;
  startDateTime: string;
  endDateTime: string;
  timezone: string;
  status: string;
  capacity: number | null;
  groupRole: EventGroupRole;
  /** Registrations other than crew; decides whether the event can leave the group. */
  registrations: number;
};

export type GroupFieldRow = {
  id: string;
  key: string;
  label: string;
  type: RegistrationFieldType;
  required: boolean;
  sortOrder: number;
  options: string[];
  helpText: string;
  placeholder: string;
  settings: FieldSettings;
  askPer: GroupQuestionScope;
};

export type EventGroupDetail = {
  id: string;
  title: string;
  slug: string;
  description: string;
  coverImageUrl: string | null;
  startDateTime: string;
  endDateTime: string;
  timezone: string;
  location: string;
  mapLinkUrl: string | null;
  isPublished: boolean;
  /** Short link code served at /{shortCode}; null until an owner or admin creates one. */
  shortCode: string | null;
  /** Legacy "Me and others" limit, kept for display only (no longer used for new bookings). */
  maxPeoplePerBooking: number;
  allowChildren: boolean;
  maxChildrenPerRegistration: number;
  collectMinorDetails: boolean;
  minorAgeLimit: number;
  activitiesNeedMainEntry: boolean;
  accentColor: string | null;
  events: GroupEventRow[];
  fields: GroupFieldRow[];
};

/** Main entry first, then activities, each by start time (the public page uses the same order). */
export function compareGroupEvents(a: { groupRole: EventGroupRole; startDateTime: string; title: string }, b: { groupRole: EventGroupRole; startDateTime: string; title: string }): number {
  if (a.groupRole !== b.groupRole) return a.groupRole === EventGroupRole.MAIN_ENTRY ? -1 : 1;
  if (a.startDateTime !== b.startDateTime) return a.startDateTime < b.startDateTime ? -1 : 1;
  return a.title.localeCompare(b.title);
}

export function toGroupFieldRow(field: {
  id: string;
  key: string;
  label: string;
  type: RegistrationFieldType;
  required: boolean;
  sortOrder: number;
  options: Prisma.JsonValue;
  helpText: string;
  placeholder: string;
  settings: Prisma.JsonValue;
  askPer: GroupQuestionScope;
}): GroupFieldRow {
  return {
    id: field.id,
    key: field.key,
    label: field.label,
    type: field.type,
    required: field.required,
    sortOrder: field.sortOrder,
    options: Array.isArray(field.options) ? field.options.filter((value): value is string => typeof value === "string") : [],
    helpText: field.helpText,
    placeholder: field.placeholder,
    settings: { ...settingsForType(field.type, parseFieldSettings(field.settings)), ...(asksChildren(field) ? { askChildren: true } : {}) },
    askPer: field.askPer,
  };
}

export async function getEventGroupForOrganiser(organisationId: string, groupId: string): Promise<EventGroupDetail | null> {
  const group = await prisma.eventGroup.findFirst({
    where: { id: groupId, organisationId },
    include: {
      events: {
        where: { organisationId },
        take: MAX_EVENTS_PER_GROUP,
        select: { id: true, title: true, slug: true, startDateTime: true, endDateTime: true, timezone: true, status: true, capacity: true, groupRole: true, _count: { select: { rsvps: { where: { ...guestRegistration } } } } },
      },
      fields: { orderBy: { sortOrder: "asc" }, take: MAX_GROUP_QUESTIONS },
    },
  });
  if (!group) return null;
  const events = group.events
    .filter((event): event is typeof event & { groupRole: EventGroupRole } => event.groupRole != null)
    .map((event) => ({
      id: event.id,
      title: event.title,
      slug: event.slug,
      startDateTime: event.startDateTime.toISOString(),
      endDateTime: event.endDateTime.toISOString(),
      timezone: event.timezone,
      status: event.status,
      capacity: event.capacity,
      groupRole: event.groupRole,
      registrations: event._count.rsvps,
    }))
    .sort(compareGroupEvents);
  return {
    id: group.id,
    title: group.title,
    slug: group.slug,
    description: group.description,
    coverImageUrl: group.coverImageUrl,
    startDateTime: group.startDateTime.toISOString(),
    endDateTime: group.endDateTime.toISOString(),
    timezone: group.timezone,
    location: group.location,
    mapLinkUrl: group.mapLinkUrl,
    isPublished: group.isPublished,
    shortCode: group.shortCode,
    maxPeoplePerBooking: group.maxPeoplePerBooking,
    allowChildren: group.allowChildren,
    maxChildrenPerRegistration: group.maxChildrenPerRegistration,
    collectMinorDetails: group.collectMinorDetails,
    minorAgeLimit: group.minorAgeLimit,
    activitiesNeedMainEntry: group.activitiesNeedMainEntry,
    accentColor: group.accentColor,
    events,
    fields: group.fields.map(toGroupFieldRow),
  };
}

export type GroupCandidateRow = {
  id: string;
  title: string;
  startDateTime: string;
  timezone: string;
  /** Published events take sign-ups on their own page until they join a group. */
  isPublished: boolean;
  /** Null when the event can join; otherwise why it can't. */
  reason: string | null;
};

/** Upcoming events of the organisation that are not in a group, with why each can or can't join. */
export async function listGroupCandidates(organisationId: string, now: Date = new Date()): Promise<GroupCandidateRow[]> {
  const events = await prisma.event.findMany({
    where: { organisationId, eventGroupId: null, endDateTime: { gt: now }, status: { not: "CANCELLED" } },
    orderBy: [{ startDateTime: "asc" }, { id: "asc" }],
    take: 300,
    select: {
      id: true,
      title: true,
      startDateTime: true,
      endDateTime: true,
      timezone: true,
      status: true,
      privacyType: true,
      registrationMode: true,
      eventGroupId: true,
      _count: { select: { rsvps: { where: { ...guestRegistration } } } },
      registrationForm: { select: { _count: { select: { fields: true } } } },
    },
  });
  return events.map((event) => ({
    id: event.id,
    title: event.title,
    startDateTime: event.startDateTime.toISOString(),
    timezone: event.timezone,
    isPublished: event.status === "PUBLISHED",
    reason: groupIneligibility({
      privacyType: event.privacyType,
      registrationMode: event.registrationMode,
      status: event.status,
      endDateTime: event.endDateTime,
      eventGroupId: event.eventGroupId,
      registrations: event._count.rsvps,
      questions: event.registrationForm?._count.fields ?? 0,
    }, now),
  }));
}

/** The group an event belongs to, for the event dashboard's notice. Scoped to the organisation. */
export async function getEventGroupMembership(organisationId: string, eventId: string): Promise<{ groupId: string; title: string; role: EventGroupRole } | null> {
  const event = await prisma.event.findFirst({
    where: { id: eventId, organisationId },
    select: { groupRole: true, eventGroup: { select: { id: true, title: true, organisationId: true } } },
  });
  if (!event?.eventGroup || !event.groupRole || event.eventGroup.organisationId !== organisationId) return null;
  return { groupId: event.eventGroup.id, title: event.eventGroup.title, role: event.groupRole };
}

/* ---------- Membership ---------- */

const roleSchema = z.nativeEnum(EventGroupRole);

export async function addEventToGroup(ctx: OrganiserGroupContext, groupId: string, eventId: string, role: unknown): Promise<GroupResult> {
  const parsedRole = roleSchema.safeParse(role);
  if (!parsedRole.success) return fail("Choose main entry or activity.");
  try {
    await prisma.$transaction(async (tx) => {
      await lockGroup(tx, ctx, groupId);
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "Event" WHERE "id" = ${eventId} AND "organisationId" = ${ctx.organisationId} FOR UPDATE
      `;
      if (locked.length === 0) throw new GroupRefusal(EVENT_NOT_FOUND);
      const count = await tx.event.count({ where: { eventGroupId: groupId } });
      if (count >= MAX_EVENTS_PER_GROUP) throw new GroupRefusal(`A group can hold up to ${MAX_EVENTS_PER_GROUP} events.`);
      const event = await tx.event.findUniqueOrThrow({
        where: { id: eventId },
        select: {
          privacyType: true,
          registrationMode: true,
          status: true,
          endDateTime: true,
          eventGroupId: true,
          _count: { select: { rsvps: { where: { ...guestRegistration } } } },
          registrationForm: { select: { _count: { select: { fields: true } } } },
        },
      });
      const reason = groupIneligibility({
        privacyType: event.privacyType,
        registrationMode: event.registrationMode,
        status: event.status,
        endDateTime: event.endDateTime,
        eventGroupId: event.eventGroupId,
        registrations: event._count.rsvps,
        questions: event.registrationForm?._count.fields ?? 0,
      });
      if (reason) throw new GroupRefusal(`This event can't join the group: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`);
      // A published group's page lists its live events, whatever their privacy,
      // so adding a live link-only event there changes who can find it: that is
      // publishing (events.publish), as in updateEvent.
      if (event.status === EventStatus.PUBLISHED && event.privacyType !== EventPrivacyType.PUBLIC) {
        const group = await tx.eventGroup.findUniqueOrThrow({ where: { id: groupId }, select: { isPublished: true } });
        if (group.isPublished) {
          const membership = await tx.membership.findUnique({
            where: { userId_organisationId: { userId: ctx.actorUserId, organisationId: ctx.organisationId } },
            include: { customRole: CUSTOM_ROLE_GRANT_SELECT },
          });
          if (!hasOrgPermission(membership, "events.publish")) throw new GroupRefusal(LIVE_GROUP_AUDIENCE_ERROR);
        }
      }
      await dropDoorLinksTx(tx, [eventId]);
      await tx.event.update({ where: { id: eventId }, data: { eventGroupId: groupId, groupRole: parsedRole.data, ...WALK_IN_DEFAULTS } });
    });
  } catch (error) {
    if (error instanceof GroupRefusal) return fail(error.message);
    throw error;
  }
  await audit(ctx, "EVENT_GROUP_EVENT_ADDED", "EventGroup", groupId, { eventId, role: parsedRole.data });
  return { ok: true, data: undefined };
}

export async function setEventGroupRole(ctx: OrganiserGroupContext, groupId: string, eventId: string, role: unknown): Promise<GroupResult> {
  const parsedRole = roleSchema.safeParse(role);
  if (!parsedRole.success) return fail("Choose main entry or activity.");
  const group = await prisma.eventGroup.findFirst({ where: { id: groupId, organisationId: ctx.organisationId }, select: { id: true } });
  if (!group) return fail(NOT_FOUND);
  const updated = await prisma.event.updateMany({
    where: { id: eventId, organisationId: ctx.organisationId, eventGroupId: groupId },
    data: { groupRole: parsedRole.data },
  });
  if (updated.count !== 1) return fail(EVENT_NOT_FOUND);
  await audit(ctx, "EVENT_GROUP_ROLE_CHANGED", "EventGroup", groupId, { eventId, role: parsedRole.data });
  return { ok: true, data: undefined };
}

/** Removes an event from its group. Refused once people have registered for it through the group. */
export async function removeEventFromGroup(ctx: OrganiserGroupContext, groupId: string, eventId: string): Promise<GroupResult> {
  try {
    await prisma.$transaction(async (tx) => {
      await lockGroup(tx, ctx, groupId);
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "Event"
        WHERE "id" = ${eventId} AND "organisationId" = ${ctx.organisationId} AND "eventGroupId" = ${groupId}
        FOR UPDATE
      `;
      if (locked.length === 0) throw new GroupRefusal(EVENT_NOT_FOUND);
      const registered = await tx.rSVP.count({ where: { eventId, ...guestRegistration } });
      if (registered > 0) throw new GroupRefusal("People have registered for this event through the group, so it can't be removed.");
      await dropDoorLinksTx(tx, [eventId]);
      await tx.event.update({ where: { id: eventId }, data: { eventGroupId: null, groupRole: null, ...WALK_IN_DEFAULTS } });
    });
  } catch (error) {
    if (error instanceof GroupRefusal) return fail(error.message);
    throw error;
  }
  await audit(ctx, "EVENT_GROUP_EVENT_REMOVED", "EventGroup", groupId, { eventId });
  return { ok: true, data: undefined };
}

/* ---------- Questions ---------- */

const choiceList = z.preprocess(
  (value) => (Array.isArray(value) ? value : typeof value === "string" ? value.split(",").map((item) => item.trim()).filter(Boolean) : []),
  z.array(z.string().trim().min(1).max(200)).max(100).transform((items) => [...new Set(items)]),
);

export const groupFieldInputSchema = z
  .object({
    fieldId: z.string().trim().min(1).max(64).optional(),
    key: z.string().trim().max(64).regex(/^[a-zA-Z0-9_]*$/, "Use letters, numbers, and underscores only").optional(),
    label: z.string().trim().min(1, "Write the question").max(200),
    helpText: z.string().trim().max(300, "Keep the help text under 300 characters").optional().default(""),
    placeholder: z.string().trim().max(120, "Keep the example under 120 characters").optional().default(""),
    settings: fieldSettingsSchema.optional().default({}),
    type: z.nativeEnum(RegistrationFieldType),
    required: z.preprocess((value) => value === true || value === "true" || value === "on", z.boolean()),
    options: choiceList.optional().default([]),
    askPer: z.nativeEnum(GroupQuestionScope).optional().default(GroupQuestionScope.PERSON),
  })
  .strip();

export async function upsertGroupField(ctx: OrganiserGroupContext, groupId: string, input: unknown): Promise<GroupResult<{ fieldId: string }>> {
  const parsed = groupFieldInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid input.", fieldErrors: fieldErrorsFrom(parsed.error) };
  const { fieldId, label, type, required, helpText, placeholder, askPer } = parsed.data;
  const options = parsed.data.options ?? [];
  const settings = settingsForType(type, parsed.data.settings);
  // "Also ask children" belongs to "each person" questions only (docs/EVENT_GROUPS.md, "Registering children").
  if (askPer === GroupQuestionScope.PERSON && parsed.data.settings.askChildren) settings.askChildren = true;
  const meta = fieldTypeMeta(type);
  if (meta.hasOptions && options.length === 0) return fail("Add at least one choice.");

  try {
    const result = await prisma.$transaction(async (tx) => {
      await lockGroup(tx, ctx, groupId);
      const siblings = await tx.eventGroupField.findMany({
        where: { groupId },
        select: { id: true, key: true, label: true, type: true, options: true, sortOrder: true, askPer: true, settings: true },
      });
      const self = fieldId ? siblings.find((field) => field.id === fieldId) : undefined;
      if (fieldId && !self) throw new GroupRefusal("Question not found.");
      if (!fieldId && siblings.length >= MAX_GROUP_QUESTIONS) throw new GroupRefusal(`A group can have up to ${MAX_GROUP_QUESTIONS} questions.`);
      if (settings.showIf) {
        const rule = resolveShowIfRule(settings.showIf, siblings, fieldId);
        if (!rule.ok) throw new GroupRefusal(rule.error);
        // A rule may only depend on a question answered by the same people:
        // per-person questions on per-person answers, booking ones on booking ones.
        const trigger = siblings.find((field) => field.key === rule.showIf.fieldKey);
        if (trigger && trigger.askPer !== askPer) throw new GroupRefusal(CROSS_SCOPE_RULE);
        settings.showIf = rule.showIf;
      }
      if (self && self.askPer !== askPer) {
        const dependent = siblings.find((field) => field.id !== self.id && parseFieldSettings(field.settings).showIf?.fieldKey === self.key && field.askPer !== askPer);
        if (dependent) throw new GroupRefusal(`Other questions show only for some answers to this one, so it must keep asking the same people. Change “${dependent.label}” first or remove its rule.`);
      }
      const data = {
        label,
        type,
        required,
        options: meta.hasOptions ? options : [],
        helpText,
        placeholder: meta.isText ? placeholder : "",
        settings,
        askPer,
      };
      if (fieldId) {
        // The key stays fixed so answers keep pointing at the same question.
        await tx.eventGroupField.update({ where: { id: fieldId }, data });
        return { id: fieldId, created: false };
      }
      const sortOrder = siblings.reduce((max, field) => Math.max(max, field.sortOrder), 0) + 1;
      const requested = parsed.data.key?.trim();
      const taken = siblings.map((field) => field.key);
      const key = requested && !taken.includes(requested) ? requested : generateFieldKey(label, taken);
      const created = await tx.eventGroupField.create({ data: { groupId, key, sortOrder, ...data }, select: { id: true } });
      return { id: created.id, created: true };
    });
    await audit(ctx, result.created ? "EVENT_GROUP_FIELD_CREATED" : "EVENT_GROUP_FIELD_UPDATED", "EventGroupField", result.id, { groupId });
    return { ok: true, data: { fieldId: result.id } };
  } catch (error) {
    if (error instanceof GroupRefusal) return fail(error.message);
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return fail("That question already exists. Try again.");
    throw error;
  }
}

export async function deleteGroupField(ctx: OrganiserGroupContext, groupId: string, fieldId: string): Promise<GroupResult> {
  try {
    // Same group lock as saving, so a "show only if" rule never points at a question deleted mid-save.
    await prisma.$transaction(async (tx) => {
      await lockGroup(tx, ctx, groupId);
      const deleted = await tx.eventGroupField.deleteMany({ where: { id: fieldId, groupId } });
      if (deleted.count !== 1) throw new GroupRefusal("Question not found.");
    });
  } catch (error) {
    if (error instanceof GroupRefusal) return fail(error.message);
    throw error;
  }
  await audit(ctx, "EVENT_GROUP_FIELD_DELETED", "EventGroupField", fieldId, { groupId });
  return { ok: true, data: undefined };
}

export async function reorderGroupFields(ctx: OrganiserGroupContext, groupId: string, fieldIds: unknown): Promise<GroupResult> {
  const parsed = z.array(z.string().trim().min(1).max(64)).min(1).max(MAX_GROUP_QUESTIONS).safeParse(fieldIds);
  if (!parsed.success || new Set(parsed.data).size !== parsed.data.length) return fail("Invalid question list.");
  const ids = parsed.data;
  try {
    await prisma.$transaction(async (tx) => {
      await lockGroup(tx, ctx, groupId);
      const existing = await tx.eventGroupField.findMany({ where: { groupId }, select: { id: true } });
      const known = new Set(existing.map((field) => field.id));
      if (ids.length !== existing.length || ids.some((id) => !known.has(id))) throw new GroupRefusal("Invalid question list.");
      for (const [index, id] of ids.entries()) {
        await tx.eventGroupField.update({ where: { id }, data: { sortOrder: index + 1 } });
      }
    });
  } catch (error) {
    if (error instanceof GroupRefusal) return fail(error.message);
    throw error;
  }
  await audit(ctx, "EVENT_GROUP_FIELDS_REORDERED", "EventGroup", groupId, { fields: ids.length });
  return { ok: true, data: undefined };
}

/* ---------- Publishing ---------- */

export const PUBLISH_NEEDS_OPEN_EVENT = "Publish at least one upcoming event in the group, with its website released and sign-ups open, before publishing the group.";
export const PUBLISH_NEEDS_OPEN_MAIN_ENTRY = "Activities in this group need a main-entry event, so publish at least one upcoming main-entry event with sign-ups open first.";

/**
 * Publishes or unpublishes the public group page (docs/EVENT_GROUPS.md).
 * Publishing needs at least one published event with a released website, so
 * the page never opens with nothing to register for. Pass QR codes scan at
 * every event of the group either way; unpublishing only closes the page and
 * new bookings.
 */
export async function setEventGroupPublished(ctx: OrganiserGroupContext, groupId: string, published: unknown): Promise<GroupResult<{ isPublished: boolean }>> {
  if (typeof published !== "boolean") return fail("Invalid input.");
  try {
    await prisma.$transaction(async (tx) => {
      await lockGroup(tx, ctx, groupId);
      if (published) {
        // Same "open" rule as the public group page (lib/core/groupPasses.ts):
        // published, website released, not ended, sign-ups not closed, and
        // taking online registration (walk-in-only events hand out no passes).
        const now = new Date();
        const candidates = await tx.event.findMany({
          where: { eventGroupId: groupId, organisationId: ctx.organisationId, status: "PUBLISHED", page: { is: { isPublished: true } }, endDateTime: { gt: now }, entryMode: { not: "WALK_IN" } },
          select: { groupRole: true, startDateTime: true, registrationClosesAt: true, registrationLeadMinutes: true },
        });
        const open = candidates.filter((event) => !isRegistrationClosed(event, now));
        if (open.length === 0) throw new GroupRefusal(PUBLISH_NEEDS_OPEN_EVENT);
        const group = await tx.eventGroup.findUniqueOrThrow({ where: { id: groupId }, select: { activitiesNeedMainEntry: true } });
        if (group.activitiesNeedMainEntry && !open.some((event) => event.groupRole === EventGroupRole.MAIN_ENTRY)) {
          throw new GroupRefusal(PUBLISH_NEEDS_OPEN_MAIN_ENTRY);
        }
      }
      await tx.eventGroup.update({ where: { id: groupId }, data: { isPublished: published } });
    });
  } catch (error) {
    if (error instanceof GroupRefusal) return fail(error.message);
    throw error;
  }
  await audit(ctx, published ? "EVENT_GROUP_PUBLISHED" : "EVENT_GROUP_UNPUBLISHED", "EventGroup", groupId);
  return { ok: true, data: { isPublished: published } };
}
