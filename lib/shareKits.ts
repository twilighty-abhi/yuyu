import { normalizeTrafficValue } from "@/lib/pageAnalytics/normalize";

/*
 * Speaker, sponsor and attendee share kits (docs/FEATURES.md, "Share kits").
 * Pure rules shared by the image route, the dashboard and the ticket page, so
 * they can be unit-tested without Prisma or next/og.
 *
 * A kit is an image in three sizes, ready-to-copy post text and a tracked
 * link to the public event page. The link carries utm values that page
 * visits already count (`EventTrafficSource`), so sign-ups from a speaker's
 * or sponsor's posts show up in Analytics without any new tracking. Only the
 * public event page link is ever tagged: never a ticket, pass or other
 * capability link (the same rule as lib/broadcastLinks.ts).
 */

export const SHARE_KIT_KINDS = ["speaker", "sponsor"] as const;
export type ShareKitKind = (typeof SHARE_KIT_KINDS)[number];
/** Who a card is for: a speaker, a sponsor, or a guest saying they are going. */
export type ShareCardKind = ShareKitKind | "attendee";

export const SHARE_KIT_FORMATS = {
  /** Instagram and most feeds. */
  square: { width: 1080, height: 1080, label: "Square", detail: "1080 × 1080" },
  /** Stories and status updates. */
  story: { width: 1080, height: 1920, label: "Story", detail: "1080 × 1920" },
  /** LinkedIn, X and link previews. */
  landscape: { width: 1200, height: 627, label: "Landscape", detail: "1200 × 627" },
} as const;
export type ShareKitFormat = keyof typeof SHARE_KIT_FORMATS;
export const SHARE_KIT_FORMAT_KEYS = Object.keys(SHARE_KIT_FORMATS) as ShareKitFormat[];
export const DEFAULT_SHARE_KIT_FORMAT: ShareKitFormat = "square";

/** Matches the `EventPage_share_kit_background_known` CHECK constraint. */
export const SHARE_KIT_BACKGROUNDS = ["ink", "accent", "light", "cover"] as const;
export type ShareKitBackground = (typeof SHARE_KIT_BACKGROUNDS)[number];
export const DEFAULT_SHARE_KIT_BACKGROUND: ShareKitBackground = "ink";

export const SHARE_KIT_BACKGROUND_LABELS: Record<ShareKitBackground, { label: string; hint: string }> = {
  ink: { label: "Ink", hint: "Dark, with white text" },
  accent: { label: "Event colour", hint: "The event page's accent colour" },
  light: { label: "Light", hint: "Off-white, with dark text" },
  cover: { label: "Cover image", hint: "The event's cover image, darkened (ink when there is none)" },
};

/** The utm values of a speaker's or sponsor's tracked link. */
export const SHARE_KIT_UTM_MEDIUM = "social";
export const ATTENDEE_UTM_SOURCE = "attendee";
const CAMPAIGN_PREFIX: Record<ShareKitKind, string> = { speaker: "sp-", sponsor: "sn-" };

/** A record id as the routes accept it (a cuid). */
const RECORD_ID = /^[a-z0-9]{20,40}$/;

export function isShareKitKind(value: unknown): value is ShareKitKind {
  return typeof value === "string" && (SHARE_KIT_KINDS as readonly string[]).includes(value);
}

export function isShareKitRecordId(value: unknown): value is string {
  return typeof value === "string" && RECORD_ID.test(value);
}

export function isShareKitBackground(value: unknown): value is ShareKitBackground {
  return typeof value === "string" && (SHARE_KIT_BACKGROUNDS as readonly string[]).includes(value);
}

/** The `format` query value, or the default for a missing one; null for anything unknown. */
export function parseShareKitFormat(raw: string | null | undefined): ShareKitFormat | null {
  if (raw === null || raw === undefined || raw === "") return DEFAULT_SHARE_KIT_FORMAT;
  return Object.hasOwn(SHARE_KIT_FORMATS, raw) ? (raw as ShareKitFormat) : null;
}

/** A stored background, falling back to ink for anything the CHECK would refuse. */
export function shareKitBackground(raw: string | null | undefined): ShareKitBackground {
  return isShareKitBackground(raw) ? raw : DEFAULT_SHARE_KIT_BACKGROUND;
}

/**
 * The `utm_campaign` of one speaker's or sponsor's link ("sp-" or "sn-" and
 * the record id), already in the form page visits store it
 * (lib/pageAnalytics/normalize.ts), so Analytics can match a stored source
 * row back to the speaker or sponsor exactly.
 */
export function shareKitCampaign(kind: ShareKitKind, id: string): string {
  return normalizeTrafficValue(`${CAMPAIGN_PREFIX[kind]}${id}`);
}

/** `utm_source=speaker&utm_medium=social&utm_campaign=sp-<id>` (sponsors: `sponsor` and `sn-<id>`). */
export function shareKitUtmQuery(kind: ShareKitKind, id: string): string {
  return new URLSearchParams({ utm_source: kind, utm_medium: SHARE_KIT_UTM_MEDIUM, utm_campaign: shareKitCampaign(kind, id) }).toString();
}

/** The public event page path for an organisation and event slug. */
export function eventPagePath(orgSlug: string, eventSlug: string): string {
  return `/${encodeURIComponent(orgSlug)}/${encodeURIComponent(eventSlug)}`;
}

/** The tracked link a speaker or sponsor shares: the public event page with their utm values. */
export function shareKitLink(origin: string, orgSlug: string, eventSlug: string, kind: ShareKitKind, id: string): string {
  return `${origin.replace(/\/$/, "")}${eventPagePath(orgSlug, eventSlug)}?${shareKitUtmQuery(kind, id)}`;
}

/**
 * The link a guest shares. It says only that it came from a guest
 * (`utm_source=attendee&utm_medium=social`), never which guest: there is no
 * campaign, so nothing ties a visit back to a registration.
 */
export function attendeeShareLink(origin: string, orgSlug: string, eventSlug: string): string {
  const query = new URLSearchParams({ utm_source: ATTENDEE_UTM_SOURCE, utm_medium: SHARE_KIT_UTM_MEDIUM }).toString();
  return `${origin.replace(/\/$/, "")}${eventPagePath(orgSlug, eventSlug)}?${query}`;
}

/** The image route of a speaker's or sponsor's kit, without its query. */
export function shareKitImageBase(kind: ShareKitKind, id: string): string {
  return `/api/share-kit/${kind}/${encodeURIComponent(id)}`;
}

/** One image of a speaker's or sponsor's kit. `download` asks for an attachment. */
export function shareKitImagePath(kind: ShareKitKind, id: string, format: ShareKitFormat, download = false): string {
  const query = new URLSearchParams({ format });
  if (download) query.set("download", "1");
  return `${shareKitImageBase(kind, id)}?${query.toString()}`;
}

/** Which speaker or sponsor a stored campaign belongs to, or null for any other campaign. */
export function shareKitCampaignOwner(source: string, medium: string, campaign: string): { kind: ShareKitKind; id: string } | null {
  if (medium !== SHARE_KIT_UTM_MEDIUM || !isShareKitKind(source)) return null;
  const prefix = CAMPAIGN_PREFIX[source];
  if (!campaign.startsWith(prefix)) return null;
  const id = campaign.slice(prefix.length);
  return isShareKitRecordId(id) ? { kind: source, id } : null;
}

/** Cut text to `max` characters on a word boundary where possible, with an ellipsis. */
export function clampText(value: string, max: number): string {
  const text = value.replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:–-]+$/, "")}…`;
}

/** The line above the event title on each kind of card. */
export function shareCardOverline(kind: ShareCardKind): string {
  if (kind === "speaker") return "I’m speaking at";
  if (kind === "sponsor") return "Proud partner of";
  return "I’m going to";
}

export type SharePostInput = {
  kind: ShareCardKind;
  eventTitle: string;
  dateLine: string;
  link: string;
  /** A speaker's first session, when they have a published one. */
  sessionTitle?: string | null;
  /**
   * Whether the event takes online registration (lib/walkInRules.ts
   * `takesOnlineRegistration`). Defaults to true; a walk-in-only grouped
   * event takes none, so its posts must not promise a sign-up.
   */
  takesRegistration?: boolean;
};

/** Ready-to-copy post text. Plain text: the person edits it before posting. */
export function sharePostText({ kind, eventTitle, dateLine, link, sessionTitle, takesRegistration = true }: SharePostInput): string {
  const title = eventTitle.trim();
  const when = dateLine.trim();
  const register = takesRegistration ? ", it’s free to register" : "";
  if (kind === "speaker") {
    const session = sessionTitle?.trim() ? ` about “${sessionTitle.trim()}”` : "";
    return `I’m speaking at ${title}${session} on ${when}. Come along${register}: ${link}`;
  }
  if (kind === "sponsor") return `We’re proud to partner with ${title} on ${when}. Join us${register}: ${link}`;
  return `I’m going to ${title} on ${when}. Come along${register}: ${link}`;
}

/**
 * Who a kit is emailed to. Sponsors are emailed through their sponsor
 * portal contacts (roadmap 6.2, docs/SPONSOR_PORTAL.md: Event page →
 * Sponsors → **Email share kit**, outbox kind `sponsor-share-kit`), speakers
 * at their private address from the speaker portal (roadmap 4.5,
 * docs/SPEAKER_PORTAL.md: Event page → Speakers → **Email share kit**,
 * outbox kind `speaker-share-kit`); both organiser-pressed. Null without an
 * address, and the dashboard then disables the button.
 */
export function shareKitEmailRecipient(record: { kind: ShareKitKind; id: string; email?: string | null }): string | null {
  const email = record.email?.trim();
  return email ? email : null;
}
