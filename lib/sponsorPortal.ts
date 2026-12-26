import { z } from "@/lib/zod";

/*
 * Sponsor portal rules (docs/SPONSOR_PORTAL.md; roadmap 6.2, part 1). Pure
 * and client-safe, so the dashboard, the portal page and the server cores
 * share one set of limits, states and validators, and they can be unit tested
 * without Prisma.
 *
 * The portal link (`/sponsor/{token}`) is a bearer capability for one sponsor
 * contact: 256 random bits in base64url, emailed once to the contact's own
 * address and stored only as its SHA-256 digest. Every new invitation replaces
 * it, and turning access off clears it. The link stops working a fixed time
 * after the event ends.
 */

export const SPONSOR_PORTAL_TOKEN_BYTES = 32;
/** Contacts per sponsor. */
export const SPONSOR_CONTACTS_MAX = 10;
/** Checklist items per event. */
export const SPONSOR_DELIVERABLES_MAX = 30;
/** The portal link works until this many days after the event ends. */
export const SPONSOR_PORTAL_DAYS_AFTER_EVENT = 90;
/** Deliverable files: under the 6 MB Server Action body limit (next.config.ts). */
export const SPONSOR_FILE_MAX_BYTES = 5 * 1024 * 1024;
/** Sponsor logos sent through the portal, as for organiser uploads. */
export const SPONSOR_LOGO_MAX_BYTES = 5 * 1024 * 1024;
export const SPONSOR_DESCRIPTION_MAX = 4000;
export const SPONSOR_NOTE_MAX = 1000;
export const SPONSOR_DELIVERABLE_TITLE_MAX = 160;
export const SPONSOR_DELIVERABLE_DESCRIPTION_MAX = 1000;
export const SPONSOR_FILE_NAME_MAX = 120;

const DAY_MS = 86_400_000;

/* ---------- Portal link ---------- */

/** Shape check before any lookup, so malformed values never reach the database. */
export function isSponsorPortalTokenShape(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

/** Site-relative portal link. The token is a capability: never log it. */
export function sponsorPortalPath(rawToken: string): string {
  return `/sponsor/${encodeURIComponent(rawToken)}`;
}

/** Whether a portal link still works: until `SPONSOR_PORTAL_DAYS_AFTER_EVENT` days after the event ends. */
export function sponsorPortalOpen(eventEnd: Date, now: Date = new Date()): boolean {
  return now.getTime() <= eventEnd.getTime() + SPONSOR_PORTAL_DAYS_AFTER_EVENT * DAY_MS;
}

/** The last moment the portal works, for the page and the invitation. */
export function sponsorPortalClosesAt(eventEnd: Date): Date {
  return new Date(eventEnd.getTime() + SPONSOR_PORTAL_DAYS_AFTER_EVENT * DAY_MS);
}

export type SponsorContactStatus = "not_invited" | "invited" | "opened" | "access_off";

/** What the organiser sees for a contact: never invited, invited, opened the portal, or access turned off after an invitation. */
export function sponsorContactStatus(contact: { hasLink: boolean; invitedAt: Date | string | null; lastOpenedAt: Date | string | null }): SponsorContactStatus {
  if (!contact.invitedAt) return "not_invited";
  if (!contact.hasLink) return "access_off";
  return contact.lastOpenedAt ? "opened" : "invited";
}

/** Record an opening at most once an hour, so a page refresh does not write every time. */
export const SPONSOR_PORTAL_OPEN_RECORD_MS = 60 * 60_000;

/* ---------- Deliverables ---------- */

export const SPONSOR_TIERS = ["PLATINUM", "GOLD", "SILVER", "PARTNER", "COMMUNITY_PARTNER"] as const;
export type SponsorTierValue = (typeof SPONSOR_TIERS)[number];

export const SPONSOR_TIER_LABELS: Record<SponsorTierValue, string> = {
  PLATINUM: "Platinum",
  GOLD: "Gold",
  SILVER: "Silver",
  PARTNER: "Partner",
  COMMUNITY_PARTNER: "Community partner",
};

/** A deliverable with no tiers applies to every sponsor. */
export function deliverableAppliesTo(deliverable: { tiers: readonly string[] }, sponsorTier: string): boolean {
  return deliverable.tiers.length === 0 || deliverable.tiers.includes(sponsorTier);
}

export type DeliverableState = "not_started" | "submitted" | "changes_requested" | "accepted";

export const DELIVERABLE_STATE_LABELS: Record<DeliverableState, string> = {
  not_started: "Not started",
  submitted: "Waiting for review",
  changes_requested: "Changes requested",
  accepted: "Done",
};

export function deliverableState(submission: { status: "SUBMITTED" | "ACCEPTED" | "CHANGES_REQUESTED" } | null | undefined): DeliverableState {
  if (!submission) return "not_started";
  if (submission.status === "ACCEPTED") return "accepted";
  if (submission.status === "CHANGES_REQUESTED") return "changes_requested";
  return "submitted";
}

/** A due date as stored (`@db.Date`, UTC midnight) to "YYYY-MM-DD". */
export function dueOnKey(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = typeof value === "string" ? new Date(value) : value;
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

/** "YYYY-MM-DD" to the stored date (UTC midnight), or null for anything else. */
export function parseDueOn(value: string | null | undefined): Date | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? null : date;
}

/** Today's calendar date in a time zone, as "YYYY-MM-DD". */
export function todayKeyIn(timeZone: string, now: Date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
    const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
    return `${get("year")}-${get("month")}-${get("day")}`;
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/** Overdue: past its due date (in the event's time zone) and not yet done. */
export function deliverableOverdue(dueOn: string | null, state: DeliverableState, todayKey: string): boolean {
  return dueOn !== null && dueOn < todayKey && state !== "accepted";
}

/** "10 January 2027" for a "YYYY-MM-DD" key. */
export function formatDueOn(key: string): string {
  const date = parseDueOn(key);
  if (!date) return key;
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(date);
}

/* ---------- Files ---------- */

export type SponsorFileKind = "pdf" | "png" | "jpeg" | "webp" | "gif" | "svg" | "postscript" | "zip";

export const SPONSOR_FILE_TYPES: Record<SponsorFileKind, { contentType: string; extensions: readonly string[]; label: string }> = {
  pdf: { contentType: "application/pdf", extensions: ["pdf", "ai"], label: "PDF" },
  png: { contentType: "image/png", extensions: ["png"], label: "PNG" },
  jpeg: { contentType: "image/jpeg", extensions: ["jpg", "jpeg"], label: "JPEG" },
  webp: { contentType: "image/webp", extensions: ["webp"], label: "WebP" },
  gif: { contentType: "image/gif", extensions: ["gif"], label: "GIF" },
  svg: { contentType: "image/svg+xml", extensions: ["svg"], label: "SVG" },
  postscript: { contentType: "application/postscript", extensions: ["eps", "ai", "ps"], label: "EPS" },
  zip: { contentType: "application/zip", extensions: ["zip"], label: "ZIP" },
};

/** For the file input and the help text. */
export const SPONSOR_FILE_ACCEPT = ".pdf,.ai,.eps,.svg,.png,.jpg,.jpeg,.webp,.gif,.zip";
export const SPONSOR_FILE_ACCEPT_LABEL = "PDF, AI, EPS, SVG, PNG, JPEG, WebP, GIF or ZIP, up to 5 MB";

function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((byte, index) => bytes[offset + index] === byte);
}

function asciiPrefix(bytes: Uint8Array, length: number): string {
  let text = "";
  for (let index = 0; index < Math.min(bytes.length, length); index += 1) text += String.fromCharCode(bytes[index]!);
  return text;
}

/**
 * What a file really is, from its first bytes; the browser's type and the
 * name are never trusted. Null for anything not on the list, including an
 * empty file. SVG is accepted as a vector logo format, but like every
 * deliverable it is only ever served as a download with a sandbox CSP, never
 * rendered on a Yuyu page.
 */
export function detectSponsorFileKind(bytes: Uint8Array): SponsorFileKind | null {
  if (bytes.length === 0) return null;
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return "pdf"; // %PDF- (modern .ai files too)
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "jpeg";
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return "webp";
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return "gif";
  if (startsWith(bytes, [0x25, 0x21, 0x50, 0x53])) return "postscript"; // %!PS
  if (startsWith(bytes, [0xc5, 0xd0, 0xd3, 0xc6])) return "postscript"; // DOS EPS binary header
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) return "zip";
  // SVG is text: skip a BOM and leading whitespace, then expect an XML
  // declaration, a comment, a doctype or the <svg> element itself, and an
  // <svg element within the first 4 KB.
  const head = asciiPrefix(bytes, 4096).replace(/^﻿|^\xEF\xBB\xBF/, "").trimStart();
  if (/^<(?:\?xml|!--|!DOCTYPE svg|svg)[\s>]/i.test(head) && /<svg[\s>]/i.test(head)) return "svg";
  return null;
}

/**
 * A safe display and download name: letters, digits, spaces, dots, dashes,
 * underscores and brackets only, no leading dots, at most
 * `SPONSOR_FILE_NAME_MAX` characters, ending in an extension that matches
 * what the file really is.
 */
export function safeSponsorFileName(name: string, kind: SponsorFileKind): string {
  const allowed = SPONSOR_FILE_TYPES[kind].extensions;
  const cleaned = name
    .normalize("NFKD")
    .replace(/[^\w .()-]+/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+/, "")
    .trim();
  const dot = cleaned.lastIndexOf(".");
  const ext = dot > 0 ? cleaned.slice(dot + 1).toLowerCase() : "";
  const stem = (dot > 0 ? cleaned.slice(0, dot) : cleaned).trim() || "file";
  const extension = allowed.includes(ext) ? ext : allowed[0]!;
  return `${stem.slice(0, SPONSOR_FILE_NAME_MAX - extension.length - 1)}.${extension}`;
}

/** "1.2 MB" / "340 KB". */
export function formatFileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/* ---------- Validators ---------- */

export const plainText = (max: number) =>
  z
    .string()
    .max(max * 2)
    // Control characters other than line breaks and tabs are removed.
    .transform((value) => value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim())
    .pipe(z.string().max(max));

export const sponsorWebsiteSchema = z
  .string()
  .trim()
  .max(2048)
  .refine((value) => {
    if (value === "") return true;
    try {
      const url = new URL(value);
      return url.protocol === "https:" || url.protocol === "http:";
    } catch {
      return false;
    }
  }, "Use a web address starting with https://");

export const sponsorEventTarget = z.object({
  organisationSlug: z.string().trim().min(1).max(128),
  eventId: z.string().trim().min(1).max(64),
});

export const recordId = z.string().trim().min(1).max(64);

export const addSponsorContactSchema = sponsorEventTarget
  .extend({
    sponsorId: recordId,
    name: plainText(120).pipe(z.string().min(1, "Enter the contact's name.")),
    email: z.string().trim().toLowerCase().max(254).email("Enter a valid email address."),
  })
  .strict();

export const sponsorContactTargetSchema = sponsorEventTarget.extend({ contactId: recordId }).strict();

export const sponsorTargetSchema = sponsorEventTarget.extend({ sponsorId: recordId }).strict();

export const reviewSponsorRevisionSchema = sponsorEventTarget
  .extend({
    revisionId: recordId,
    decision: z.enum(["approve", "decline"]),
    note: plainText(SPONSOR_NOTE_MAX).optional().default(""),
  })
  .strict();

export const saveSponsorDeliverableSchema = sponsorEventTarget
  .extend({
    id: recordId.optional(),
    title: plainText(SPONSOR_DELIVERABLE_TITLE_MAX).pipe(z.string().min(1, "Give the deliverable a name.")),
    description: plainText(SPONSOR_DELIVERABLE_DESCRIPTION_MAX).optional().default(""),
    dueOn: z
      .union([z.literal(""), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)])
      .optional()
      .default("")
      .refine((value) => value === "" || parseDueOn(value) !== null, "Choose a valid date."),
    requiresFile: z.boolean().default(false),
    tiers: z
      .array(z.enum(SPONSOR_TIERS))
      .max(SPONSOR_TIERS.length)
      .default([])
      .refine((values) => new Set(values).size === values.length, "Choose each tier once."),
  })
  .strict();

export const deleteSponsorDeliverableSchema = sponsorEventTarget.extend({ deliverableId: recordId }).strict();

export const reviewSponsorDeliverableSchema = sponsorEventTarget
  .extend({
    deliverableId: recordId,
    sponsorId: recordId,
    decision: z.enum(["accept", "request_changes", "reopen"]),
    note: plainText(SPONSOR_NOTE_MAX).optional().default(""),
    /**
     * When the submission the organiser saw was sent (its ISO time), or null
     * when nothing had been sent. Required to mark done or ask for changes,
     * so a file the sponsor sent after the page loaded is never marked done
     * unseen.
     */
    seenSubmittedAt: z.union([z.iso.datetime(), z.null()]).optional(),
  })
  .strict()
  .refine((value) => value.decision === "reopen" || value.seenSubmittedAt !== undefined, { message: "Reload the page and try again.", path: ["seenSubmittedAt"] });

/** The portal's profile form, without the logo file. */
export const sponsorProfileSubmissionSchema = z
  .object({
    description: plainText(SPONSOR_DESCRIPTION_MAX),
    websiteUrl: sponsorWebsiteSchema,
  })
  .strict();

/** The portal's deliverable form, without the file. */
export const sponsorDeliverableSubmissionSchema = z
  .object({
    deliverableId: recordId,
    note: plainText(SPONSOR_NOTE_MAX).optional().default(""),
  })
  .strict();
