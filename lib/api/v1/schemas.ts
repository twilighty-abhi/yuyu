import { EventGroupRole, EventPrivacyType, EventStatus, RegistrationFieldType, RegistrationMode, RsvpStatus } from "@prisma/client";
import { z } from "@/lib/zod";

/** Every error code the machine API answers with (lib/api/v1/errors.ts). */
export const API_ERROR_CODES = [
  "INVALID_REQUEST",
  "INVALID_CREDENTIAL",
  "INSUFFICIENT_SCOPE",
  "RESOURCE_NOT_FOUND",
  "RATE_LIMITED",
  "INTERNAL_ERROR",
  // Writes (lib/api/v1/writes.ts, docs/API.md#write-errors).
  "IDEMPOTENCY_KEY_REUSED",
  "IDEMPOTENCY_KEY_IN_USE",
  "CONFLICT",
  "ALREADY_REGISTERED",
  "PASS_REQUIRED",
  "NEEDS_FORCE",
  "HAS_CHILDREN",
  "TEAM_MEMBER",
  "DRAFT_ONLY",
  "CONFIRMATION_EMAIL_LIMIT",
  "BUSY",
] as const;

export const errorEnvelopeSchema = z.object({
  error: z.object({
    code: z.enum(API_ERROR_CODES),
    message: z.string(),
    /** Writes only: what was wrong with each request field, by field name. */
    fieldErrors: z.record(z.string(), z.array(z.string())).optional(),
  }).strict(),
}).strict();

export const apiResourceIdSchema = z.string().trim().min(1).max(128);

export const emptyQuerySchema = z.object({}).strict();

export const collectionQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(1024).optional(),
}).strict();

export const participantAttendanceSchema = z.enum(["all", "checked_in", "not_checked_in"]);
export type ParticipantAttendance = z.infer<typeof participantAttendanceSchema>;

export function requestsParticipantAttendance(input: {
  attendance: ParticipantAttendance;
  include?: "attendance";
}) {
  return input.attendance !== "all" || input.include === "attendance";
}

export const participantCollectionQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(1024).optional(),
  attendance: participantAttendanceSchema.default("all"),
  include: z.enum(["attendance"]).optional(),
}).strict();

export const eventDtoSchema = z.object({
  id: z.string(),
  title: z.string(),
  slug: z.string(),
  description: z.string(),
  tags: z.array(z.string()),
  coverImageUrl: z.string().nullable(),
  startDateTime: z.string().datetime(),
  endDateTime: z.string().datetime(),
  timezone: z.string(),
  location: z.string(),
  mapLinkUrl: z.string().nullable(),
  isOnline: z.boolean(),
  capacity: z.number().int().nullable(),
  status: z.nativeEnum(EventStatus),
  privacyType: z.nativeEnum(EventPrivacyType),
  /** INDIVIDUAL or TEAM registration (docs/TEAMS.md). */
  registrationMode: z.nativeEnum(RegistrationMode),
  /**
   * The event group this event belongs to (docs/EVENT_GROUPS.md), or null.
   * A grouped event takes registrations only through its group's pass, so
   * registration writes for it are refused.
   */
  eventGroup: z.object({ id: z.string(), role: z.nativeEnum(EventGroupRole) }).strict().nullable(),
  createdAt: z.string().datetime(),
}).strict();

export const participantDtoSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  registeredAt: z.string().datetime(),
  checkedInAt: z.string().datetime().nullable().optional(),
  /** Only with attendance included, and only for events with per-day check-in (docs/DAILY_CHECK_IN.md). */
  dayCheckIns: z.array(z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), checkedInAt: z.string().datetime() }).strict()).optional(),
}).strict();

export const eventResponseSchema = z.object({ data: eventDtoSchema }).strict();
export const eventsResponseSchema = z.object({
  data: z.array(eventDtoSchema),
  pagination: z.object({ nextCursor: z.string().nullable() }).strict(),
}).strict();
export const participantsResponseSchema = z.object({
  data: z.array(participantDtoSchema),
  pagination: z.object({ nextCursor: z.string().nullable() }).strict(),
}).strict();

const isoDateTime = z.string().datetime();
const nextCursorSchema = z.object({ nextCursor: z.string().nullable() }).strict();

/* Recurring series (series:read). */

export const seriesDtoSchema = z.object({
  id: z.string(),
  title: z.string(),
  slug: z.string(),
  description: z.string(),
  /** The RRULE line the dates were made from, for display; the dates below are authoritative. */
  recurrenceRule: z.string(),
  /** Length of each date in minutes. */
  durationMinutes: z.number().int(),
  timezone: z.string(),
  capacity: z.number().int().nullable(),
  status: z.nativeEnum(EventStatus),
  privacyType: z.nativeEnum(EventPrivacyType),
  createdAt: isoDateTime,
}).strict();

export const seriesDateDtoSchema = z.object({
  id: z.string(),
  startDateTime: isoDateTime,
  endDateTime: isoDateTime,
}).strict();

export const seriesResponseSchema = z.object({ data: seriesDtoSchema }).strict();
export const seriesListResponseSchema = z.object({ data: z.array(seriesDtoSchema), pagination: nextCursorSchema }).strict();
export const seriesDatesResponseSchema = z.object({ data: z.array(seriesDateDtoSchema), pagination: nextCursorSchema }).strict();

export const seriesDatesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(1024).optional(),
  /** Only dates starting at or after this instant. */
  from: isoDateTime.optional(),
  /** Only dates starting before this instant. */
  to: isoDateTime.optional(),
}).strict().refine((query) => !query.from || !query.to || Date.parse(query.from) < Date.parse(query.to));

/* Programme (programme:read): published sessions and speakers only, public fields only. */

export const sessionDtoSchema = z.object({
  id: z.string(),
  title: z.string(),
  slug: z.string(),
  /** Stored, sanitised HTML as shown on the event website. */
  descriptionHtml: z.string(),
  type: z.string(),
  track: z.object({ id: z.string(), name: z.string() }).strict(),
  startDateTime: isoDateTime,
  endDateTime: isoDateTime,
  /** Minutes this session itself is running late. */
  delayMinutes: z.number().int(),
  /** Planned times moved by the lateness carried from earlier sessions in the track, as on the public programme. */
  effectiveStartDateTime: isoDateTime,
  effectiveEndDateTime: isoDateTime,
  /** Published speakers of this session, in their listed order. */
  speakerIds: z.array(z.string()),
}).strict();

export const speakerDtoSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  headline: z.string(),
  organisation: z.string(),
  photoUrl: z.string().nullable(),
  /** Stored, sanitised HTML as shown on the speaker's public page. */
  bioHtml: z.string(),
  websiteUrl: z.string().nullable(),
  linkedinUrl: z.string().nullable(),
  xUrl: z.string().nullable(),
  /** Published sessions this speaker is on. */
  sessionIds: z.array(z.string()),
}).strict();

export const sessionsResponseSchema = z.object({ data: z.array(sessionDtoSchema), pagination: nextCursorSchema }).strict();
export const speakersResponseSchema = z.object({ data: z.array(speakerDtoSchema), pagination: nextCursorSchema }).strict();

/* Teams (teams:read): no member names, emails, tokens or answers. */

export const teamCollectionQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(1024).optional(),
  status: z.nativeEnum(RsvpStatus).optional(),
}).strict();

export const teamDtoSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.nativeEnum(RsvpStatus),
  memberCount: z.number().int().min(0),
  lookingForMembers: z.boolean(),
  createdAt: isoDateTime,
}).strict();

export const teamsResponseSchema = z.object({ data: z.array(teamDtoSchema), pagination: nextCursorSchema }).strict();

/* Feedback (feedback:read): counts and numbers only, never a written answer. */

export const feedbackQuestionDtoSchema = z.object({
  key: z.string(),
  label: z.string(),
  type: z.nativeEnum(RegistrationFieldType),
  /** Responses that answered this question. */
  answered: z.number().int().min(0),
  /**
   * Choice questions: a count per option. Answers that no longer match an
   * option are counted together as "Other", never copied. Null for
   * questions that are not choices.
   */
  choices: z.array(z.object({ label: z.string(), count: z.number().int().min(0) }).strict()).nullable(),
  /** Number questions, and choices on a numeric scale ("1" to "5"): average, lowest and highest answer. */
  numeric: z.object({ average: z.number(), min: z.number(), max: z.number() }).strict().nullable(),
}).strict();

export const feedbackSummaryDtoSchema = z.object({
  /** False when the event has no feedback form; the other fields are then empty. */
  hasForm: z.boolean(),
  isOpen: z.boolean(),
  responseCount: z.number().int().min(0),
  lastResponseAt: isoDateTime.nullable(),
  questions: z.array(feedbackQuestionDtoSchema),
}).strict();

export const feedbackResponseSchema = z.object({ data: feedbackSummaryDtoSchema }).strict();

/*
 * Registrations (registrations:read), with opt-in contact details
 * (participants:contact:read), answers (participants:answers:read) and
 * attendance (participants:attendance:read). Never a ticket, check-in or
 * certificate token, a user id, or anything about the booking a pass belongs to.
 */

export const REGISTRATION_INCLUDES = ["attendance", "contact", "answers"] as const;
export type RegistrationInclude = (typeof REGISTRATION_INCLUDES)[number];

/** `include=contact,answers`: a comma-separated list of the optional parts, each at most once. */
const registrationIncludeSchema = z
  .string()
  .max(64)
  .transform((value, context) => {
    const parts = value.split(",").map((part) => part.trim());
    const known = new Set<string>(REGISTRATION_INCLUDES);
    if (parts.some((part) => !known.has(part)) || new Set(parts).size !== parts.length) {
      context.addIssue({ code: "custom", message: "Unknown include." });
      return z.NEVER;
    }
    return parts as RegistrationInclude[];
  });

export const registrationCollectionQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(1024).optional(),
  status: z.nativeEnum(RsvpStatus).optional(),
  include: registrationIncludeSchema.optional(),
}).strict();

export const registrationQuerySchema = z.object({
  include: registrationIncludeSchema.optional(),
}).strict();

/** One answer: text, a choice or a date (YYYY-MM-DD) as a string; several choices as strings; a number; a checkbox as a boolean. */
export const answerValueSchema = z.union([z.string(), z.array(z.string()), z.number(), z.boolean()]);
export type AnswerValue = z.infer<typeof answerValueSchema>;

export const registrationContactDtoSchema = z.object({
  /** The address the registration was made with; null when there is none or it was anonymised. */
  email: z.string().nullable(),
  /** For a child a parent registered: the parent's name and email as they registered. */
  guardianName: z.string().nullable(),
  guardianEmail: z.string().nullable(),
}).strict();

export const registrationDtoSchema = z.object({
  id: z.string(),
  status: z.nativeEnum(RsvpStatus),
  displayName: z.string(),
  registeredAt: isoDateTime,
  /** The team (teams:read lists teams), or null. */
  teamId: z.string().nullable(),
  isCrew: z.boolean(),
  /** Added at the door of an event group event (docs/EVENT_GROUPS.md). */
  isWalkIn: z.boolean(),
  /** A child registered by a parent in the same form. */
  isChild: z.boolean(),
  /** The parent's registration for a child; null for everyone else, or once the parent's registration is removed. */
  guardianRegistrationId: z.string().nullable(),
  /** Only with include=attendance (participants:attendance:read). */
  checkedInAt: isoDateTime.nullable().optional(),
  /** Only with include=attendance, and only for events with per-day check-in. */
  dayCheckIns: z.array(z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), checkedInAt: isoDateTime }).strict()).optional(),
  /** Only with include=contact (participants:contact:read). */
  contact: registrationContactDtoSchema.optional(),
  /** Only with include=answers (participants:answers:read): answers by question key; unanswered questions are left out. */
  answers: z.record(z.string(), answerValueSchema).optional(),
}).strict();

export const registrationsResponseSchema = z.object({ data: z.array(registrationDtoSchema), pagination: nextCursorSchema }).strict();
export const registrationResponseSchema = z.object({ data: registrationDtoSchema }).strict();

/* Registration questions (participants:answers:read). */

export const registrationFieldDtoSchema = z.object({
  key: z.string(),
  label: z.string(),
  type: z.nativeEnum(RegistrationFieldType),
  required: z.boolean(),
  /** Choice questions: the options in order; null otherwise. */
  options: z.array(z.string()).nullable(),
  /** Choice questions that accept a typed-in "Other" answer. */
  allowOther: z.boolean(),
  helpText: z.string(),
}).strict();

export const registrationFieldsResponseSchema = z.object({ data: z.array(registrationFieldDtoSchema) }).strict();

/* Check-in changes since a cursor (checkins:read). */

export const CHECK_IN_CHANGE_TYPES = ["CHECKED_IN", "CHECK_IN_UNDONE", "REGISTRATION_REMOVED"] as const;

export const checkInChangesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(1024).optional(),
  /** Start at changes recorded at or after this instant (first call only; later calls send the cursor). */
  since: isoDateTime.optional(),
}).strict().refine((query) => !(query.cursor && query.since), { message: "Send cursor or since, not both." });

export const checkInChangeDtoSchema = z.object({
  id: z.string(),
  type: z.enum(CHECK_IN_CHANGE_TYPES),
  registrationId: z.string(),
  /** When it happened: the scan time for a check-in (an offline device may sync it later), the time of an undo or removal. */
  occurredAt: isoDateTime,
  /** When Yuyu recorded it; the feed is in this order. */
  recordedAt: isoDateTime,
  /** The event day of a per-day check-in or its undo (docs/DAILY_CHECK_IN.md); null otherwise. */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  /** Where it was done (online, offline-sync, venue-station, mobile-scan, mobile-manual, api; more may be added); null for a removal. */
  source: z.string().nullable(),
}).strict();

export const checkInChangesResponseSchema = z.object({
  data: z.array(checkInChangeDtoSchema),
  pagination: z.object({
    /** Always set: send it back to continue from here, even when this page was empty. */
    nextCursor: z.string(),
    /** True when more changes are ready now. */
    hasMore: z.boolean(),
  }).strict(),
}).strict();

/*
 * Writes (roadmap 7.1, docs/API.md#writes). Request bodies are strict JSON;
 * responses carry ids, statuses and times only, never a ticket, check-in,
 * certificate or pass code, and never a person's name or email, so a stored
 * idempotent response holds no personal data.
 */

const writeFlag = z.boolean().optional();

/** One registration answer by question key, as the registrations read returns it. */
const writeAnswerValueSchema = z.union([z.string().max(10_000), z.array(z.string().max(1_000)).max(100), z.number(), z.boolean(), z.null()]);

/** The fields of a registration write; the MCP tool (lib/mcp/writeTools.ts) offers the same ones. */
export const registrationCreateRequestFields = {
  email: z.string().trim().min(3).max(320),
  name: z.string().trim().min(1).max(200),
  /** Answers by question key (GET /registration-fields lists the keys). */
  answers: z.record(z.string().max(128), writeAnswerValueSchema).optional(),
  /** Queue the email the organiser's own add would send (off by default; capped per client per day). */
  notify: writeFlag,
};

export const registrationCreateRequestSchema = z.object(registrationCreateRequestFields).strict().refine((body) => Object.keys(body.answers ?? {}).length <= 200, { message: "Too many answers.", path: ["answers"] });

export const registrationDecisionRequestSchema = z.object({
  /** Queue the email the organiser's own change would send (off by default; capped per client per day). */
  notify: writeFlag,
  /** Change only this person, not the children they registered with them. */
  onlyThisPerson: writeFlag,
}).strict();

export const registrationCancelRequestSchema = z.object({
  /** Needed to cancel a parent's registration: their children are cancelled with them. */
  withChildren: writeFlag,
}).strict();

const checkInDaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional();

export const checkInRequestSchema = z.object({
  /** Events with check-in for each day: the event day (YYYY-MM-DD); today when left out. */
  day: checkInDaySchema,
  /** Check in a registration that is not confirmed (waitlisted, pending); recorded in the audit log. */
  force: writeFlag,
}).strict();

export const checkInUndoRequestSchema = z.object({
  day: checkInDaySchema,
}).strict();

/** An ISO instant with `Z` or an offset, or a wall-clock `YYYY-MM-DDTHH:mm` read in the event's time zone. */
const writeDateTime = z.string().trim().min(16).max(40);
const writeTag = z.string().trim().min(1).max(32).regex(/^[^,\n]+$/, "A tag cannot contain a comma.");

const eventWriteFields = {
  title: z.string().trim().min(1).max(200),
  /** Plain text; blank lines start a new paragraph on the event page. */
  description: z.string().trim().min(1).max(10_000),
  startDateTime: writeDateTime,
  endDateTime: writeDateTime,
  timezone: z.string().trim().min(1).max(64),
  location: z.string().trim().max(500),
  isOnline: z.boolean(),
  mapLinkUrl: z.string().trim().max(2048).nullable(),
  capacity: z.number().int().min(1).max(1_000_000).nullable(),
  privacyType: z.nativeEnum(EventPrivacyType),
  tags: z.array(writeTag).max(12),
  registrationClosesAt: writeDateTime.nullable(),
};

export const eventCreateRequestSchema = z.object({
  title: eventWriteFields.title,
  description: eventWriteFields.description,
  startDateTime: eventWriteFields.startDateTime,
  endDateTime: eventWriteFields.endDateTime,
  timezone: eventWriteFields.timezone,
  location: eventWriteFields.location.optional(),
  isOnline: eventWriteFields.isOnline.optional(),
  mapLinkUrl: eventWriteFields.mapLinkUrl.optional(),
  capacity: eventWriteFields.capacity.optional(),
  privacyType: eventWriteFields.privacyType.optional(),
  tags: eventWriteFields.tags.optional(),
  registrationClosesAt: eventWriteFields.registrationClosesAt.optional(),
}).strict();

/** The fields of an event edit, each optional; the MCP tool offers the same ones. */
export const eventUpdateRequestFields = {
  title: eventWriteFields.title.optional(),
  description: eventWriteFields.description.optional(),
  startDateTime: eventWriteFields.startDateTime.optional(),
  endDateTime: eventWriteFields.endDateTime.optional(),
  timezone: eventWriteFields.timezone.optional(),
  location: eventWriteFields.location.optional(),
  isOnline: eventWriteFields.isOnline.optional(),
  mapLinkUrl: eventWriteFields.mapLinkUrl.optional(),
  capacity: eventWriteFields.capacity.optional(),
  privacyType: eventWriteFields.privacyType.optional(),
  tags: eventWriteFields.tags.optional(),
  registrationClosesAt: eventWriteFields.registrationClosesAt.optional(),
};

export const eventUpdateRequestSchema = z.object(eventUpdateRequestFields).strict().refine((body) => Object.keys(body).length > 0, { message: "Send at least one field to change." });

export const eventPublishRequestSchema = emptyQuerySchema;

export const registrationWriteDtoSchema = z.object({
  id: z.string(),
  status: z.nativeEnum(RsvpStatus),
  /** True when the client asked for `notify` and the change was made, so the guest's email was queued. */
  notified: z.boolean(),
}).strict();

export const registrationCancelDtoSchema = z.object({
  id: z.string(),
  cancelled: z.literal(true),
  /** Children cancelled together with a parent's registration. */
  childrenCancelled: z.number().int().min(0),
}).strict();

export const checkInWriteDtoSchema = z.object({
  registrationId: z.string(),
  /** True when they were already checked in (for that day); nothing changed. */
  alreadyCheckedIn: z.boolean(),
  checkedInAt: isoDateTime.nullable(),
  /** The event day of a per-day check-in (docs/DAILY_CHECK_IN.md); null for other events. */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
}).strict();

export const checkInUndoDtoSchema = z.object({
  registrationId: z.string(),
  undone: z.literal(true),
  /** A walk-in whose only check-in was undone is removed altogether. */
  walkInRemoved: z.boolean(),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
}).strict();

export const registrationWriteResponseSchema = z.object({ data: registrationWriteDtoSchema }).strict();
export const registrationCancelResponseSchema = z.object({ data: registrationCancelDtoSchema }).strict();
export const checkInWriteResponseSchema = z.object({ data: checkInWriteDtoSchema }).strict();
export const checkInUndoResponseSchema = z.object({ data: checkInUndoDtoSchema }).strict();

/*
 * Registration counts (registrations:read). Served to AI assistants through
 * MCP (docs/MCP.md, get_registration_counts); counts only, never a name.
 */

export const registrationCountsDtoSchema = z.object({
  /** The event's capacity as set by the organiser, or null for no limit. */
  capacity: z.number().int().nullable(),
  /** Registrations by status. Crew are confirmed registrations and counted in `confirmed`. */
  confirmed: z.number().int().min(0),
  waitlisted: z.number().int().min(0),
  pendingApproval: z.number().int().min(0),
  rejected: z.number().int().min(0),
  /** Confirmed crew registrations (docs/CREW.md); they never count against capacity. */
  crew: z.number().int().min(0),
  /** Confirmed registrations checked in at least once. */
  checkedIn: z.number().int().min(0),
}).strict();

export const registrationCountsResponseSchema = z.object({ data: registrationCountsDtoSchema }).strict();
