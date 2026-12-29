import "server-only";

import type { BroadcastAttendanceFilter, Prisma, RsvpStatus } from "@prisma/client";
import sanitizeHtml from "sanitize-html";
import { prisma } from "@/lib/db";
import type { BroadcastBrand } from "@/lib/email/broadcastDesigns";
import { BROADCAST_PRIVATE_PLACEHOLDERS, formatBroadcastEventDate } from "@/lib/broadcastTemplate";
import { withBroadcastUtm } from "@/lib/broadcastLinks";
import { isAnonymisedEmail } from "@/lib/personalData/placeholder";

type BroadcastClient = Prisma.TransactionClient | typeof prisma;

export type BroadcastAudience = {
  statuses: readonly RsvpStatus[];
  attendance: BroadcastAttendanceFilter;
};

/** Database predicate for every registration that belongs to a broadcast audience. */
export function broadcastRecipientWhere(eventId: string, audience: BroadcastAudience): Prisma.RSVPWhereInput {
  return {
    eventId,
    status: { in: [...audience.statuses] },
    ...(audience.attendance === "CHECKED_IN" ? { checkedInAt: { not: null } } : {}),
    ...(audience.attendance === "NOT_CHECKED_IN" ? { checkedInAt: null } : {}),
  };
}

/** Re-evaluated at delivery time so a registration that changed after queuing is not emailed with stale wording. */
export function rsvpMatchesBroadcastAudience(
  rsvp: { status: RsvpStatus; checkedInAt: Date | null },
  audience: BroadcastAudience,
): boolean {
  if (!audience.statuses.includes(rsvp.status)) return false;
  if (audience.attendance === "CHECKED_IN") return rsvp.checkedInAt !== null;
  if (audience.attendance === "NOT_CHECKED_IN") return rsvp.checkedInAt === null;
  return true;
}

export type BroadcastRecipient = { rsvpId: string; email: string };

/**
 * One recipient per email address. A person who registered as a guest and
 * again with an account would otherwise receive the message twice. When one
 * of their registrations is confirmed, that one is used, so the email carries
 * their ticket link rather than the event page.
 */
export async function resolveBroadcastRecipients(
  client: BroadcastClient,
  eventId: string,
  audience: BroadcastAudience,
): Promise<BroadcastRecipient[]> {
  const rsvps = await client.rSVP.findMany({
    where: broadcastRecipientWhere(eventId, audience),
    select: { id: true, status: true, guestEmail: true, attendeeKey: true, user: { select: { email: true } }, pass: { select: { isChild: true } } },
    orderBy: { createdAt: "asc" },
  });
  const byEmail = new Map<string, BroadcastRecipient & { confirmed: boolean; child: boolean }>();
  for (const rsvp of rsvps) {
    const email = (rsvp.user?.email ?? rsvp.guestEmail ?? "").trim().toLowerCase();
    // An anonymised registration's placeholder address never receives mail
    // (docs/PERSONAL_DATA.md), so it is not a recipient and not counted.
    if (!email || isAnonymisedEmail(email)) continue;
    const confirmed = rsvp.status === "CONFIRMED";
    // Children a parent registered share the parent's address: one email per
    // family, addressed through the parent's own registration when it is in
    // the audience (docs/FEATURES.md, "Registering children").
    const child = (typeof rsvp.attendeeKey === "string" && rsvp.attendeeKey.startsWith("child:")) || rsvp.pass?.isChild === true;
    const existing = byEmail.get(email);
    if (existing) {
      const better = (confirmed && !existing.confirmed) || (confirmed === existing.confirmed && existing.child && !child);
      if (!better) continue;
    }
    // Map insertion order is kept on replacement, so recipients stay in registration order.
    byEmail.set(email, { rsvpId: rsvp.id, email, confirmed, child });
  }
  return [...byEmail.values()].map(({ rsvpId, email }) => ({ rsvpId, email }));
}

export function getBroadcastBaseUrl(): string {
  return (process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000").replace(/\/$/, "");
}

export function broadcastEventUrl(orgSlug: string, eventSlug: string): string {
  return `${getBroadcastBaseUrl()}/${encodeURIComponent(orgSlug)}/${encodeURIComponent(eventSlug)}`;
}

export function broadcastTicketUrl(checkInToken: string): string {
  return `${getBroadcastBaseUrl()}/ticket/${encodeURIComponent(checkInToken)}`;
}

/** An event-group pass page (docs/EVENT_GROUPS.md): a pass registration's `{{ticketLink}}`. */
export function broadcastPassUrl(viewToken: string): string {
  return `${getBroadcastBaseUrl()}/pass/${encodeURIComponent(viewToken)}`;
}

export function broadcastFeedbackUrl(orgSlug: string, eventSlug: string): string {
  return `${broadcastEventUrl(orgSlug, eventSlug)}/feedback`;
}

export function broadcastScheduleUrl(orgSlug: string, eventSlug: string): string {
  return `${broadcastEventUrl(orgSlug, eventSlug)}/schedule`;
}

/**
 * The event page and programme links of one sent broadcast, tagged with its
 * campaign (lib/broadcastLinks.ts) so page visits can count the visits and
 * sign-ups it brings. The only two links that are ever tagged.
 */
export function broadcastTrackedEventUrl(orgSlug: string, eventSlug: string, broadcastId: string): string {
  return withBroadcastUtm(broadcastEventUrl(orgSlug, eventSlug), broadcastId);
}

export function broadcastTrackedScheduleUrl(orgSlug: string, eventSlug: string, broadcastId: string): string {
  return withBroadcastUtm(broadcastScheduleUrl(orgSlug, eventSlug), broadcastId);
}

const HREF_PLACEHOLDER = /href="\{\{\s*(ticketLink|eventUrl|feedbackUrl|scheduleUrl)\s*\}\}"/g;
const HREF_SENTINEL = /href="https:\/\/placeholder\.invalid\/(ticketLink|eventUrl|feedbackUrl|scheduleUrl)"/g;
/** A private link placeholder (BROADCAST_PRIVATE_PLACEHOLDERS) anywhere in a value. */
const PRIVATE_PLACEHOLDER = new RegExp(`\\{\\{\\s*(${BROADCAST_PRIVATE_PLACEHOLDERS.join("|")})\\s*\\}\\}`, "g");

export type SanitizedBroadcastHtml = {
  html: string;
  /**
   * Private link placeholders that were part of a longer link destination
   * and were taken out of it (a private link may only be a whole destination
   * or visible text, docs/EMAIL_TEMPLATES.md). Each name once.
   */
  removedPrivateLinks: string[];
};

/**
 * Reduce editor output to the small HTML subset the email template supports.
 * Link placeholders are swapped for a sentinel URL while sanitising so the
 * allowed-scheme check keeps them, then restored for delivery-time rendering.
 * A private link placeholder inside a longer destination
 * (`https://example.com/?t={{ticketLink}}`) is removed from it and reported.
 */
export function sanitizeBroadcastHtmlWithIssues(html: string): SanitizedBroadcastHtml {
  const protectedHtml = html.replace(HREF_PLACEHOLDER, (_match, key: string) => `href="https://placeholder.invalid/${key}"`);
  const clean = sanitizeHtml(protectedHtml, {
    allowedTags: ["p", "br", "strong", "em", "s", "u", "h2", "h3", "ul", "ol", "li", "blockquote", "a"],
    allowedAttributes: { a: ["href", "class"] },
    allowedClasses: { a: ["cta"] },
    allowedSchemes: ["http", "https", "mailto"],
  }).trim();
  const removed = new Set<string>();
  const result = clean
    .replace(HREF_SENTINEL, (_match, key: string) => `href="{{${key}}}"`)
    // sanitize-html keeps relative targets; a typo like {{nope}} would become a broken relative link.
    .replace(/<a\b([^>]*?)\s*href="([^"]*)"([^>]*)>/g, (match, before: string, href: string, after: string) => {
      // Placeholder names are case-sensitive.
      if (/^\{\{(ticketLink|eventUrl|feedbackUrl|scheduleUrl)\}\}$/.test(href)) return match;
      // URL schemes are case-insensitive (the editor accepts HTTPS://…).
      if (!/^(https?:\/\/|mailto:)/i.test(href)) return `<a${before}${after}>`;
      let changed = false;
      const kept = href.replace(PRIVATE_PLACEHOLDER, (_token, key: string) => {
        changed = true;
        removed.add(key);
        return "";
      });
      return changed ? `<a${before} href="${kept}"${after}>` : match;
    });
  return { html: result, removedPrivateLinks: [...removed] };
}

export function sanitizeBroadcastHtml(html: string): string {
  return sanitizeBroadcastHtmlWithIssues(html).html;
}

/** Fields a broadcast design may use, selected alongside the event. */
export const broadcastBrandSelect = {
  coverImageUrl: true,
  page: { select: { accentColor: true } },
} as const;

/**
 * Event branding for a broadcast design: accent, cover, organisation logo,
 * date line and link. A sent broadcast passes its id so the design's "View the
 * event page" link carries the same campaign tags as the body's event links.
 */
export function broadcastBrandFor(event: {
  slug: string;
  startDateTime: Date;
  timezone: string;
  coverImageUrl: string | null;
  page: { accentColor: string | null } | null;
  organisation: { slug: string; logoUrl: string | null };
}, broadcastId?: string): BroadcastBrand {
  return {
    accentColor: event.page?.accentColor ?? null,
    coverImageUrl: event.coverImageUrl,
    logoUrl: event.organisation.logoUrl,
    dateLine: formatBroadcastEventDate(event.startDateTime, event.timezone),
    eventUrl: broadcastId
      ? broadcastTrackedEventUrl(event.organisation.slug, event.slug, broadcastId)
      : broadcastEventUrl(event.organisation.slug, event.slug),
  };
}
