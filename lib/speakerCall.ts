import type { ProposalLevel, SpeakerCallStatus, SpeakerProposalStatus } from "@prisma/client";
import { z } from "@/lib/zod";
import { submittedAnswersSchema } from "@/lib/registrationFields";

/*
 * Call for speakers rules (docs/SPEAKER_CALL.md, roadmap 4.4). Pure and
 * client-safe: the organiser forms, the public form, the cores in
 * lib/core/speakerCalls.ts and the tests share these limits and schemas, so
 * the browser and the server refuse the same things. The database CHECKs in
 * the 20270205020000_speaker_call migration are the last word.
 */

export const CALL_INTRO_MAX = 4000;
export const FORMAT_NAME_MAX = 60;
export const FORMAT_DESCRIPTION_MAX = 300;
export const FORMAT_DURATION_MIN = 1;
export const FORMAT_DURATION_MAX = 1440;
/** Formats one call may offer, archived ones included. */
export const MAX_FORMATS = 20;
/** Questions one call may ask. */
export const MAX_CALL_QUESTIONS = 50;
export const PROPOSALS_PER_PERSON_MIN = 1;
export const PROPOSALS_PER_PERSON_MAX = 20;
export const DEFAULT_PROPOSALS_PER_PERSON = 3;

export const PROPOSAL_TITLE_MAX = 150;
export const PROPOSAL_ABSTRACT_MAX = 1500;
export const PROPOSAL_DETAILS_MAX = 5000;
export const SPEAKER_NAME_MAX = 120;
export const SPEAKER_EMAIL_MAX = 254;
/** Co-speakers one proposal may name besides the submitter. */
export const MAX_CO_SPEAKERS = 4;

/** The formats a new call starts with; organisers rename, remove or add their own. */
export const DEFAULT_CALL_FORMATS: ReadonlyArray<{ name: string; durationMinutes: number; description: string }> = [
  { name: "Talk", durationMinutes: 30, description: "" },
  { name: "Workshop", durationMinutes: 90, description: "" },
  { name: "Lightning talk", durationMinutes: 5, description: "" },
];

export const PROPOSAL_LEVELS: readonly ProposalLevel[] = ["ALL_LEVELS", "BEGINNER", "INTERMEDIATE", "ADVANCED"];

export const PROPOSAL_LEVEL_LABELS: Readonly<Record<ProposalLevel, string>> = {
  ALL_LEVELS: "All levels",
  BEGINNER: "Beginner",
  INTERMEDIATE: "Intermediate",
  ADVANCED: "Advanced",
};

/** What the speaker sees for each status. Decision values arrive with later parts of 4.4. */
export const PROPOSAL_STATUS_LABELS: Readonly<Record<SpeakerProposalStatus, string>> = {
  DRAFT: "Draft",
  SUBMITTED: "Submitted",
  WITHDRAWN: "Withdrawn",
  ACCEPTED: "Accepted",
  WAITLISTED: "Waitlisted",
  REJECTED: "Not selected",
  CONFIRMED: "Confirmed",
  DECLINED: "Declined by speaker",
};

/** Statuses that count against "proposals per person" (everything but a withdrawal). */
export const COUNTED_PROPOSAL_STATUSES: readonly SpeakerProposalStatus[] = ["DRAFT", "SUBMITTED", "ACCEPTED", "WAITLISTED", "REJECTED", "CONFIRMED", "DECLINED"];

/** Statuses a speaker may still edit or withdraw while the call takes proposals. */
export const EDITABLE_PROPOSAL_STATUSES: readonly SpeakerProposalStatus[] = ["DRAFT", "SUBMITTED"];

export type CallWindow = { status: SpeakerCallStatus; opensAt: Date | null; closesAt: Date | null };

/**
 * Where a call stands at `now`: `draft` (not public), `upcoming` (open but
 * before its opening time), `open` (taking proposals) or `closed` (closed by
 * hand, or past its closing time).
 */
export type CallPhase = "draft" | "upcoming" | "open" | "closed";

export function callPhase(call: CallWindow, now: Date): CallPhase {
  if (call.status === "DRAFT") return "draft";
  if (call.status === "CLOSED") return "closed";
  if (call.closesAt && now.getTime() >= call.closesAt.getTime()) return "closed";
  if (call.opensAt && now.getTime() < call.opensAt.getTime()) return "upcoming";
  return "open";
}

/** Whether the call takes new proposals, edits and withdrawals at `now`. */
export function callAcceptsProposals(call: CallWindow, now: Date): boolean {
  return callPhase(call, now) === "open";
}

/* ---------- Paths and link shapes (no crypto: client-safe) ---------- */

export function speakerCallPath(orgSlug: string, eventSlug: string): string {
  return `/${encodeURIComponent(orgSlug)}/${encodeURIComponent(eventSlug)}/call-for-speakers`;
}

export function proposalManagePath(rawToken: string): string {
  return `/proposal/${encodeURIComponent(rawToken)}`;
}

/** Manage links carry 43-character base64url tokens (256 bits); checked before any lookup. */
export function isProposalTokenShape(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

/* ---------- Input schemas ---------- */

/** Control characters other than tab, line feed and carriage return. */
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const SINGLE_LINE_CONTROL = /[\u0000-\u001F\u007F]/;

const singleLine = (label: string, max: number) =>
  z
    .string()
    .trim()
    .min(1, `Enter ${label}.`)
    .max(max, `Keep ${label} to ${max} characters.`)
    .refine((value) => !SINGLE_LINE_CONTROL.test(value), `Enter a valid ${label}.`);

const textBlock = (label: string, max: number) =>
  z
    .string()
    .trim()
    .max(max, `Keep ${label} to ${max.toLocaleString("en-GB")} characters.`)
    .refine((value) => !CONTROL_CHARACTERS.test(value), `Enter valid text for ${label}.`);

const emailAddress = z.string().trim().toLowerCase().max(SPEAKER_EMAIL_MAX, "Enter a shorter email address.").email("Enter a valid email address.");

/** ISO instant from the organiser form (converted from the event's time zone), or empty for none. */
const optionalInstant = z.preprocess(
  (value) => (value === "" || value == null ? null : value),
  z.iso.datetime({ message: "Enter a valid date and time." }).transform((value) => new Date(value)).nullable(),
);

const formBoolean = z.preprocess((value) => value === true || value === "true" || value === "on", z.boolean());

export const callSettingsSchema = z
  .object({
    intro: textBlock("the introduction", CALL_INTRO_MAX).optional().default(""),
    opensAt: optionalInstant.optional().default(null),
    closesAt: optionalInstant.optional().default(null),
    anonymousReview: formBoolean.optional().default(false),
    maxProposalsPerPerson: z.coerce
      .number()
      .int("Use a whole number.")
      .min(PROPOSALS_PER_PERSON_MIN, `Allow at least ${PROPOSALS_PER_PERSON_MIN}.`)
      .max(PROPOSALS_PER_PERSON_MAX, `Allow at most ${PROPOSALS_PER_PERSON_MAX}.`)
      .optional()
      .default(DEFAULT_PROPOSALS_PER_PERSON),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.opensAt && data.closesAt && data.closesAt.getTime() <= data.opensAt.getTime()) {
      ctx.addIssue({ code: "custom", path: ["closesAt"], message: "Close the call after it opens." });
    }
  });
export type CallSettingsInput = z.infer<typeof callSettingsSchema>;

export const callFormatSchema = z
  .object({
    name: singleLine("a name", FORMAT_NAME_MAX),
    durationMinutes: z.coerce
      .number()
      .int("Use whole minutes.")
      .min(FORMAT_DURATION_MIN, `At least ${FORMAT_DURATION_MIN} minute.`)
      .max(FORMAT_DURATION_MAX, `At most ${FORMAT_DURATION_MAX} minutes.`),
    description: textBlock("the description", FORMAT_DESCRIPTION_MAX).optional().default(""),
  })
  .strict();
export type CallFormatInput = z.infer<typeof callFormatSchema>;

const coSpeakerSchema = z
  .object({
    name: singleLine("the co-speaker's name", SPEAKER_NAME_MAX),
    email: z.preprocess((value) => (typeof value === "string" && value.trim() === "" ? null : value ?? null), emailAddress.nullable()),
  })
  .strict();

/**
 * The proposal itself, shared by a new proposal and an edit. `answers` are
 * checked separately against the call's questions
 * (`validateAndNormalizeAnswers`), keyed by question key.
 */
export const proposalContentSchema = z
  .object({
    title: singleLine("a title", PROPOSAL_TITLE_MAX),
    formatId: z.preprocess((value) => (value === "" || value == null ? null : value), z.string().trim().min(1).max(64).nullable()).optional().default(null),
    level: z.preprocess((value) => (value === "" || value == null ? null : value), z.enum(["ALL_LEVELS", "BEGINNER", "INTERMEDIATE", "ADVANCED"]).nullable()).optional().default(null),
    abstract: textBlock("the abstract", PROPOSAL_ABSTRACT_MAX).min(1, "Write an abstract."),
    details: textBlock("the notes for reviewers", PROPOSAL_DETAILS_MAX).optional().default(""),
    coSpeakers: z.array(coSpeakerSchema).max(MAX_CO_SPEAKERS, `Name up to ${MAX_CO_SPEAKERS} co-speakers.`).optional().default([]),
    answers: submittedAnswersSchema.optional().default({}),
  })
  .strict();
export type ProposalContentInput = z.infer<typeof proposalContentSchema>;

/** Who is submitting when signed out (signed-in speakers use their account email). */
export const proposalSubmitterSchema = z
  .object({
    name: singleLine("your name", SPEAKER_NAME_MAX),
    email: emailAddress,
  })
  .strict();

/** The public form's request: where it goes, the person (signed out only) and the proposal. */
export const newProposalSchema = z
  .object({
    orgSlug: z.string().trim().min(1).max(128),
    eventSlug: z.string().trim().min(1).max(128),
    /** Signed-in speakers may change the name shown on the proposal; the email is their account's. */
    name: z.string().optional(),
    email: z.string().optional(),
    proposal: proposalContentSchema,
  })
  .strict();
