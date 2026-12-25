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
] as const;

export const errorEnvelopeSchema = z.object({
  error: z.object({ code: z.enum(API_ERROR_CODES), message: z.string() }).strict(),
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
