import { isAnonymisedEmail } from "@/lib/personalData/placeholder";
import { z } from "@/lib/zod";
import { recordId, sponsorEventTarget } from "@/lib/sponsorPortal";

/*
 * Sponsor leads (docs/SPONSOR_PORTAL.md, "Leads"; roadmap 6.2, part 3). Pure
 * and client-safe, so the booth page, the ticket page, the portal and the
 * server cores share one set of rules.
 *
 * Lead capture is attendee-initiated only (recommended option accepted by the owner, 2026-12-25): a
 * guest scans the sponsor's booth QR, or picks the sponsor on their own
 * ticket page, chooses what to share and confirms. Sponsors never scan the
 * ticket QR for leads: it is the guest's bearer ticket. An organiser turns
 * lead capture on per sponsor; until then nothing changes.
 */

/** Random bytes in a booth code: 128 bits (roadmap rule 7). */
export const SPONSOR_BOOTH_CODE_BYTES = 16;

/** Guests can share until this long after the event ends (late visitors, the evening after). */
export const SPONSOR_LEADS_HOURS_AFTER_EVENT = 24;

/** The most leads the portal lists on the page; the export has them all. */
export const SPONSOR_LEADS_PAGE_MAX = 500;

/**
 * Bumped whenever the consent wording (`sponsorLeadConsentText`) changes in
 * meaning. Stored on each lead with the time the guest agreed; a form showing
 * an older wording is refused and reloads.
 */
export const SPONSOR_LEAD_CONSENT_VERSION = "2026-12-26";

const HOUR_MS = 3_600_000;

/** Shape check before any lookup, so malformed values never reach the database (CHECK EventSponsor_booth_code_shape). */
export function isSponsorBoothCodeShape(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{22}$/.test(value);
}

/** Site-relative booth page. Under the reserved `/sponsor/` prefix, so it never shadows an organisation slug. */
export function sponsorBoothPath(code: string): string {
  return `/sponsor/booth/${encodeURIComponent(code)}`;
}

/** The absolute booth link printed as the QR code. */
export function sponsorBoothUrl(origin: string, code: string): string {
  return `${origin.replace(/\/$/, "")}${sponsorBoothPath(code)}`;
}

/** The last moment guests can share with an event's sponsors. */
export function sponsorLeadsCloseAt(eventEnd: Date): Date {
  return new Date(eventEnd.getTime() + SPONSOR_LEADS_HOURS_AFTER_EVENT * HOUR_MS);
}

/**
 * Whether guests can share with this event's sponsors now: the event is live
 * (published with its website released, never cancelled) and ended less than
 * `SPONSOR_LEADS_HOURS_AFTER_EVENT` hours ago. Withdrawing is always possible.
 */
export function sponsorLeadsOpen(event: { status: string; endDateTime: Date | string; pageReleased: boolean }, now: Date = new Date()): boolean {
  const end = typeof event.endDateTime === "string" ? new Date(event.endDateTime) : event.endDateTime;
  return event.status === "PUBLISHED" && event.pageReleased && now.getTime() <= sponsorLeadsCloseAt(end).getTime();
}

export type LeadFields = { shareName: boolean; shareEmail: boolean };

/** One share as the guest sees it. */
export type SharedLead = { leadId: string; shareName: boolean; shareEmail: boolean; sharedAt: string };

/** Who a guest would share as on the booth page, or why they can't. */
export type HolderShareState =
  | { kind: "ready"; name: string | null; email: string | null; lead: SharedLead | null }
  | { kind: "sign-in" }
  | { kind: "not-eligible" }
  | { kind: "none" };

/** "your name and email", "your name", "your email". */
export function sharedFieldsPhrase(fields: { shareName: boolean; shareEmail: boolean }): string {
  if (fields.shareName && fields.shareEmail) return "your name and email";
  if (fields.shareName) return "your name";
  if (fields.shareEmail) return "your email";
  return "nothing";
}

/** "Name and email", "Name", "Email": what a guest shared, as their ticket page lists it. */
export function sharedFieldsLabel(fields: { shareName: boolean; shareEmail: boolean }): string {
  if (fields.shareName && fields.shareEmail) return "Name and email";
  return fields.shareName ? "Name" : "Email";
}

/**
 * The consent wording shown above the confirm button, version
 * `SPONSOR_LEAD_CONSENT_VERSION`. Plain sentences, so the same text renders
 * on the booth page and the ticket page.
 */
export function sponsorLeadConsentText(sponsorName: string, organiserName: string): string[] {
  return [
    `${sponsorName} will see what you tick here, can download it, and may contact you about their organisation or this event. They are responsible for how they use it, under their own privacy policy.`,
    `${organiserName} and this site only pass on what you choose. Your ticket and its code are never shared.`,
    `You can withdraw at any time from your ticket. ${sponsorName} then stops seeing your details, but cannot be made to forget a copy they already downloaded.`,
  ];
}

/**
 * The name and email a registration shares: the account's when it has one,
 * otherwise what the guest registered with. An anonymised placeholder address
 * is never shared.
 */
export function holderIdentity(rsvp: { guestName: string | null; guestEmail: string | null; user: { name: string | null; email: string | null } | null }) {
  const name = rsvp.user?.name?.trim() || rsvp.guestName?.trim() || null;
  const email = rsvp.user?.email?.trim() || rsvp.guestEmail?.trim() || null;
  return { name, email: email && !isAnonymisedEmail(email) ? email : null };
}

/** An address as a ticket-link holder sees it before sharing: the first character and the domain. */
export function maskLeadEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0) return "•••";
  return `${email.slice(0, 1)}•••${email.slice(at)}`;
}

/** A safe CSV file name for a sponsor's leads. */
export function sponsorLeadsFilename(sponsorName: string, eventTitle: string, date: Date = new Date()): string {
  const slug = (value: string) =>
    value
      .normalize("NFKD")
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/[\s_]+/g, "-")
      .replace(/-+/g, "-")
      .toLowerCase()
      .slice(0, 40)
      .replace(/^-|-$/g, "");
  const parts = ["leads", slug(sponsorName), slug(eventTitle), date.toISOString().slice(0, 10)].filter(Boolean);
  return `${parts.join("-")}.csv`;
}

/** The CSV rows (header first) for a sponsor's leads; a field the guest did not share is blank. */
export function sponsorLeadsCsvRows(leads: ReadonlyArray<{ name: string | null; email: string | null; sharedAt: string }>): string[][] {
  return [["Name", "Email", "Shared at (UTC)"], ...leads.map((lead) => [lead.name ?? "", lead.email ?? "", lead.sharedAt])];
}

/* ---------- Validators ---------- */

const fieldsShape = {
  shareName: z.boolean(),
  shareEmail: z.boolean(),
  consentVersion: z.string().trim().min(1).max(32),
};

function atLeastOne(value: { shareName: boolean; shareEmail: boolean }) {
  return value.shareName || value.shareEmail;
}

const ticketToken = z.string().trim().regex(/^[A-Za-z0-9_-]{8,128}$/);

/** Booth page: share with the sponsor behind a booth code. */
export const shareAtBoothSchema = z
  .object({ boothCode: z.string().trim().regex(/^[A-Za-z0-9_-]{22}$/), ...fieldsShape })
  .strict()
  .refine(atLeastOne, { message: "Choose at least one thing to share.", path: ["shareName"] });

/** Ticket page: share with one of the event's sponsors. */
export const shareFromTicketSchema = z
  .object({ sponsorId: recordId, ...fieldsShape })
  .strict()
  .refine(atLeastOne, { message: "Choose at least one thing to share.", path: ["shareName"] });

/** Withdraw one lead. */
export const withdrawLeadSchema = z.object({ leadId: recordId }).strict();

/** The booth page with a ticket saved in this browser: who would share. */
export const boothTicketStateSchema = z.object({ boothCode: z.string().trim().regex(/^[A-Za-z0-9_-]{22}$/), ticketToken }).strict();

export const ticketTokenSchema = ticketToken;

/** Event page → Sponsors: turn lead capture on or off, or replace the booth code. */
export const setSponsorLeadCaptureSchema = sponsorEventTarget.extend({ sponsorId: recordId, enabled: z.boolean() }).strict();
export const replaceSponsorBoothCodeSchema = sponsorEventTarget.extend({ sponsorId: recordId }).strict();
