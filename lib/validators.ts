import { BroadcastAttendanceFilter, EventPrivacyType, EventStatus, RegistrationMode, RsvpStatus, SoloPolicy } from "@prisma/client";
import { ATTENDANCE_NOTE_MAX } from "@/lib/attendanceCheck";
import { z } from "@/lib/zod";
import { submittedAnswersSchema } from "@/lib/registrationFields";
import { isValidTimeZone, zonedInputToIso } from "@/lib/timeZone";
import { isReservedEventSlug } from "@/lib/slug";
import { isSupportedRecurrenceRule } from "@/lib/recurrence";
import { isUploadedImageUrl } from "@/lib/uploadUrl";
import { BROADCAST_DESIGN_IDS, DEFAULT_BROADCAST_DESIGN } from "@/lib/email/broadcastDesigns";
import { BROADCAST_BODY_MAX, BROADCAST_STARTER_TEMPLATES, BROADCAST_SUBJECT_MAX } from "@/lib/broadcastTemplate";

const slugRegex = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const httpUrlSchema = z
  .string()
  .url()
  .refine((value) => {
    try {
      const protocol = new URL(value).protocol;
      return protocol === "http:" || protocol === "https:";
    } catch {
      return false;
    }
  }, "Only HTTP and HTTPS URLs are allowed");
const optionalHttpUrlSchema = httpUrlSchema.optional().or(z.literal(""));
const timeZoneSchema = z
  .string()
  .trim()
  .min(1, "Timezone is required")
  .max(64)
  .refine(isValidTimeZone, "Select a valid IANA timezone");
/** `YYYY-MM-DDTHH:mm[:ss[.sss]]` with no `Z` or UTC offset: a wall-clock time. */
const ZONELESS_DATETIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::00(?:\.0+)?)?$/;

/**
 * Reads wall-clock date-time strings (a `datetime-local` value with no `Z` or
 * offset) in the payload's own `timezone`, never in the server's clock, so a
 * UTC container stores an Asia/Kolkata 19:00 start as 13:30Z. Instants that
 * carry a `Z` or offset, and Date objects, pass through unchanged; a local
 * time that does not exist in the timezone (a DST gap) fails validation.
 */
function withZonedDateTimes<T extends z.ZodType>(keys: readonly string[], schema: T) {
  return z.preprocess((input) => {
    if (!input || typeof input !== "object" || Array.isArray(input)) return input;
    const record = input as Record<string, unknown>;
    const timeZone = typeof record.timezone === "string" ? record.timezone.trim() : "";
    if (!timeZone || !isValidTimeZone(timeZone)) return input;
    let output = record;
    for (const key of keys) {
      const value = record[key];
      if (typeof value !== "string") continue;
      const match = value.trim().match(ZONELESS_DATETIME);
      if (!match) continue;
      output = { ...output, [key]: zonedInputToIso(match[1], timeZone) ?? "invalid-local-time" };
    }
    return output;
  }, schema);
}

const coverImageUrlSchema = z
  .union([
    z.string().refine(isUploadedImageUrl, "Invalid uploaded image URL"),
    z.literal(""),
  ])
  .optional();
const eventPageLogoUrlSchema = z
  .union([
    z.string().refine(isUploadedImageUrl, "Invalid uploaded image URL"),
    z.literal(""),
    z.null(),
  ])
  .optional();

/** A scheme or a `www.` host: never part of a name, and the start of a link in an email or a chat. */
const NAME_LINK_MARKER = /:\/\/|www\./i;

/**
 * A name already stored on an account (signed-in registration with no new
 * name typed): the shape rules only. A stored name with a web address is
 * still never printed in an email (lib/email/personName.ts).
 */
export function isValidStoredAttendeeName(value: string) {
  return value.length <= 200 && /\p{L}/u.test(value) && !/[<>\u0000-\u001F\u007F]/.test(value);
}

/**
 * An attendee name as typed on a form (guest and signed-in registration, a
 * teammate, a group booking's people and contact, an organiser's manual add).
 * Names are printed in emails sent to addresses nobody verified, so a web
 * address is refused (compatibility forms such as full-width letters fold
 * first); lib/email/personName.ts decides what an email prints.
 */
export function isValidAttendeeName(value: string) {
  return (
    value.length <= 200 &&
    /\p{L}/u.test(value) &&
    !/[<>\u0000-\u001F\u007F]/.test(value) &&
    !NAME_LINK_MARKER.test(value.normalize("NFKC"))
  );
}

const attendeeNameSchema = z
  .string()
  .trim()
  .min(1, "Name is required")
  .max(200, "Name must be at most 200 characters")
  .refine((value) => !NAME_LINK_MARKER.test(value.normalize("NFKC")), "A name can't contain a web address")
  .refine(isValidAttendeeName, "Enter a valid name");

/** Upper bound for `teamMaxSize`; keeps a single unit from swallowing an event. */
export const TEAM_MAX_SIZE_LIMIT = 100;
export const TEAM_NAME_MAX_LENGTH = 60;
export const SEEKER_HEADLINE_MAX_LENGTH = 120;
export const SEEKER_MAX_SKILLS = 8;
export const SEEKER_SKILL_MAX_LENGTH = 30;

const emptyToUndefined = (value: unknown) =>
  value === "" || value === null ? undefined : value;

const optionalTeamSize = z.preprocess((value) => {
  if (value === "" || value === null || value === undefined) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : value;
}, z.number().int("Team size must be a whole number").min(1).max(TEAM_MAX_SIZE_LIMIT).optional());

/**
 * Team registration settings shared by the one-off event create and update
 * schemas. On update every field is optional: an omitted `registrationMode`
 * leaves all four settings untouched, so older forms cannot reset them.
 */
const teamSettingsFields = {
  registrationMode: z.preprocess(emptyToUndefined, z.nativeEnum(RegistrationMode).optional()),
  teamMinSize: optionalTeamSize,
  teamMaxSize: optionalTeamSize,
  soloPolicy: z.preprocess(emptyToUndefined, z.nativeEnum(SoloPolicy).optional()),
};

function validateTeamSettings(
  data: { registrationMode?: RegistrationMode; teamMinSize?: number; teamMaxSize?: number },
  ctx: z.RefinementCtx,
) {
  if (data.registrationMode !== RegistrationMode.TEAM) return;
  if (data.teamMaxSize == null) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["teamMaxSize"], message: "Set a maximum team size." });
    return;
  }
  if (data.teamMaxSize < 2) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["teamMaxSize"], message: "Teams need room for at least 2 people." });
  }
  if (data.teamMinSize != null && data.teamMinSize > data.teamMaxSize) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["teamMinSize"], message: "Minimum team size cannot be above the maximum." });
  }
}

/**
 * The stored team settings for a validated create/update payload. INDIVIDUAL
 * events keep no sizes; `null` means "leave the settings unchanged".
 */
export function normalizedTeamSettings(data: {
  registrationMode?: RegistrationMode;
  teamMinSize?: number;
  teamMaxSize?: number;
  soloPolicy?: SoloPolicy;
}): { registrationMode: RegistrationMode; teamMinSize: number | null; teamMaxSize: number | null; soloPolicy: SoloPolicy } | null {
  if (data.registrationMode === undefined) return null;
  if (data.registrationMode === RegistrationMode.INDIVIDUAL) {
    return { registrationMode: RegistrationMode.INDIVIDUAL, teamMinSize: null, teamMaxSize: null, soloPolicy: SoloPolicy.SOLO_ALLOWED };
  }
  return {
    registrationMode: RegistrationMode.TEAM,
    teamMinSize: data.teamMinSize ?? null,
    teamMaxSize: data.teamMaxSize ?? null,
    soloPolicy: data.soloPolicy ?? SoloPolicy.SOLO_ALLOWED,
  };
}

const seriesTeamMessage = "Team registration is only available for one-off events.";
const refusedForSeries = z.preprocess(
  emptyToUndefined,
  z.undefined({ error: seriesTeamMessage }),
);

/** Recurring series stay individual: any team setting is refused, not ignored. */
const seriesTeamSettingsRefusal = {
  registrationMode: z.preprocess(
    emptyToUndefined,
    z.literal(RegistrationMode.INDIVIDUAL, { error: seriesTeamMessage }).optional(),
  ),
  teamMinSize: refusedForSeries,
  teamMaxSize: refusedForSeries,
  soloPolicy: refusedForSeries,
};

function isValidTeamName(value: string) {
  return /[\p{L}\p{N}]/u.test(value) && !/[<>\u0000-\u001F\u007F]/.test(value);
}

export const teamNameSchema = z
  .string()
  .trim()
  .min(1, "Team name is required")
  .max(TEAM_NAME_MAX_LENGTH, `Team name must be at most ${TEAM_NAME_MAX_LENGTH} characters`)
  .transform((value) => value.replace(/\s+/g, " "))
  .refine(isValidTeamName, "Enter a valid team name");

/** Case- and spacing-insensitive key behind the per-event unique team name. */
export function teamNameKey(name: string) {
  return name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

/** Join links and management links carry 43-character base64url tokens. */
export const teamTokenSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{32,128}$/, "Invalid link");

/** Shape of an RSVP check-in (ticket) token, as validated by the ticket page. */
export const ticketTokenSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{8,128}$/, "Invalid ticket");

const seekerSkillsSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1)
      .max(SEEKER_SKILL_MAX_LENGTH, `Each skill must be at most ${SEEKER_SKILL_MAX_LENGTH} characters`)
      .refine((value) => !/[<>\u0000-\u001F\u007F]/.test(value), "Enter a valid skill"),
  )
  .max(SEEKER_MAX_SKILLS, `Add up to ${SEEKER_MAX_SKILLS} skills`)
  .transform((skills) => {
    const seen = new Set<string>();
    return skills.filter((skill) => {
      const key = skill.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  });

/** "Looking for a team" profile fields (headline and skills). */
export const seekerProfileFieldsSchema = z
  .object({
    headline: z
      .string()
      .trim()
      .min(1, "Add a short headline")
      .max(SEEKER_HEADLINE_MAX_LENGTH, `Keep the headline under ${SEEKER_HEADLINE_MAX_LENGTH} characters`)
      .refine((value) => !/[<>\u0000-\u001F\u007F]/.test(value), "Enter a valid headline"),
    skills: seekerSkillsSchema.optional().default([]),
  })
  .strict();

/**
 * How a registration on a TEAM event is made. Parsed separately from the RSVP
 * body by the web registration route and passed to `submitRsvpCore` in its
 * options, so API clients that only send the RSVP body always register solo.
 */
export const teamRegistrationIntentSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("create"), name: teamNameSchema }).strict(),
  z.object({ mode: z.literal("join"), joinToken: teamTokenSchema }).strict(),
  z.object({ mode: z.literal("solo"), seeker: seekerProfileFieldsSchema.optional() }).strict(),
]);
export type TeamRegistrationIntent = z.infer<typeof teamRegistrationIntentSchema>;

/** Leader adds a member by name and email from the team page. */
export const addTeamMemberSchema = z
  .object({
    name: attendeeNameSchema,
    email: z.string().trim().email("Valid email required").max(320),
  })
  .strict();

/** Seeker profile edit from the ticket page (ticket token proves ownership). */
export const upsertSeekerProfileSchema = seekerProfileFieldsSchema.extend({
  visible: z.boolean().optional().default(true),
});

export const renameTeamSchema = z.object({ name: teamNameSchema }).strict();

const registrationCutoffSchema = {
  registrationClosesAt: z.preprocess(
    (value) => (value === "" || value == null ? undefined : value),
    z.coerce.date().optional(),
  ),
  registrationLeadMinutes: z.preprocess(
    (value) => (value === "" || value == null ? undefined : Number(value)),
    z.number().int().min(0).max(525_600).optional(),
  ),
};

function validateEventScheduleAndLocation(
  data: {
    startDateTime: Date;
    endDateTime: Date;
    isOnline: boolean;
    location: string;
  },
  ctx: z.RefinementCtx,
  { requireFutureStart = true }: { requireFutureStart?: boolean } = {},
) {
  if (requireFutureStart && data.startDateTime < new Date()) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["startDateTime"],
      message: "Start time must be now or in the future",
    });
  }
  if (data.endDateTime <= data.startDateTime) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["endDateTime"],
      message: "End must be after start",
    });
  }
  if (data.isOnline) {
    if (!httpUrlSchema.safeParse(data.location).success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["location"],
        message: "Enter a valid HTTP(S) online meeting URL",
      });
    }
  } else if (data.location.trim().length < 3) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["location"],
      message: "Enter a physical location of at least 3 characters",
    });
  }
}

/**
 * The organisation (and event) an image upload Server Action targets, read
 * from its FormData. Only shape-checked here (a NUL is refused through
 * `@/lib/zod`); the action still resolves and authorises both.
 */
export const uploadTargetSchema = z.object({
  organisationSlug: z.string().trim().max(128),
  eventId: z.string().trim().max(128),
});

/** The candidate slug of the organisation-creation availability check. */
export const slugCandidateSchema = z.string().trim().toLowerCase().max(128);

export const createOrganisationSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(120),
  slug: z
    .string()
    .trim()
    .min(2, "Slug must be at least 2 characters")
    .max(64)
    .regex(slugRegex, "Use lowercase letters, numbers, and single hyphens"),
  description: z.string().trim().max(2000).optional().default(""),
  logoUrl: z.literal(""),
});

export const updateOrganisationSchema = z.object({
  organisationSlug: z.string().trim().min(1),
  name: z.string().trim().min(1, "Name is required").max(120),
  description: z.string().trim().max(2000).optional().default(""),
  logoUrl: z
    .string()
    .refine(isUploadedImageUrl, "Invalid uploaded image URL")
    .or(z.literal("")),
});

export const createEventSchema = withZonedDateTimes(
  ["startDateTime", "endDateTime", "registrationClosesAt"],
  z
    .object({
      organisationSlug: z.string().trim().min(1),
      title: z.string().trim().min(1, "Title is required").max(200),
      description: z.string().trim().max(10000).optional(),
      aboutHtml: z.string().max(50_000),
      tags: z
        .preprocess(
          (v) => {
            const raw = String(v ?? "");
            const parts = raw
              .split(/[,\n]/g)
              .map((s) => s.trim().toLowerCase())
              .map((s) => s.replace(/\s+/g, " "))
              .filter(Boolean)
              .slice(0, 12);
            return Array.from(new Set(parts));
          },
          z.array(z.string().min(1).max(32)).optional(),
        )
        .optional(),
      coverImageUrl: coverImageUrlSchema,
      showRegistrationCount: z
        .preprocess((v) => v === true || v === "true" || v === "on", z.boolean())
        .optional()
        .default(true),
      startDateTime: z.coerce.date(),
      endDateTime: z.coerce.date(),
      timezone: timeZoneSchema,
      location: z.string().trim().max(500).optional().default(""),
      mapLinkUrl: optionalHttpUrlSchema,
      isOnline: z.preprocess(
        (v) => v === true || v === "true" || v === "on",
        z.boolean(),
      ),
      capacity: z.preprocess((v) => {
        if (v === "" || v === null || v === undefined) return undefined;
        const n = Number(v);
        return Number.isFinite(n) ? n : undefined;
      }, z.number().int().positive().optional()),
      status: z.nativeEnum(EventStatus).optional().default(EventStatus.DRAFT),
      privacyType: z
        .nativeEnum(EventPrivacyType)
        .optional()
        .default(EventPrivacyType.PUBLIC),
      ...registrationCutoffSchema,
      ...teamSettingsFields,
    })
    .superRefine((data, ctx) => {
      validateEventScheduleAndLocation(data, ctx);
      validateTeamSettings(data, ctx);
      if (data.registrationClosesAt && data.registrationLeadMinutes != null)
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["registrationClosesAt"],
          message: "Choose one registration cutoff mode.",
        });
      if (
        data.registrationClosesAt &&
        data.registrationClosesAt > data.startDateTime
      )
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["registrationClosesAt"],
          message: "Registration must close on or before the event starts.",
        });
      if (
        data.registrationLeadMinutes != null &&
        data.registrationLeadMinutes * 60_000 >
          data.startDateTime.getTime() - Date.now()
      )
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["registrationLeadMinutes"],
          message: "Registration cutoff cannot be before now.",
        });
    }),
);

const rsvpTargetBase = z
  .object({
    orgSlug: z.string().trim().min(1),
    eventSlug: z.string().trim().optional(),
    eventInstanceId: z.string().trim().optional(),
  })
  .refine(
    (d) => Boolean(d.eventSlug?.length) !== Boolean(d.eventInstanceId?.length),
    { message: "Event or instance is required.", path: ["eventSlug"] },
  );

export const rsvpGuestSchema = rsvpTargetBase.extend({
  guestEmail: z.string().trim().email("Valid email required"),
  name: attendeeNameSchema,
  answers: submittedAnswersSchema.optional().default({}),
});

export const rsvpLoggedInSchema = rsvpTargetBase.extend({
  name: attendeeNameSchema.optional().or(z.literal("")),
  answers: submittedAnswersSchema.optional().default({}),
});

/** Children one parent may register with them (Event/EventGroup CHECK constraints keep the setting in 1..10). */
export const MAX_CHILDREN_PER_REGISTRATION = 10;

/**
 * A parent registering their own children in the same form
 * (docs/FEATURES.md, "Registering children"). Parsed by the web route only:
 * the mobile API does not take children, so its contract is unchanged.
 * Each child is a name; the parent agrees to the guardian consent once.
 */
export const childRegistrationSchema = z
  .object({
    children: z
      .array(z.object({ name: attendeeNameSchema }).strict())
      .max(MAX_CHILDREN_PER_REGISTRATION, `Register at most ${MAX_CHILDREN_PER_REGISTRATION} children at once.`),
    guardianConsent: z.boolean().optional().default(false),
  })
  .strict();
export type ChildRegistration = z.infer<typeof childRegistrationSchema>;

/** An organisation admin adding a guest RSVP from the attendee dashboard. */
export const manualRsvpSchema = z.object({
  organisationSlug: z.string().trim().min(1),
  eventId: z.string().trim().min(1),
  guestEmail: z.string().trim().email("Valid email required"),
  name: attendeeNameSchema,
  answers: submittedAnswersSchema.optional().default({}),
});

/** An organisation admin editing an existing RSVP registration. */
export const updateRsvpRegistrationSchema = z
  .object({
    organisationSlug: z.string().trim().min(1),
    eventId: z.string().trim().optional(),
    eventInstanceId: z.string().trim().optional(),
    rsvpId: z.string().trim().min(1),
    name: attendeeNameSchema.optional().or(z.literal("")),
    guestEmail: z
      .string()
      .trim()
      .email("Valid email required")
      .optional()
      .or(z.literal("")),
    answers: submittedAnswersSchema.optional().default({}),
  })
  .refine(
    (d) => Boolean(d.eventId?.length) !== Boolean(d.eventInstanceId?.length),
    { message: "Event or instance is required.", path: ["eventId"] },
  );

/**
 * One venue coordinate in decimal degrees (docs/WALLET_PASSES.md). Omitted
 * (older forms, the mobile app) leaves the stored value untouched; an empty
 * value clears it.
 */
function coordinateInput(min: number, max: number, label: string) {
  return z.preprocess(
    (v) => {
      if (v === undefined) return undefined;
      if (v === null) return null;
      const text = String(v).trim();
      if (!text) return null;
      return /^[+-]?\d{1,3}(?:\.\d{1,10})?$/.test(text) ? Number(text) : Number.NaN;
    },
    z
      .number({ error: `Enter the ${label} in decimal degrees, for example ${label === "latitude" ? "51.5072" : "-0.1276"}.` })
      .min(min, `The ${label} must be between ${min} and ${max}.`)
      .max(max, `The ${label} must be between ${min} and ${max}.`)
      .nullable()
      .optional(),
  );
}

export const updateEventSchema = withZonedDateTimes(
  ["startDateTime", "endDateTime", "registrationClosesAt"],
  z
    .object({
      organisationSlug: z.string().trim().min(1),
      eventId: z.string().trim().min(1),
      title: z.string().trim().min(1, "Title is required").max(200),
      description: z.string().trim().max(10000).optional(),
      tags: z
        .preprocess(
          (v) => {
            const raw = String(v ?? "");
            const parts = raw
              .split(/[,\n]/g)
              .map((s) => s.trim().toLowerCase())
              .map((s) => s.replace(/\s+/g, " "))
              .filter(Boolean)
              .slice(0, 12);
            return Array.from(new Set(parts));
          },
          z.array(z.string().min(1).max(32)).optional(),
        )
        .optional(),
      coverImageUrl: coverImageUrlSchema,
      showRegistrationCount: z
        .preprocess((v) => v === true || v === "true" || v === "on", z.boolean())
        .optional()
        .default(true),
      startDateTime: z.coerce.date(),
      endDateTime: z.coerce.date(),
      timezone: timeZoneSchema,
      location: z.string().trim().max(500).optional().default(""),
      mapLinkUrl: optionalHttpUrlSchema,
      latitude: coordinateInput(-90, 90, "latitude"),
      longitude: coordinateInput(-180, 180, "longitude"),
      isOnline: z.preprocess(
        (v) => v === true || v === "true" || v === "on",
        z.boolean(),
      ),
      capacity: z.preprocess((v) => {
        if (v === "" || v === null || v === undefined) return undefined;
        const n = Number(v);
        return Number.isFinite(n) ? n : undefined;
      }, z.number().int().positive().optional()),
      status: z.nativeEnum(EventStatus),
      privacyType: z.nativeEnum(EventPrivacyType),
      /** Only meaningful with APPROVAL_REQUIRED: list the event publicly while approving each sign-up. */
      listedPublicly: z
        .preprocess((v) => v === true || v === "true" || v === "on", z.boolean())
        .optional()
        .default(false),
      pageTagline: z.string().trim().max(240).optional(),
      pageLogoUrl: eventPageLogoUrlSchema,
      pageAboutHtml: z.string().max(50_000).optional(),
      /**
       * Parents may also register their own children (docs/FEATURES.md,
       * "Registering children"). Omitted (older forms, the mobile app)
       * leaves the stored settings untouched.
       */
      allowChildren: z.preprocess((v) => (v === undefined || v === "" ? undefined : v === true || v === "true" || v === "on"), z.boolean().optional()),
      maxChildrenPerRegistration: z.preprocess(
        (v) => (v === "" || v === null || v === undefined ? undefined : Number(v)),
        z.number({ error: "Enter how many children one parent can register." }).int("Enter a whole number.").min(1, "Allow at least 1 child.").max(MAX_CHILDREN_PER_REGISTRATION, `Allow at most ${MAX_CHILDREN_PER_REGISTRATION} children.`).optional(),
      ),
      ...registrationCutoffSchema,
      ...teamSettingsFields,
    })
    .superRefine((data, ctx) => {
      // Live and past events stay editable; updateEvent refuses a start moved into the past.
      validateEventScheduleAndLocation(data, ctx, { requireFutureStart: false });
      validateTeamSettings(data, ctx);
      // Venue coordinates are a pair (CHECK Event_venue_coordinates).
      if ((data.latitude == null) !== (data.longitude == null))
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [data.latitude == null ? "latitude" : "longitude"],
          message: "Enter both the latitude and the longitude, or leave both empty.",
        });
      if (data.registrationClosesAt && data.registrationLeadMinutes != null)
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["registrationClosesAt"],
          message: "Choose one registration cutoff mode.",
        });
      if (
        data.registrationClosesAt &&
        data.registrationClosesAt > data.startDateTime
      )
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["registrationClosesAt"],
          message: "Registration must close on or before the event starts.",
        });
    }),
);

export const deleteEventSchema = z.object({
  organisationSlug: z.string().trim().min(1),
  eventId: z.string().trim().min(1),
});

export const updateEventSlugSchema = z.object({
  organisationSlug: z.string().trim().min(1),
  eventId: z.string().trim().min(1),
  slug: z
    .string()
    .trim()
    .min(2, "Slug must be at least 2 characters")
    .max(64)
    .regex(slugRegex, "Use lowercase letters, numbers, and single hyphens")
    .refine((value) => !isReservedEventSlug(value), "That address is reserved. Choose another."),
});

export const cloneEventSchema = z.object({
  organisationSlug: z.string().trim().min(1),
  eventId: z.string().trim().min(1),
});

export const updateMemberRoleSchema = z.object({
  organisationSlug: z.string().trim().min(1),
  targetUserId: z.string().trim().min(1),
  role: z.enum(["ADMIN", "MEMBER"]),
  /** A custom role for the Member role (docs/PERMISSIONS.md#custom-roles); null or absent for none. */
  customRoleId: z.string().trim().min(1).max(128).nullish(),
});

export const removeMemberSchema = z.object({
  organisationSlug: z.string().trim().min(1),
  targetUserId: z.string().trim().min(1),
});

export const createOrgInviteSchema = z.object({
  organisationSlug: z.string().trim().min(1),
  /** Owner only: the custom role the new member joins with. */
  customRoleId: z.string().trim().min(1).max(128).nullish(),
});

export const revokeOrgInviteSchema = z.object({
  organisationSlug: z.string().trim().min(1),
  inviteId: z.string().trim().min(1),
});

export const deleteRsvpSchema = z
  .object({
    organisationSlug: z.string().trim().min(1),
    /** Removing a parent's registration also removes their children's; the organiser confirmed it (HAS_CHILDREN otherwise). */
    withChildren: z.boolean().optional(),
    eventId: z.string().trim().optional(),
    eventInstanceId: z.string().trim().optional(),
    rsvpId: z.string().trim().min(1),
  })
  .refine(
    (d) => Boolean(d.eventId?.length) !== Boolean(d.eventInstanceId?.length),
    { message: "Event or instance is required.", path: ["eventId"] },
  );

export const restoreRsvpSchema = z.object({
  organisationSlug: z.string().trim().min(1),
  undoId: z.string().trim().min(1),
});

export const deleteOrganisationSchema = z.object({
  organisationSlug: z.string().trim().min(1),
});

const orgScoped = z.object({
  organisationSlug: z.string().trim().min(1),
});

export const rsvpTransitionSchema = orgScoped
  .extend({
    rsvpId: z.string().trim().min(1),
    /**
     * Act on this one person only. By default an approve, decline, promote or
     * re-accept acts on the person's whole family (a parent and the children
     * they registered, docs/FEATURES.md "Registering children").
     */
    onlyThisPerson: z.boolean().optional(),
    eventId: z.string().trim().optional(),
    eventInstanceId: z.string().trim().optional(),
  })
  .refine(
    (d) => Boolean(d.eventId?.length) !== Boolean(d.eventInstanceId?.length),
    { message: "Event or instance is required.", path: ["eventId"] },
  );

export const addEventInviteSchema = orgScoped.extend({
  eventId: z.string().trim().min(1),
  email: z.string().trim().email("Valid email required"),
});

export const removeEventInviteSchema = orgScoped.extend({
  inviteId: z.string().trim().min(1),
  eventId: z.string().trim().min(1),
});

export const addSeriesInviteSchema = orgScoped.extend({
  eventSeriesId: z.string().trim().min(1),
  email: z.string().trim().email("Valid email required"),
});

export const removeSeriesInviteSchema = orgScoped.extend({
  inviteId: z.string().trim().min(1),
  eventSeriesId: z.string().trim().min(1),
});

export const createSeriesSchema = withZonedDateTimes(
  ["anchorStartDateTime", "anchorEndDateTime"],
  z
    .object({
      organisationSlug: z.string().trim().min(1),
      title: z.string().trim().min(1, "Title is required").max(200),
      description: z.string().trim().max(10000).optional().default(""),
      anchorStartDateTime: z.coerce.date(),
      anchorEndDateTime: z.coerce.date(),
      rruleLine: z
        .string()
        .trim()
        .min(1, "Recurrence rule is required")
        .max(2048)
        .refine((value) => !/[\r\n]/.test(value), "Use a single RRULE line")
        .refine(
          isSupportedRecurrenceRule,
          "Use FREQ=DAILY, WEEKLY, MONTHLY or YEARLY with INTERVAL, COUNT, UNTIL, BYDAY, BYMONTHDAY, BYMONTH, BYSETPOS or WKST",
        ),
      timezone: timeZoneSchema,
      capacity: z.preprocess((v) => {
        if (v === "" || v === null || v === undefined) return undefined;
        const n = Number(v);
        return Number.isFinite(n) ? n : undefined;
      }, z.number().int().positive().optional()),
      status: z.nativeEnum(EventStatus).optional().default(EventStatus.DRAFT),
      privacyType: z
        .nativeEnum(EventPrivacyType)
        .optional()
        .default(EventPrivacyType.PUBLIC),
      ...seriesTeamSettingsRefusal,
    })
    .refine((d) => d.anchorEndDateTime > d.anchorStartDateTime, {
      message: "End must be after start",
      path: ["anchorEndDateTime"],
    })
    .refine(
      (d) =>
        d.anchorEndDateTime.getTime() - d.anchorStartDateTime.getTime() <=
        2_147_483_647,
      {
        message: "A recurring occurrence must be shorter than 24 days",
        path: ["anchorEndDateTime"],
      },
    ),
);

export const updateSeriesMetaSchema = orgScoped.extend({
  eventSeriesId: z.string().trim().min(1),
  title: z.string().trim().min(1, "Title is required").max(200),
  description: z.string().trim().max(10000).optional().default(""),
  timezone: timeZoneSchema,
  capacity: z.preprocess((v) => {
    if (v === "" || v === null || v === undefined) return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }, z.number().int().positive().optional()),
  status: z.nativeEnum(EventStatus),
  privacyType: z.nativeEnum(EventPrivacyType),
  ...seriesTeamSettingsRefusal,
});

export const deleteSeriesSchema = orgScoped.extend({
  eventSeriesId: z.string().trim().min(1),
});

/**
 * The event day a desk check-in, undo or lookup applies to, for events with
 * per-day check-in (docs/DAILY_CHECK_IN.md): `YYYY-MM-DD`, one of the event's
 * days (checked by resolveCheckInDay). Omitted means today; ignored by
 * events without per-day check-in.
 */
export const checkInDayInputSchema = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a day of this event.").nullable().optional();

export const checkInByTokenSchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(120),
    eventId: z.string().trim().min(1).max(128),
    rawInput: z.string().trim().min(1).max(2048),
    force: z.boolean().optional(),
    day: checkInDayInputSchema,
  })
  .strict();

export const undoCheckInSchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(120),
    eventId: z.string().trim().min(1).max(128),
    rsvpId: z.string().trim().min(1).max(128),
    day: checkInDayInputSchema,
  })
  .strict();

export const attendeeLookupSchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(120),
    eventId: z.string().trim().min(1).max(128),
    query: z.string().trim().min(2).max(200),
    day: checkInDayInputSchema,
  })
  .strict();

export const checkInByRsvpIdSchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(120),
    eventId: z.string().trim().min(1).max(128),
    rsvpId: z.string().trim().min(1).max(128),
    force: z.boolean().optional(),
    day: checkInDayInputSchema,
  })
  .strict();

export const offlineCheckInRosterSchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(120),
    eventId: z.string().trim().min(1).max(128),
  })
  .strict();

export const syncOfflineCheckInsSchema = offlineCheckInRosterSchema.extend({
  checkIns: z
    .array(
      z
        .object({
          rsvpId: z.string().trim().min(1).max(128),
          clientMutationId: z.string().trim().min(8).max(128),
          checkedInAt: z.string().datetime(),
          force: z.boolean().optional().default(false),
          /**
           * Per-day check-in (docs/DAILY_CHECK_IN.md): the event day the scan
           * counts for. Optional: older clients send none, and the day the
           * scan time falls on is used.
           */
          day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        })
        .strict(),
    )
    .min(1)
    .max(500),
});

const broadcastAudienceFields = {
  eventId: z.string().trim().min(1),
  statuses: z.array(z.nativeEnum(RsvpStatus)).min(1, "Choose at least one registration status").max(4),
  attendance: z.nativeEnum(BroadcastAttendanceFilter).default(BroadcastAttendanceFilter.ANY),
};

const BROADCAST_SUBJECT_TOO_LONG = `Keep the subject under ${BROADCAST_SUBJECT_MAX} characters`;
const BROADCAST_BODY_TOO_LONG = `Keep the message under ${BROADCAST_BODY_MAX.toLocaleString("en")} characters`;
const broadcastSubjectSchema = z.string().trim().min(1, "Subject is required").max(BROADCAST_SUBJECT_MAX, BROADCAST_SUBJECT_TOO_LONG);
const broadcastDesignSchema = z.enum(BROADCAST_DESIGN_IDS).default(DEFAULT_BROADCAST_DESIGN);
const broadcastBodySchema = z.string().trim().min(1, "Message is required").max(BROADCAST_BODY_MAX, BROADCAST_BODY_TOO_LONG);
const broadcastTemplateIds = new Set(BROADCAST_STARTER_TEMPLATES.map((template) => template.id));

export const broadcastAudienceSchema = orgScoped.extend(broadcastAudienceFields);

/**
 * One press of Send (the composer makes one per send; the mobile API takes the
 * `Idempotency-Key` header). A repeat with the same key returns the first
 * broadcast instead of emailing the audience again.
 */
export const broadcastIdempotencyKeySchema = z.string().trim().min(8).max(100).regex(/^[A-Za-z0-9_-]+$/);

export const sendEventBroadcastSchema = orgScoped.extend({
  ...broadcastAudienceFields,
  subject: broadcastSubjectSchema,
  body: broadcastBodySchema,
  design: broadcastDesignSchema,
  idempotencyKey: broadcastIdempotencyKeySchema.optional(),
  /**
   * An essential notice (the event is cancelled, or its date, time or venue
   * changed) reaches recipients who opted out of event messages
   * (docs/EMAIL_PREFERENCES.md). Only the dashboard's confirmation step sets it.
   */
  essentialNotice: z.boolean().optional().default(false),
});

export const sendEventBroadcastTestSchema = orgScoped.extend({
  eventId: z.string().trim().min(1),
  subject: broadcastSubjectSchema,
  body: broadcastBodySchema,
  design: broadcastDesignSchema,
});

export const previewEventBroadcastSchema = sendEventBroadcastTestSchema;

/** Organiser action on a whole team (approve, reject, promote, delete). */
export const organiserTeamActionSchema = orgScoped
  .extend({
    eventId: z.string().trim().min(1).max(128),
    teamId: z.string().trim().min(1).max(128),
  })
  .strict();

export const organiserRenameTeamSchema = organiserTeamActionSchema.extend({
  name: teamNameSchema,
});

/** Move one registration into another team of the same event. */
export const organiserMoveTeamMemberSchema = orgScoped
  .extend({
    eventId: z.string().trim().min(1).max(128),
    rsvpId: z.string().trim().min(1).max(128),
    targetTeamId: z.string().trim().min(1).max(128),
  })
  .strict();

// ---------------------------------------------------------------------------
// Hackathon submissions, judging, and results (docs/HACKATHON.md)
// ---------------------------------------------------------------------------

export const SUBMISSION_TITLE_MAX_LENGTH = 120;
export const SUBMISSION_SUMMARY_MAX_LENGTH = 4000;
export const SUBMISSION_URL_MAX_LENGTH = 500;
export const JUDGING_CRITERION_NAME_MAX_LENGTH = 80;
export const JUDGING_TEXT_DESCRIPTION_MAX_LENGTH = 500;
export const JUDGE_REVIEW_COMMENT_MAX_LENGTH = 2000;
export const EVENT_AWARD_NAME_MAX_LENGTH = 80;
export const DISQUALIFY_REASON_MAX_LENGTH = 500;
export const JUDGING_WEIGHT_MAX = 10;
export const JUDGING_MAX_SCORE_LIMIT = 10;
/** Upper bounds that keep one event's rubric, awards, and podiums small. */
export const JUDGING_CRITERIA_LIMIT = 20;
export const EVENT_AWARDS_LIMIT = 30;
export const EVENT_AWARD_PLACE_MAX = 20;

const judgingIdSchema = z.string().trim().min(1).max(128);
/** Control characters other than tab, line feed, and carriage return. */
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const SINGLE_LINE_CONTROL = /[\u0000-\u001F\u007F]/;

const singleLineText = (label: string, max: number) =>
  z
    .string()
    .trim()
    .min(1, `${label} is required`)
    .max(max, `${label} must be at most ${max} characters`)
    .refine((value) => !SINGLE_LINE_CONTROL.test(value), `Enter a valid ${label.toLowerCase()}`);

const plainTextBlock = (label: string, max: number) =>
  z
    .string()
    .trim()
    .max(max, `${label} must be at most ${max} characters`)
    .refine((value) => !CONTROL_CHARACTERS.test(value), `Enter valid ${label.toLowerCase()} text`);

/**
 * The canonical form of a project link, or null when it is not acceptable:
 * `https:` only, parsed with `URL`, no credentials, whitespace, or control
 * characters. The result is `URL.href`, so the scheme is always the literal
 * lowercase `https://` the database CHECK requires (`HTTPS://x` and
 * `https:x` both normalise), and it still fits in the length limit.
 */
export function normalizeHttpsSubmissionUrl(value: string): string | null {
  if (value.length > SUBMISSION_URL_MAX_LENGTH || /[\s\u0000-\u001F\u007F]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname.length === 0 || url.username !== "" || url.password !== "") return null;
    const href = url.href;
    return href.startsWith("https://") && href.length <= SUBMISSION_URL_MAX_LENGTH ? href : null;
  } catch {
    return null;
  }
}

/** `https:` only, parsed with `URL`; no credentials, whitespace, or control characters. */
export function isHttpsSubmissionUrl(value: string): boolean {
  return normalizeHttpsSubmissionUrl(value) !== null;
}

/** Optional project link: "" or missing clears it (null); otherwise an https URL. */
const submissionUrlSchema = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? null : value ?? null),
  z
    .string()
    .trim()
    .max(SUBMISSION_URL_MAX_LENGTH, `Links must be at most ${SUBMISSION_URL_MAX_LENGTH} characters`)
    .refine(isHttpsSubmissionUrl, "Use a full https:// link")
    // Store the canonical href, which always satisfies the database CHECK.
    .transform((value) => normalizeHttpsSubmissionUrl(value) ?? value)
    .nullable(),
);

/** Checkbox values from forms ("on", "true") and real booleans. */
const formBoolean = z.preprocess((value) => {
  if (value === "on" || value === "true") return true;
  if (value === "false" || value === "" || value == null) return false;
  return value;
}, z.boolean());

const optionalDate = z.preprocess(
  (value) => (value === "" || value == null ? null : value),
  z.coerce.date().nullable(),
);

/** Entrant-side project fields (draft and submit share them). */
export const submissionContentSchema = z
  .object({
    title: singleLineText("Title", SUBMISSION_TITLE_MAX_LENGTH),
    summary: plainTextBlock("Summary", SUBMISSION_SUMMARY_MAX_LENGTH).optional().default(""),
    repoUrl: submissionUrlSchema.optional().default(null),
    demoUrl: submissionUrlSchema.optional().default(null),
    videoUrl: submissionUrlSchema.optional().default(null),
  })
  .strict();
export type SubmissionContentInput = z.infer<typeof submissionContentSchema>;

/** `/submit/{token}` links carry 43-character base64url tokens. */
export const submissionTokenSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{32,128}$/, "Invalid link");

/** Organiser judging settings. Saving with submissions enabled needs a full window. */
/**
 * A switch that may be left out: absent keeps the saved value (so a caller
 * that doesn't show it never turns it off), otherwise like `formBoolean`.
 */
const optionalFormBoolean = z.preprocess((value) => {
  if (value === undefined) return undefined;
  if (value === "on" || value === "true") return true;
  if (value === "false" || value === "" || value === null) return false;
  return value;
}, z.boolean().optional());

export const judgingSettingsSchema = z
  .object({
    submissionsEnabled: formBoolean,
    submissionsOpenAt: optionalDate,
    submissionsCloseAt: optionalDate,
    judgesSeeAll: formBoolean,
    projectGalleryPublic: formBoolean,
    /** Hackathon emails (lib/hackathonEmails.ts); off by default, omitted keeps the saved value. */
    emailEntrantsOnResults: optionalFormBoolean,
    emailSubmissionReceipts: optionalFormBoolean,
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.submissionsEnabled && (!data.submissionsOpenAt || !data.submissionsCloseAt)) {
      ctx.addIssue({ code: "custom", path: [data.submissionsOpenAt ? "submissionsCloseAt" : "submissionsOpenAt"], message: "Set when submissions open and close." });
    }
    if (data.submissionsOpenAt && data.submissionsCloseAt && data.submissionsCloseAt <= data.submissionsOpenAt) {
      ctx.addIssue({ code: "custom", path: ["submissionsCloseAt"], message: "Submissions must close after they open." });
    }
  });
export type JudgingSettingsInput = z.infer<typeof judgingSettingsSchema>;

const boundedInt = (label: string, min: number, max: number) =>
  z.coerce.number().int(`${label} must be a whole number`).min(min, `${label} must be at least ${min}`).max(max, `${label} must be at most ${max}`);

export const judgingCriterionSchema = z
  .object({
    name: singleLineText("Name", JUDGING_CRITERION_NAME_MAX_LENGTH),
    description: plainTextBlock("Description", JUDGING_TEXT_DESCRIPTION_MAX_LENGTH).optional().default(""),
    weight: boundedInt("Weight", 1, JUDGING_WEIGHT_MAX),
    maxScore: boundedInt("Maximum score", 1, JUDGING_MAX_SCORE_LIMIT),
  })
  .strict();
export type JudgingCriterionInput = z.infer<typeof judgingCriterionSchema>;

/** A full new order for the rubric or the awards (every id exactly once). */
export const judgingReorderSchema = z
  .array(judgingIdSchema)
  .min(1)
  .max(Math.max(JUDGING_CRITERIA_LIMIT, EVENT_AWARDS_LIMIT))
  .refine((ids) => new Set(ids).size === ids.length, "Each item can appear once.");

export const eventAwardSchema = z
  .object({
    name: singleLineText("Name", EVENT_AWARD_NAME_MAX_LENGTH),
    description: plainTextBlock("Description", JUDGING_TEXT_DESCRIPTION_MAX_LENGTH).optional().default(""),
  })
  .strict();
export type EventAwardInput = z.infer<typeof eventAwardSchema>;

export const awardWinnerSchema = z
  .object({
    awardId: judgingIdSchema,
    submissionId: judgingIdSchema,
    place: boundedInt("Place", 1, EVENT_AWARD_PLACE_MAX).optional().default(1),
  })
  .strict();

export const removeAwardWinnerSchema = z
  .object({ awardId: judgingIdSchema, place: boundedInt("Place", 1, EVENT_AWARD_PLACE_MAX) })
  .strict();

export const disqualifySubmissionSchema = z
  .object({
    submissionId: judgingIdSchema,
    reason: singleLineText("Reason", DISQUALIFY_REASON_MAX_LENGTH),
  })
  .strict();

export const judgeAssignmentSchema = z
  .object({ judgeUserId: judgingIdSchema, submissionId: judgingIdSchema })
  .strict();

export const judgingStatusSchema = z.enum(["NOT_STARTED", "OPEN", "CLOSED"]);

/** Which result score ranks: RAW, or ZSCORE ("Adjust for harsh/generous judges", lib/judgingScore.ts). */
export const scoreNormalizationSchema = z.enum(["RAW", "ZSCORE"]);

/** A judge's (partial) scores for one submission: whole numbers, each criterion once. */
export const judgeScoresSchema = z
  .object({
    submissionId: judgingIdSchema,
    scores: z
      .array(
        z
          .object({
            criterionId: judgingIdSchema,
            score: z.coerce.number().int("Scores are whole numbers").min(0, "Scores cannot be negative").max(JUDGING_MAX_SCORE_LIMIT),
          })
          .strict(),
      )
      .max(JUDGING_CRITERIA_LIMIT)
      .refine((rows) => new Set(rows.map((row) => row.criterionId)).size === rows.length, "Each criterion can be scored once."),
  })
  .strict();
export type JudgeScoresInput = z.infer<typeof judgeScoresSchema>;

/** The judge's private comment; `submit` marks the review complete. */
export const judgeReviewSchema = z
  .object({
    submissionId: judgingIdSchema,
    comment: plainTextBlock("Comment", JUDGE_REVIEW_COMMENT_MAX_LENGTH).optional().default(""),
    submit: z.boolean().optional().default(true),
  })
  .strict();
export type JudgeReviewInput = z.infer<typeof judgeReviewSchema>;
/** Identifies the signed-in organiser's own draft for one event. */
export const eventBroadcastDraftRefSchema = orgScoped.extend({
  eventId: z.string().trim().min(1).max(128),
});

/**
 * A draft is work in progress, so the subject, message, and audience may be
 * empty, but the length limits are exactly the send schema's. A template id
 * the server no longer knows is dropped rather than rejected.
 */
export const saveEventBroadcastDraftSchema = eventBroadcastDraftRefSchema.extend({
  subject: z.string().max(BROADCAST_SUBJECT_MAX, BROADCAST_SUBJECT_TOO_LONG),
  body: z.string().max(BROADCAST_BODY_MAX, BROADCAST_BODY_TOO_LONG),
  design: broadcastDesignSchema,
  statuses: z.array(z.nativeEnum(RsvpStatus)).max(4).transform((statuses) => [...new Set(statuses)]),
  attendance: z.nativeEnum(BroadcastAttendanceFilter).default(BroadcastAttendanceFilter.ANY),
  templateId: z
    .string()
    .max(64)
    .nullable()
    .default(null)
    .transform((id) => (id && broadcastTemplateIds.has(id) ? id : null)),
}).strict();

/* Attendance confirmation (docs/FEATURES.md). Sending is always a manual organiser action. */

export const attendanceCheckRefSchema = orgScoped.extend({
  eventId: z.string().trim().min(1).max(128),
}).strict();

export const attendanceCheckSettingsSchema = attendanceCheckRefSchema.extend({
  releaseOnDecline: z.boolean(),
}).strict();

/** One guest's attendance link, created or replaced by an organiser to share by hand. */
export const attendanceLinkSchema = attendanceCheckRefSchema.extend({
  rsvpId: z.string().trim().min(1).max(128),
}).strict();

/** The guest's reply on /attend/{token}. The token is shape-checked again before any lookup. */
export const attendanceReplySchema = z.object({
  token: z.string().trim().regex(/^[A-Za-z0-9_-]{43}$/, "This link is not valid."),
  response: z.enum(["ATTENDING", "NOT_ATTENDING"]),
  note: z
    .string()
    .max(ATTENDANCE_NOTE_MAX, `Keep the note to ${ATTENDANCE_NOTE_MAX} characters or fewer.`)
    .optional()
    .default("")
    // Control characters never reach a stored note or the CSV.
    .transform((note) => note.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]+/g, " ").trim()),
}).strict();

/* ---------- Event groups (docs/EVENT_GROUPS.md) ---------- */

const boolInput = z.preprocess((v) => v === true || v === "true" || v === "on", z.boolean());
const intInput = (min: number, max: number) =>
  z.preprocess((v) => (v === "" || v === null || v === undefined ? undefined : Number(v)), z.number().int().min(min).max(max));

/** Details and settings an organiser sets on an event group. Wall-clock times are read in `timezone`. */
export const eventGroupInputSchema = withZonedDateTimes(
  ["startDateTime", "endDateTime"],
  z
    .object({
      title: z.string().trim().min(1, "Title is required").max(200),
      description: z.string().trim().max(10_000).optional().default(""),
      coverImageUrl: coverImageUrlSchema,
      startDateTime: z.coerce.date(),
      endDateTime: z.coerce.date(),
      timezone: timeZoneSchema,
      location: z.string().trim().max(500).optional().default(""),
      mapLinkUrl: optionalHttpUrlSchema,
      /** Legacy "Me and others" (docs/EVENT_GROUPS.md): no longer offered; omitted keeps the stored value. */
      maxPeoplePerBooking: intInput(1, 20).optional(),
      /** A parent may also register their own children (docs/EVENT_GROUPS.md, "Registering children"). */
      allowChildren: boolInput.optional().default(false),
      maxChildrenPerRegistration: intInput(1, 10).optional().default(3),
      collectMinorDetails: boolInput.optional().default(false),
      minorAgeLimit: intInput(1, 25).optional().default(18),
      activitiesNeedMainEntry: boolInput.optional().default(false),
      /** Public group page accent, "#rrggbb"; "" clears it. Omitted keeps the stored value. */
      accentColor: z
        .union([z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, "Choose a valid colour.").transform((value) => value.toLowerCase()), z.literal("")])
        .optional(),
    })
    .strict()
    .refine((data) => data.endDateTime > data.startDateTime, { message: "End must be after start.", path: ["endDateTime"] }),
);
export type EventGroupInput = z.infer<typeof eventGroupInputSchema>;
