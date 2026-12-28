import { z } from "@/lib/zod";

/*
 * Response DTOs for /api/mobile/v1. Every route parses its payload through
 * one of these strict schemas before responding, so an unexpected field (a
 * password hash, MFA secret, someone else's ticket token) fails loudly instead
 * of being serialized. docs/mobile-api.openapi.yaml and the fixtures in
 * docs/mobile-api-fixtures/ are tested against these schemas.
 */

const iso = z.string().datetime();
const url = z.string().url();

export const rsvpStatusSchema = z.enum(["CONFIRMED", "WAITLISTED", "PENDING_APPROVAL", "REJECTED"]);
export const eventStatusSchema = z.enum(["DRAFT", "PUBLISHED", "HIDDEN", "CANCELLED"]);
export const privacyTypeSchema = z.enum(["PUBLIC", "HIDDEN_LINK", "APPROVAL_REQUIRED", "INVITE_ONLY"]);
export const membershipRoleSchema = z.enum(["OWNER", "ADMIN", "MEMBER"]);
export const eventPermissionSchema = z.enum(["EDIT_DETAILS", "MANAGE_REGISTRATIONS", "MANAGE_INVITATIONS", "CHECK_IN", "PUBLISH_AND_SCHEDULE"]);
export const fieldTypeSchema = z.enum(["TEXT", "TEXTAREA", "EMAIL", "PHONE", "SELECT", "MULTI_SELECT", "RADIO", "CHECKBOX", "NUMBER", "DATE"]);
export const attendanceSchema = z.enum(["ANY", "CHECKED_IN", "NOT_CHECKED_IN"]);
export const registrationModeSchema = z.enum(["INDIVIDUAL", "TEAM"]);
export const judgingStatusSchema = z.enum(["NOT_STARTED", "OPEN", "CLOSED"]);

/** Every error code a mobile response can carry (lib/mobile/http.ts). */
export const mobileErrorCodeSchema = z.enum([
  "INVALID_REQUEST", "UNAUTHENTICATED", "MFA_REQUIRED", "EMAIL_VERIFICATION_REQUIRED", "FORBIDDEN", "NOT_FOUND", "CONFLICT",
  "NEEDS_FORCE", "RATE_LIMITED", "TEAM_REQUIRED", "PASS_REQUIRED", "TEAM_MEMBER", "TEAM_INCOMPLETE", "CAPACITY_FULL", "JUDGING_CLOSED",
  "INCOMPLETE_SCORES", "NOT_VISIBLE", "NOT_REGISTERED", "NO_SESSION", "INTERNAL_ERROR",
]);

export const errorEnvelopeSchema = z.object({
  ok: z.literal(false),
  error: z.object({
    code: mobileErrorCodeSchema,
    message: z.string(),
    fieldErrors: z.record(z.string(), z.array(z.string())).optional(),
  }).strict(),
}).strict();

export function successEnvelope<T extends z.ZodType>(data: T) {
  return z.object({ ok: z.literal(true), data }).strict();
}

/* ---------- Auth and account ---------- */

export const userDtoSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  email: z.string().nullable(),
  imageUrl: url.nullable(),
  emailVerified: z.boolean(),
  mfaEnabled: z.boolean(),
}).strict();

export const sessionDtoSchema = z.object({
  accessToken: z.string(),
  accessTokenExpiresAt: iso,
  refreshToken: z.string(),
  refreshTokenExpiresAt: iso,
  user: userDtoSchema,
  deviceToken: z.string().optional(),
}).strict();

export const authConfigDtoSchema = z.object({
  instanceName: z.string(),
  googleSignIn: z.object({ enabled: z.boolean(), webClientId: z.string().nullable() }).strict(),
  signupEnabled: z.boolean(),
  baseUrl: url,
}).strict();

export const orgSummarySchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  logoUrl: url.nullable(),
  role: membershipRoleSchema,
}).strict();

export const collaborationSchema = z.object({
  organisation: z.object({ slug: z.string(), name: z.string() }).strict(),
  eventId: z.string(),
  eventTitle: z.string(),
  permissions: z.array(eventPermissionSchema),
}).strict();

/** An event the caller can judge through a JUDGE grant (organisation admins use `myPermissions.judge` on the org event list instead). */
export const judgingEventSchema = z.object({
  organisation: z.object({ slug: z.string(), name: z.string() }).strict(),
  eventId: z.string(),
  eventTitle: z.string(),
  startDateTime: iso,
  endDateTime: iso,
  timezone: z.string(),
  judgingStatus: judgingStatusSchema,
}).strict();

export const meDtoSchema = z.object({
  user: userDtoSchema,
  organisations: z.array(orgSummarySchema),
  collaborations: z.array(collaborationSchema),
  judging: z.array(judgingEventSchema),
}).strict();

/* ---------- Events ---------- */

export const eventSummarySchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  coverImageUrl: url.nullable(),
  startDateTime: iso,
  endDateTime: iso,
  timezone: z.string(),
  location: z.string(),
  mapLinkUrl: z.string().nullable(),
  isOnline: z.boolean(),
  accentColor: z.string().nullable(),
  status: eventStatusSchema,
  /** TEAM: capacity counts teams plus solo registrants ("teams & solo places"). */
  registrationMode: registrationModeSchema,
  organisation: z.object({ slug: z.string(), name: z.string(), logoUrl: url.nullable() }).strict(),
}).strict();

export const eventListDtoSchema = z.object({
  events: z.array(eventSummarySchema),
  nextCursor: z.string().nullable(),
}).strict();

/** The caller's own team: names only ("Ada L."), never emails, answers, tokens or links. */
export const myTeamSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** The caller's role in the team. */
  role: z.enum(["LEADER", "MEMBER"]),
  size: z.number().int(),
  maxSize: z.number().int().nullable(),
  members: z.array(z.object({ displayName: z.string(), isLeader: z.boolean() }).strict()),
}).strict();

export const myTeamResultDtoSchema = z.object({ team: myTeamSchema.nullable() }).strict();

/** One starred session in the caller's agenda, at live times (delays included). */
export const agendaSessionSchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  type: z.string(),
  trackName: z.string(),
  /** Live start and end: the planned times moved by `delayMinutes`. */
  startDateTime: iso,
  endDateTime: iso,
  delayMinutes: z.number().int(),
  speakers: z.array(z.string()),
  /** Other starred sessions that overlap this one at live times. */
  clashesWith: z.array(z.string()),
}).strict();

/** The caller's personal agenda for one registration (contract 1.8.0). */
export const agendaDtoSchema = z.object({
  /** False when the event isn't live (or is a series date): nothing shows and nothing can be starred. */
  open: z.boolean(),
  sessions: z.array(agendaSessionSchema),
}).strict();

export const registrationDtoSchema = z.object({
  rsvpId: z.string(),
  status: rsvpStatusSchema,
  checkedInAt: iso.nullable(),
  registeredAt: iso,
  canCancel: z.boolean(),
  ticketToken: z.string().nullable(),
  /** 1.12.0: the check-in code to draw as the ticket's QR, instead of `ticketToken`. Only for CONFIRMED registrations. */
  scanCode: z.string().regex(/^yyp_t_[A-Za-z0-9_-]{27}$/).nullable(),
  event: eventSummarySchema,
  instanceId: z.string().nullable(),
  /** Present only for a registration in a team. */
  team: myTeamSchema.optional(),
}).strict();

/** Organisations the caller follows (docs/FOLLOWERS.md). */
export const followingDtoSchema = z.object({
  organisations: z.array(z.object({
    slug: z.string(),
    name: z.string(),
    logoUrl: url.nullable(),
    followingSince: iso,
  }).strict()),
}).strict();

/** The result of a follow: at once for a verified address, else a confirmation email was sent. */
export const followResultDtoSchema = z.object({
  status: z.enum(["following", "confirmation_sent"]),
}).strict();

/** Push notification categories a device can turn off (docs/PUSH_NOTIFICATIONS.md; lib/push/categories.ts). */
export const pushCategorySchema = z.enum(["essential", "event_messages", "org_announcements", "organiser"]);

/** One of the caller's push devices: a browser or a phone. Never the endpoint or token (contract 1.10.0). */
export const pushDeviceDtoSchema = z.object({
  id: z.string(),
  platform: z.enum(["web", "android", "ios"]),
  label: z.string().nullable(),
  createdAt: iso,
  lastSuccessAt: iso.nullable(),
  mutedCategories: z.array(pushCategorySchema),
  /** Registered by the app session making this request. */
  thisApp: z.boolean(),
}).strict();

/** The caller's push devices, which app channels this server has on, and the categories with their wording. */
export const pushDevicesDtoSchema = z.object({
  available: z.object({ android: z.boolean(), ios: z.boolean() }).strict(),
  categories: z.array(z.object({ key: pushCategorySchema, label: z.string(), description: z.string() }).strict()),
  devices: z.array(pushDeviceDtoSchema),
}).strict();

export const pushDeviceResultDtoSchema = z.object({ device: pushDeviceDtoSchema }).strict();

export const registrationsDtoSchema = z.object({
  upcoming: z.array(registrationDtoSchema),
  past: z.array(registrationDtoSchema),
  certificates: z.array(z.object({
    eventTitle: z.string(),
    organisationName: z.string(),
    issuedAt: iso,
    certificateUrl: url,
  }).strict()),
}).strict();

export const shortLinkDtoSchema = z.object({ orgSlug: z.string(), eventSlug: z.string() }).strict();

export const registrationFieldSchema = z.object({
  id: z.string(),
  key: z.string(),
  label: z.string(),
  type: fieldTypeSchema,
  required: z.boolean(),
  helpText: z.string().nullable(),
  placeholder: z.string().nullable(),
  options: z.array(z.string()),
  settings: z.object({
    minLength: z.number().int().optional(),
    maxLength: z.number().int().optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    minDate: z.string().optional(),
    maxDate: z.string().optional(),
    maxSelections: z.number().int().optional(),
    allowOther: z.boolean().optional(),
  }).strict(),
  showIf: z.object({ fieldKey: z.string(), values: z.array(z.string()) }).strict().nullable(),
}).strict();

/*
 * Contract 1.3.0 (docs/EVENT_GROUPS.md): where to register for an event that
 * belongs to an event group. Present only while the event is published and
 * has not ended and its group page is published, so a hidden group is never
 * revealed. `entry` mirrors the event's entry mode: "walk_in" takes no online
 * registration (show a pass at the door), "both" takes either.
 */
export const eventGroupLinkSchema = z.object({
  title: z.string(),
  url,
  entry: z.enum(["registration", "walk_in", "both"]),
}).strict();

export const publicEventDtoSchema = z.object({
  event: eventSummarySchema.extend({
    description: z.string(),
    tags: z.array(z.string()),
    capacity: z.number().int().nullable(),
    showRegistrationCount: z.boolean(),
    confirmedCount: z.number().int().nullable(),
    privacyType: privacyTypeSchema,
    registrationOpen: z.boolean(),
    registrationFull: z.boolean(),
    registrationClosedReason: z.string().nullable(),
    onlineUrl: z.string().nullable(),
    eventGroup: eventGroupLinkSchema.optional(),
  }).strict(),
  registration: z.object({
    requiresApproval: z.boolean(),
    fields: z.array(registrationFieldSchema),
    /** `scanCode` (1.12.0): the check-in code to draw as the ticket's QR; only for CONFIRMED, like `ticketToken`. */
    myRsvp: z.object({ rsvpId: z.string(), status: rsvpStatusSchema, ticketToken: z.string().nullable(), scanCode: z.string().regex(/^yyp_t_[A-Za-z0-9_-]{27}$/).nullable() }).strict().nullable(),
  }).strict(),
  schedule: z.array(z.object({
    trackName: z.string().nullable(),
    sessions: z.array(z.object({
      id: z.string(),
      title: z.string(),
      startDateTime: iso,
      endDateTime: iso,
      delayMinutes: z.number().int(),
      room: z.string().nullable(),
      speakers: z.array(z.string()),
    }).strict()),
  }).strict()),
  speakers: z.array(z.object({ name: z.string(), title: z.string().nullable(), photoUrl: url.nullable() }).strict()),
  feedbackOpen: z.boolean(),
}).strict();

export const rsvpResultDtoSchema = z.object({
  rsvpId: z.string(),
  status: z.enum(["CONFIRMED", "WAITLISTED", "PENDING_APPROVAL"]),
  ticketToken: z.string().nullable(),
  /** 1.12.0: the check-in code to draw as the ticket's QR. Only with `ticketToken` (signed in and CONFIRMED). */
  scanCode: z.string().regex(/^yyp_t_[A-Za-z0-9_-]{27}$/).nullable(),
}).strict();

export const feedbackFormDtoSchema = z.object({
  title: z.string(),
  intro: z.string().nullable(),
  thankYouMessage: z.string(),
  open: z.literal(true),
  certificatesEnabled: z.boolean(),
  fields: z.array(registrationFieldSchema),
}).strict();

/* ---------- Organiser ---------- */

export const eventPermissionsSchema = z.object({
  checkIn: z.boolean(),
  manageRegistrations: z.boolean(),
  sendEmails: z.boolean(),
  schedule: z.boolean(),
  manageFeedback: z.boolean(),
  manageRegistrationWindow: z.boolean(),
  /** Can open the judging workspace: OWNER/ADMIN or the JUDGE grant, on an event with submissions switched on. */
  judge: z.boolean(),
}).strict();

export const eventCountsSchema = z.object({
  confirmed: z.number().int(),
  waitlisted: z.number().int(),
  pending: z.number().int(),
  checkedIn: z.number().int(),
  capacity: z.number().int().nullable(),
  /** What `capacity` is compared with: confirmed RSVPs, or on TEAM events confirmed teams plus solo registrants. */
  capacityUsed: z.number().int(),
}).strict();

export const orgEventsDtoSchema = z.object({
  events: z.array(eventSummarySchema.extend({
    counts: eventCountsSchema.nullable(),
    myPermissions: eventPermissionsSchema,
  }).strict()),
}).strict();

/*
 * Per-day check-in (docs/DAILY_CHECK_IN.md), contract 1.1.0. Every field below
 * is optional and present only for events with per-day check-in, so responses
 * for other events are unchanged.
 */
const checkInDayDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const checkInDaySchema = z.object({ date: checkInDayDate, number: z.number().int().min(1), label: z.string() }).strict();
const dayCheckInsSchema = z.record(checkInDayDate, iso);

export const orgEventDetailDtoSchema = z.object({
  event: eventSummarySchema.extend({
    privacyType: privacyTypeSchema,
    registrationOpen: z.boolean(),
    registrationClosesAt: iso.nullable(),
    registrationClosedReason: z.string().nullable(),
    registrationManuallyClosed: z.boolean(),
    feedbackOpen: z.boolean(),
    eventUrl: url,
    shortUrl: url.nullable(),
    dailyCheckIn: z.literal(true).optional(),
    checkInDays: z.array(checkInDaySchema).optional(),
  }).strict(),
  counts: eventCountsSchema.nullable(),
  myPermissions: eventPermissionsSchema,
}).strict();

export const guestSchema = z.object({
  rsvpId: z.string(),
  displayName: z.string(),
  email: z.string().nullable(),
  status: rsvpStatusSchema,
  checkedInAt: iso.nullable(),
  registeredAt: iso,
  isGuest: z.boolean(),
  /** TEAM events: the guest's team; absent for solo registrants and individual events. */
  teamName: z.string().optional(),
  /**
   * Per-day check-in: check-in time for each event day checked in so far.
   * What `checkedInAt` means then depends on the endpoint: the guest list and
   * guest detail give the first entry on any day; check-in lookup gives the
   * chosen day's; offline roster rows give `rosterDay`'s.
   */
  dayCheckIns: dayCheckInsSchema.optional(),
  /** Per-day check-in, lookup and roster rows only: the first entry on any day, or null. */
  firstCheckedInAt: iso.nullable().optional(),
}).strict();

const detailSchema = z.object({ label: z.string(), value: z.string() }).strict();

export const guestListDtoSchema = z.object({ guests: z.array(guestSchema), nextCursor: z.string().nullable() }).strict();
export const guestDetailDtoSchema = guestSchema.extend({ answers: z.array(detailSchema) }).strict();
export const undoDtoSchema = z.object({ undoId: z.string() }).strict();

export const checkInResultSchema = z.object({
  rsvpId: z.string(),
  displayName: z.string(),
  email: z.string().nullable(),
  status: rsvpStatusSchema,
  alreadyCheckedIn: z.boolean(),
  checkedInAt: iso.nullable(),
  checkInDetails: z.array(detailSchema),
  registrationDetails: z.array(detailSchema),
  /** TEAM events: the attendee's team; absent for solo registrants. */
  teamName: z.string().optional(),
  /** Per-day check-in: the day this result is about; `alreadyCheckedIn` and `checkedInAt` then describe that day. */
  checkInDay: checkInDaySchema.optional(),
  /** Per-day check-in: the first entry on any day, or null. */
  firstCheckedInAt: iso.nullable().optional(),
  /**
   * Contract 1.2.0, event-group activities only: present (true) when a main
   * entry of the group runs today and this pass has no check-in there today.
   * A note for staff; it never blocks entry.
   */
  notAtMainEntryToday: z.literal(true).optional(),
}).strict();

/*
 * Contract 1.7.0 (docs/FEATURES.md, "On-the-spot registration"): Add walk-in
 * for individual events outside an event group. `available` is false where
 * the event (or this person) can't add walk-ins; then the rest is empty.
 */
export const walkInFormSchema = z.object({
  available: z.boolean(),
  questions: z.array(registrationFieldSchema),
  placesTaken: z.number().int().nullable(),
  capacity: z.number().int().nullable(),
  full: z.boolean(),
  canOverride: z.boolean(),
}).strict();

export const walkInAddedSchema = z.object({
  result: checkInResultSchema,
  placesTaken: z.number().int(),
  capacity: z.number().int().nullable(),
  emailed: z.boolean(),
}).strict();

export const checkInPreviewSchema = checkInResultSchema.extend({
  gate: z.union([
    z.object({ ok: z.literal(true) }).strict(),
    z.object({ ok: z.literal(false), reason: z.string(), needsForce: z.boolean(), blocked: z.boolean().optional() }).strict(),
  ]),
}).strict();

export const lookupDtoSchema = z.object({ rows: z.array(guestSchema) }).strict();

export const checkInStatsDtoSchema = z.object({
  confirmed: z.number().int(),
  /** With per-day check-in: checked in on `checkInDay` (today). */
  checkedIn: z.number().int(),
  recent: z.array(z.object({ rsvpId: z.string(), displayName: z.string(), checkedInAt: iso }).strict()),
  checkInDay: checkInDaySchema.optional(),
  /** Per-day check-in: people checked in on at least one day. */
  checkedInAnyDay: z.number().int().optional(),
  days: z.array(checkInDaySchema.extend({ checkedIn: z.number().int() }).strict()).optional(),
}).strict();

export const rosterDtoSchema = z.object({
  generatedAt: iso,
  /** Per-day check-in: rows' `checkedInAt` is the check-in on `rosterDay`; `dayCheckIns` has every day. */
  dailyCheckIn: z.literal(true).optional(),
  checkInDays: z.array(checkInDaySchema).optional(),
  rosterDay: checkInDayDate.optional(),
  timezone: z.string().optional(),
  checkInDayStartMinute: z.number().int().min(0).max(720).optional(),
  /** True when the event is in an event group (pass QR codes can match); omitted otherwise. */
  isGrouped: z.literal(true).optional(),
  rows: z.array(guestSchema.extend({
    /**
     * Deprecated (1.4.0). Since 1.12.0 this is the registration's check-in
     * code (the value its QR holds), never the ticket token: it only lets
     * staff check the holder in. Match scans by the hashes below instead.
     */
    ticketToken: z.string().regex(/^yyp_t_[A-Za-z0-9_-]{27}$/),
    /** 1.12.0: SHA-256 (lowercase hex) of the registration's check-in code, which its QR holds. */
    scanCodeHash: z.string().regex(/^[0-9a-f]{64}$/),
    /** 1.4.0: SHA-256 (lowercase hex) of the ticket token, which QR codes issued before 1.12.0 hold. The token itself is never sent. */
    ticketTokenHash: z.string().regex(/^[0-9a-f]{64}$/),
    /** Event-group pass QR for a pass registration; omitted otherwise. Deprecated (1.4.0). */
    passScanCode: z.string().optional(),
    /**
     * SHA-256 (lowercase hex) of `passScanCode` for a pass registration.
     * Since 1.12.0 always present: for an ordinary registration it equals
     * `scanCodeHash`, so apps that look `yyp_`-shaped scans up here match
     * ticket check-in codes too.
     */
    passScanCodeHash: z.string().regex(/^[0-9a-f]{64}$/),
    checkInDetails: z.array(detailSchema),
    registrationDetails: z.array(detailSchema),
  }).strict()),
}).strict();

export const syncDtoSchema = z.object({
  syncedIds: z.array(z.string()),
  alreadyCheckedInIds: z.array(z.string()),
  failed: z.array(z.object({ rsvpId: z.string(), error: z.string(), clientMutationId: z.string().optional(), day: checkInDayDate.optional() }).strict()),
  /** Per-day check-in: queued entries that are done (synced or already checked in), by clientMutationId. */
  completedMutationIds: z.array(z.string()).optional(),
}).strict();

/*
 * Contract 1.9.0 (docs/SESSION_CHECK_IN.md, docs/MOBILE_API.md "Check-in
 * lists and rooms"): custom check-in lists and session lists at the signed-in
 * desk. Names, counts, times and the guest's own name and email only, as the
 * web list desk shows; never a ticket token or pass code.
 */

/** A session list's programme session, at live times (delays included). */
export const checkInListSessionSchema = z.object({
  id: z.string(),
  /** The room (programme track) the session is in. */
  trackId: z.string(),
  trackName: z.string(),
  startDateTime: iso,
  endDateTime: iso,
}).strict();

export const checkInListSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Guests must be checked in at entry (on the list's day, for per-day events) before this list. */
  requiresEntryCheckIn: z.boolean(),
  /** Per-day check-in: the day this list belongs to, or null for any day. */
  eventDay: checkInDayDate.nullable(),
  /** Guests checked in to the list. */
  collected: z.number().int(),
  /** Confirmed guests, or those already checked in at entry when the list requires it. */
  eligible: z.number().int(),
  /** Set on a session list; null on the organiser's own lists. */
  session: checkInListSessionSchema.nullable(),
}).strict();

/** A session as room mode sees it: scans go to it from `opensAt` (15 minutes before its live start) to its live end. */
export const roomSessionSchema = z.object({
  listId: z.string(),
  sessionId: z.string(),
  title: z.string(),
  startDateTime: iso,
  endDateTime: iso,
  opensAt: iso,
}).strict();

export const checkInRoomSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** The session a scan in this room goes to now (when the response was made), or null. */
  current: roomSessionSchema.nullable(),
  /** The next session to open in this room, or null. */
  next: roomSessionSchema.nullable(),
}).strict();

export const checkInListsDtoSchema = z.object({
  generatedAt: iso,
  /** Open lists: the organiser's own (in their order), then session lists by live start. */
  lists: z.array(checkInListSchema),
  /** Rooms with at least one tracked, published session, in programme order. */
  rooms: z.array(checkInRoomSchema),
}).strict();

export const listCheckInResultSchema = z.object({
  listId: z.string(),
  listName: z.string(),
  rsvpId: z.string(),
  displayName: z.string(),
  email: z.string().nullable(),
  status: rsvpStatusSchema,
  alreadyCheckedIn: z.boolean(),
  /** When the guest was checked in to the list (the earlier time when `alreadyCheckedIn`). */
  checkedInAt: iso,
  /** Entry check-in, unchanged by list check-ins; for per-day events, entry on the list's day (or today). */
  entryCheckedInAt: iso.nullable(),
  /** "Checked in to Swag" or "Already checked in to Swag at 10:42", in the event's time zone. */
  message: z.string(),
  /** Room check-in only: the session the server chose for this scan. */
  session: z.object({ id: z.string(), title: z.string() }).strict().optional(),
}).strict();

export const listGuestSchema = z.object({
  rsvpId: z.string(),
  displayName: z.string(),
  email: z.string().nullable(),
  status: rsvpStatusSchema,
  entryCheckedInAt: iso.nullable(),
  listCheckedInAt: iso.nullable(),
}).strict();

export const listLookupDtoSchema = z.object({ rows: z.array(listGuestSchema) }).strict();

export const listRosterGuestSchema = listGuestSchema.extend({
  /** Counted in the list's `eligible` number. */
  eligible: z.boolean(),
}).strict();

export const listRosterDtoSchema = z.object({
  guests: z.array(listRosterGuestSchema),
  nextCursor: z.string().nullable(),
  /** Filter counts under the current search; first page only (null with a cursor). */
  counts: z.object({ all: z.number().int(), collected: z.number().int(), notCollected: z.number().int() }).strict().nullable(),
}).strict();

export const broadcastsMetaDtoSchema = z.object({
  templates: z.array(z.object({
    id: z.string(),
    group: z.string(),
    name: z.string(),
    description: z.string(),
    subject: z.string(),
    bodyHtml: z.string(),
    audience: z.object({ statuses: z.array(rsvpStatusSchema), attendance: attendanceSchema }).strict(),
  }).strict()),
  designs: z.array(z.object({ id: z.string(), label: z.string(), description: z.string() }).strict()),
  placeholders: z.array(z.string()),
  history: z.array(z.object({
    id: z.string(),
    subject: z.string(),
    design: z.string(),
    audience: z.object({ statuses: z.array(rsvpStatusSchema), attendance: attendanceSchema }).strict(),
    recipientCount: z.number().int(),
    sentAt: iso,
    bodyHtml: z.string(),
  }).strict()),
}).strict();

export const broadcastCountDtoSchema = z.object({ count: z.number().int() }).strict();
export const broadcastPreviewDtoSchema = z.object({ subject: z.string(), html: z.string(), text: z.string() }).strict();
export const broadcastTestDtoSchema = z.object({ to: z.string() }).strict();
export const broadcastSendDtoSchema = z.object({ broadcastId: z.string(), recipientCount: z.number().int() }).strict();

export const scheduleSpeakerSchema = z.object({
  id: z.string(),
  name: z.string(),
  headline: z.string().nullable(),
  organisation: z.string().nullable(),
  photoUrl: z.string().nullable(),
}).strict();

export const scheduleDtoSchema = z.object({
  generatedAt: iso,
  tracks: z.array(z.object({
    id: z.string().nullable(),
    name: z.string(),
    sessions: z.array(z.object({
      id: z.string(),
      title: z.string(),
      type: z.string(),
      visibility: z.enum(["DRAFT", "PUBLISHED", "HIDDEN"]),
      startDateTime: iso,
      endDateTime: iso,
      delayMinutes: z.number().int(),
      /** Planned times shifted by the delays of earlier sessions in the track, as on the public page. */
      effectiveStartDateTime: iso,
      effectiveEndDateTime: iso,
      speakers: z.array(scheduleSpeakerSchema),
    }).strict()),
  }).strict()),
}).strict();

export const feedbackStateDtoSchema = z.object({ open: z.boolean() }).strict();
export const registrationStateDtoSchema = z.object({
  registrationOpen: z.boolean(),
  registrationClosesAt: iso.nullable(),
  registrationClosedReason: z.string().nullable(),
  registrationManuallyClosed: z.boolean(),
}).strict();

/* ---------- Teams (organiser) ---------- */

export const organiserTeamSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: rsvpStatusSchema,
  size: z.number().int(),
  minSize: z.number().int().nullable(),
  maxSize: z.number().int().nullable(),
  /** Below the event's minimum team size; such a team cannot be approved. */
  incomplete: z.boolean(),
  lookingForMembers: z.boolean(),
  leaderDisplayName: z.string().nullable(),
  members: z.array(z.object({ rsvpId: z.string(), displayName: z.string(), isLeader: z.boolean(), checkedIn: z.boolean() }).strict()),
}).strict();

export const teamFilterCountsSchema = z.object({
  ALL: z.number().int(),
  CONFIRMED: z.number().int(),
  WAITLISTED: z.number().int(),
  PENDING_APPROVAL: z.number().int(),
  REJECTED: z.number().int(),
  INCOMPLETE: z.number().int(),
  LOOKING: z.number().int(),
}).strict();

export const teamListDtoSchema = z.object({
  teams: z.array(organiserTeamSchema),
  nextCursor: z.string().nullable(),
  counts: teamFilterCountsSchema,
}).strict();

/* ---------- Judging (judge workspace) ---------- */

export const judgingCriterionSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  weight: z.number().int(),
  maxScore: z.number().int(),
}).strict();

export const myReviewStatusSchema = z.enum(["NONE", "DRAFT", "SUBMITTED"]);

/** A project as a judge sees it: content and the entrant's display name only. */
export const judgeSubmissionSchema = z.object({
  id: z.string(),
  title: z.string(),
  summary: z.string(),
  links: z.object({ repo: url.nullable(), demo: url.nullable(), video: url.nullable() }).strict(),
  /** Team name, or a solo entrant's first name and last initial. */
  entrantName: z.string(),
  /** Present only for a team entrant. */
  teamName: z.string().optional(),
  myReview: z.object({ status: myReviewStatusSchema, scoredCriteria: z.number().int() }).strict(),
}).strict();

export const judgeCountsSchema = z.object({
  all: z.number().int(),
  todo: z.number().int(),
  inProgress: z.number().int(),
  reviewed: z.number().int(),
}).strict();

export const judgeSubmissionListDtoSchema = z.object({
  judgingStatus: judgingStatusSchema,
  submissions: z.array(judgeSubmissionSchema),
  nextCursor: z.string().nullable(),
  counts: judgeCountsSchema,
}).strict();

export const judgingCriteriaDtoSchema = z.object({
  judgingStatus: judgingStatusSchema,
  criteria: z.array(judgingCriterionSchema),
}).strict();

export const judgeSubmissionDetailDtoSchema = z.object({
  judgingStatus: judgingStatusSchema,
  criteria: z.array(judgingCriterionSchema),
  submission: judgeSubmissionSchema,
  myScores: z.array(z.object({ criterionId: z.string(), score: z.number().int() }).strict()),
  /** This judge's own private comment (null before one is saved). */
  myComment: z.string().nullable(),
  mySubmittedAt: iso.nullable(),
}).strict();

export const judgeNextDtoSchema = z.object({
  next: judgeSubmissionDetailDtoSchema.nullable(),
  remaining: z.number().int(),
}).strict();

export const judgeScoresSavedDtoSchema = z.object({
  scored: z.number().int(),
  total: z.number().int(),
  myReview: z.object({ status: myReviewStatusSchema, scoredCriteria: z.number().int() }).strict(),
}).strict();

export type UserDto = z.infer<typeof userDtoSchema>;
export type EventSummaryDto = z.infer<typeof eventSummarySchema>;
export type EventGroupLinkDto = z.infer<typeof eventGroupLinkSchema>;
export type GuestDto = z.infer<typeof guestSchema>;
export type EventPermissionsDto = z.infer<typeof eventPermissionsSchema>;
export type EventCountsDto = z.infer<typeof eventCountsSchema>;
export type RegistrationFieldDto = z.infer<typeof registrationFieldSchema>;
export type MyTeamDto = z.infer<typeof myTeamSchema>;
export type AgendaDto = z.infer<typeof agendaDtoSchema>;
export type OrganiserTeamMobileDto = z.infer<typeof organiserTeamSchema>;
export type JudgeSubmissionMobileDto = z.infer<typeof judgeSubmissionSchema>;
