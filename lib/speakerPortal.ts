import { z } from "@/lib/zod";

/*
 * Speaker portal rules (docs/SPEAKER_PORTAL.md; roadmap 4.5). Pure and
 * client-safe, so the dashboard, the portal pages and the server cores share
 * one set of limits, states and validators, and they can be unit tested
 * without Prisma.
 *
 * The portal link (`/speaker/{token}`) is a bearer capability for one
 * programme speaker: 256 random bits in base64url, emailed once to the
 * speaker's private address and stored only as its SHA-256 digest. Every new
 * invitation replaces it, and turning access off clears it. Signed-in
 * speakers whose verified address matches reach the same portal from
 * Account → Speaking while their link is on. The portal stops working a
 * fixed time after the event ends.
 */

export const SPEAKER_PORTAL_TOKEN_BYTES = 32;
/** The portal works until this many days after the event ends (slides are often shared afterwards). */
export const SPEAKER_PORTAL_DAYS_AFTER_EVENT = 30;
/** Record an opening at most once an hour, so a page refresh does not write every time. */
export const SPEAKER_PORTAL_OPEN_RECORD_MS = 60 * 60_000;

export const SPEAKER_NAME_MAX = 200;
export const SPEAKER_HEADLINE_MAX = 200;
export const SPEAKER_ORGANISATION_MAX = 200;
/** The bio as sent (rich text HTML), before sanitising. */
export const SPEAKER_BIO_MAX = 20_000;
export const SPEAKER_URL_MAX = 2048;
export const SPEAKER_EMAIL_MAX = 254;
export const SPEAKER_NOTE_MAX = 1000;
/** Photos sent through the portal, as for organiser uploads. */
export const SPEAKER_PHOTO_MAX_BYTES = 5 * 1024 * 1024;
/** Private questions per event. */
export const SPEAKER_QUESTIONS_MAX = 20;

const DAY_MS = 86_400_000;

/* ---------- Portal link ---------- */

/** Shape check before any lookup, so malformed values never reach the database. */
export function isSpeakerPortalTokenShape(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

/** Site-relative portal link. The token is a capability: never log it. */
export function speakerPortalPath(rawToken: string): string {
  return `/speaker/${encodeURIComponent(rawToken)}`;
}

/** The signed-in way into one speaker's portal (Account → Speaking). */
export function accountSpeakingPath(speakerId: string): string {
  return `/account/speaking/${encodeURIComponent(speakerId)}`;
}

/** Whether a portal still works: until `SPEAKER_PORTAL_DAYS_AFTER_EVENT` days after the event ends. */
export function speakerPortalOpen(eventEnd: Date, now: Date = new Date()): boolean {
  return now.getTime() <= eventEnd.getTime() + SPEAKER_PORTAL_DAYS_AFTER_EVENT * DAY_MS;
}

/** The last moment the portal works, for the page and the invitation. */
export function speakerPortalClosesAt(eventEnd: Date): Date {
  return new Date(eventEnd.getTime() + SPEAKER_PORTAL_DAYS_AFTER_EVENT * DAY_MS);
}

export type SpeakerAccessStatus = "no_email" | "not_invited" | "invited" | "opened" | "access_off";

/** What the organiser sees for a speaker's portal access. */
export function speakerAccessStatus(speaker: { email: string | null; hasLink: boolean; invitedAt: Date | string | null; lastOpenedAt: Date | string | null }): SpeakerAccessStatus {
  if (!speaker.email) return "no_email";
  if (!speaker.invitedAt) return "not_invited";
  if (!speaker.hasLink) return "access_off";
  return speaker.lastOpenedAt ? "opened" : "invited";
}

/* ---------- Progress ---------- */

/** A profile is complete with a name, headline, bio and photo. */
export function speakerProfileComplete(speaker: { name: string; headline: string; bioText: string; photoUrl: string | null }): boolean {
  return Boolean(speaker.name.trim() && speaker.headline.trim() && speaker.bioText.trim() && speaker.photoUrl);
}

export type SpeakerProgress = {
  invited: boolean;
  opened: boolean;
  profileComplete: boolean;
  sessions: number;
  slides: number;
  confirmed: number;
};

export type SpeakerProgressStep = { key: "invited" | "opened" | "profile" | "slides" | "confirmed"; label: string; done: boolean; detail?: string };

/** The steps the organiser sees for each speaker: invited, opened, profile complete, slides uploaded, confirmed. */
export function speakerProgressSteps(progress: SpeakerProgress): SpeakerProgressStep[] {
  const ofSessions = (count: number) => (progress.sessions > 1 ? `${count} of ${progress.sessions}` : undefined);
  return [
    { key: "invited", label: "Invited", done: progress.invited },
    { key: "opened", label: "Opened", done: progress.opened },
    { key: "profile", label: "Profile complete", done: progress.profileComplete },
    { key: "slides", label: "Slides uploaded", done: progress.sessions > 0 && progress.slides >= progress.sessions, detail: ofSessions(progress.slides) },
    { key: "confirmed", label: "Confirmed", done: progress.sessions > 0 && progress.confirmed >= progress.sessions, detail: ofSessions(progress.confirmed) },
  ];
}

/* ---------- Sessions, confirmation and tickets ---------- */

type EventWindow = { status: string; endDateTime: Date | string };

function endOf(event: EventWindow): Date {
  return typeof event.endDateTime === "string" ? new Date(event.endDateTime) : event.endDateTime;
}

/** Whether a speaker can still confirm a session: until the event ends, never on a cancelled event. */
export function canConfirmSpeakerSession(event: EventWindow, now: Date = new Date()): boolean {
  return event.status !== "CANCELLED" && endOf(event).getTime() > now.getTime();
}

/** Whether a speaker ticket can still be given: the same window as confirming. */
export const speakerTicketsOpen = canConfirmSpeakerSession;

const TICKET_KEY_PREFIX = "speaker:";

/**
 * The ticket's dedupe key: `speaker:<speakerId>`. One ticket per speaker (the
 * unique (eventId, attendeeKey) index), and it never equals a guest or
 * account key, so a speaker who also registered keeps both.
 */
export function speakerTicketAttendeeKey(speakerId: string): string {
  return `${TICKET_KEY_PREFIX}${speakerId}`;
}

export function isSpeakerTicketAttendeeKey(value: unknown): boolean {
  return typeof value === "string" && value.startsWith(TICKET_KEY_PREFIX);
}

/* ---------- Slides ---------- */

/** Slides are PDFs up to 25 MB (CHECK EventResource_speaker_slides_shape). */
export const SLIDES_MAX_BYTES = 25 * 1024 * 1024;
/**
 * Slides are sent in parts of at most 4 MB: every request stays under the
 * 6 MB Server Action limit and the 7 MB body the proxy buffers
 * (next.config.ts), which keep one request from making the server hold more.
 */
export const SLIDES_CHUNK_BYTES = 4 * 1024 * 1024;
export const SLIDES_MAX_CHUNKS = Math.ceil(SLIDES_MAX_BYTES / SLIDES_CHUNK_BYTES);
export const SLIDES_FILE_NAME_MAX = 120;
export const SLIDES_ACCEPT = ".pdf,application/pdf";

/** How many parts a file of `size` bytes is sent in, or null when it is empty or too big. */
export function slidesChunkCount(size: number): number | null {
  if (!Number.isInteger(size) || size <= 0 || size > SLIDES_MAX_BYTES) return null;
  return Math.ceil(size / SLIDES_CHUNK_BYTES);
}

/** Whether bytes start like a PDF (`%PDF-`). The browser's type and the name are never trusted. */
export function looksLikePdf(bytes: Uint8Array): boolean {
  const signature = [0x25, 0x50, 0x44, 0x46, 0x2d];
  return bytes.length >= signature.length && signature.every((byte, index) => bytes[index] === byte);
}

/** A safe display and download name ending in `.pdf`. */
export function safeSlidesFileName(name: string): string {
  const cleaned = name
    .normalize("NFKD")
    .replace(/[^\w .()-]+/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+/, "")
    .trim();
  const stem = (cleaned.toLowerCase().endsWith(".pdf") ? cleaned.slice(0, -4) : cleaned).trim() || "slides";
  return `${stem.slice(0, SLIDES_FILE_NAME_MAX - 4)}.pdf`;
}

/** An upload id as the client makes it (a random UUID). */
export function isSlidesUploadId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

/* ---------- Validators ---------- */

/** Plain text: control characters other than line breaks and tabs are removed. */
export const plainText = (max: number) =>
  z
    .string()
    .max(max * 2)
    .transform((value) => value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim())
    .pipe(z.string().max(max));

export const speakerUrlSchema = z
  .string()
  .trim()
  .max(SPEAKER_URL_MAX)
  .refine((value) => {
    if (value === "") return true;
    try {
      const url = new URL(value);
      return url.protocol === "https:" || url.protocol === "http:";
    } catch {
      return false;
    }
  }, "Use a web address starting with https://");

export const speakerEmailSchema = z.string().trim().toLowerCase().max(SPEAKER_EMAIL_MAX).email("Enter a valid email address.");

export const speakerEventTarget = z.object({
  organisationSlug: z.string().trim().min(1).max(128),
  eventId: z.string().trim().min(1).max(64),
});

export const recordId = z.string().trim().min(1).max(64);

export const speakerTargetSchema = speakerEventTarget.extend({ speakerId: recordId }).strict();

/** Event page → Speakers: set or clear a speaker's private address. */
export const setSpeakerEmailSchema = speakerEventTarget
  .extend({ speakerId: recordId, email: z.union([z.literal(""), speakerEmailSchema]) })
  .strict();

export const reviewSpeakerRevisionSchema = speakerEventTarget
  .extend({
    revisionId: recordId,
    decision: z.enum(["approve", "decline"]),
    note: plainText(SPEAKER_NOTE_MAX).optional().default(""),
  })
  .strict();

export const speakerPortalSettingsSchema = speakerEventTarget
  .extend({ editsLive: z.boolean(), tickets: z.boolean() })
  .strict();

export const slidesVisibilitySchema = speakerEventTarget
  .extend({ resourceId: recordId, visible: z.boolean() })
  .strict();

/** The portal's profile form, without the photo file. */
export const speakerProfileSubmissionSchema = z
  .object({
    name: plainText(SPEAKER_NAME_MAX).pipe(z.string().min(1, "Enter your name.")),
    headline: plainText(SPEAKER_HEADLINE_MAX),
    organisation: plainText(SPEAKER_ORGANISATION_MAX),
    bioHtml: z.string().max(SPEAKER_BIO_MAX, "Shorten your bio."),
    websiteUrl: speakerUrlSchema,
    linkedinUrl: speakerUrlSchema,
    xUrl: speakerUrlSchema,
  })
  .strict();

export const confirmSpeakerSessionSchema = z.object({ sessionId: recordId }).strict();

export const slidesChunkSchema = z
  .object({
    sessionId: recordId,
    uploadId: z.string().refine(isSlidesUploadId, "Invalid upload."),
    index: z.coerce.number().int().min(0).max(SLIDES_MAX_CHUNKS - 1),
  })
  .strict();

export const finishSlidesSchema = z
  .object({
    sessionId: recordId,
    uploadId: z.string().refine(isSlidesUploadId, "Invalid upload."),
    parts: z.coerce.number().int().min(1).max(SLIDES_MAX_CHUNKS),
    fileName: z.string().max(400).default(""),
  })
  .strict();

export const removeSlidesSchema = z.object({ sessionId: recordId }).strict();
