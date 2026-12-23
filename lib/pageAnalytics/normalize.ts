import { z } from "@/lib/zod";

/*
 * Pure rules for cookieless page visit counting (docs/FEATURES.md, "Page
 * visits"). Free of Prisma, Redis and React so they can be unit-tested.
 *
 * What a browser may tell us is deliberately small: the event or event group
 * id, the host name it came from (never the referring URL), whether it moved
 * between the event's own pages, and the link's utm_source, utm_medium and
 * utm_campaign.
 * Nothing here identifies a person, and nothing is kept per visitor.
 */

/** Longest stored source, medium or campaign. */
export const TRAFFIC_VALUE_MAX = 64;
/** Sources kept per event (or event group) and day; later ones are added to OTHER_SOURCE. */
export const MAX_SOURCES_PER_DAY = 50;
export const OTHER_SOURCE = "other";

/**
 * A source, medium or campaign as it is stored: lowercase, runs of anything
 * outside [a-z0-9._-] turned into one hyphen, trimmed of hyphens and dots at
 * the ends, at most 64 characters. Empty when nothing usable is left.
 */
export function normalizeTrafficValue(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, TRAFFIC_VALUE_MAX)
    .replace(/[-.]+$/g, "");
}

/** Link-redirect hosts that stand for a well-known site. */
const HOST_ALIASES: Record<string, string> = {
  "t.co": "x.com",
  "twitter.com": "x.com",
  "l.facebook.com": "facebook.com",
  "lm.facebook.com": "facebook.com",
  "m.facebook.com": "facebook.com",
  "l.instagram.com": "instagram.com",
  "out.reddit.com": "reddit.com",
  "old.reddit.com": "reddit.com",
  "lnkd.in": "linkedin.com",
  "l.messenger.com": "messenger.com",
  "web.whatsapp.com": "whatsapp.com",
  "wa.me": "whatsapp.com",
  "com.google.android.gm": "gmail",
};

/**
 * A referring host name as a source: lowercase, without a leading "www.",
 * a known redirect host replaced by its site. Empty for anything that is not
 * a plain host name (an IP address, a port, a path).
 */
export function normalizeReferrerHost(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const host = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!/^[a-z0-9.-]{1,253}$/.test(host) || !host.includes(".") || /^[\d.]+$/.test(host)) return "";
  const bare = host.replace(/^www\./, "");
  return normalizeTrafficValue(HOST_ALIASES[bare] ?? bare);
}

export type TrafficSource = { source: string; medium: string; campaign: string };
export const DIRECT_SOURCE: TrafficSource = { source: "", medium: "", campaign: "" };

/** What the browser reports about how it arrived. Every field optional and short. */
export const visitSourceSchema = z
  .object({
    /** The referring host name only, or "" for none. */
    h: z.string().max(253).optional(),
    s: z.string().max(200).optional(),
    m: z.string().max(200).optional(),
    c: z.string().max(200).optional(),
  })
  .strict();
export type VisitSourceInput = z.infer<typeof visitSourceSchema>;

/**
 * The source of a visit's first page: the link's utm values when it has a
 * utm_source, otherwise the referring site, otherwise direct. A referrer on
 * this site itself is direct, because the visit started here.
 */
export function entrySource(input: VisitSourceInput, ownHost: string | null): TrafficSource {
  const utmSource = normalizeTrafficValue(input.s);
  if (utmSource) return { source: utmSource, medium: normalizeTrafficValue(input.m), campaign: normalizeTrafficValue(input.c) };
  const host = normalizeReferrerHost(input.h);
  const own = ownHost ? normalizeReferrerHost(ownHost) : "";
  if (!host || host === own) return DIRECT_SOURCE;
  return { source: host, medium: "", campaign: "" };
}

const recordId = z.string().regex(/^[a-z0-9]{20,40}$/);
/** True when the visitor moved here from another page of this site: a view, not an entry. */
const internalMove = z.boolean().optional();

/** One view of an event's public pages: the event id (a cuid). */
export const eventPageViewSchema = z.object({ e: recordId, i: internalMove }).merge(visitSourceSchema).strict();
/** One view of an event group's public page: the group id (a cuid). */
export const groupPageViewSchema = z.object({ g: recordId, i: internalMove }).merge(visitSourceSchema).strict();

/**
 * The body of `POST /api/visits`: one page view of exactly one target, an
 * event (`e`) or an event group (`g`). Both objects are strict, so a body
 * naming both (or neither) matches neither and is refused.
 */
export const pageViewBodySchema = z.union([eventPageViewSchema, groupPageViewSchema]);
export type EventPageViewBody = z.infer<typeof eventPageViewSchema>;
export type GroupPageViewBody = z.infer<typeof groupPageViewSchema>;
export type PageViewBody = EventPageViewBody | GroupPageViewBody;

/** What a page visit counts towards: an event's pages or an event group's page. */
export type PageTarget = { kind: "event" | "group"; id: string };

/** The target a parsed view body names. */
export function viewTarget(body: PageViewBody): PageTarget {
  return "g" in body ? { kind: "group", id: body.g } : { kind: "event", id: body.e };
}

/**
 * Crawlers, link previews and headless browsers. They rarely run the page's
 * script, so this mostly catches previews that do; a miss only adds a view.
 */
const BOT_PATTERN =
  /bot\b|bot\/|crawl|spider|slurp|preview|facebookexternalhit|embedly|quora link|headless|phantomjs|puppeteer|playwright|selenium|lighthouse|pagespeed|curl\/|wget\/|python-requests|python-urllib|go-http-client|okhttp|java\/|node-fetch|axios\//i;

export function isLikelyBot(userAgent: string | null | undefined): boolean {
  if (!userAgent || userAgent.length < 12) return true;
  return BOT_PATTERN.test(userAgent);
}

export function isMobileUserAgent(userAgent: string | null | undefined): boolean {
  return Boolean(userAgent && /Mobi|iPhone|iPod|Android.+Mobile|Windows Phone/i.test(userAgent));
}

/** The visitor asked not to be tracked (Global Privacy Control or Do Not Track). */
export function optedOut(headers: Headers): boolean {
  return headers.get("sec-gpc") === "1" || headers.get("dnt") === "1";
}

/** The UTC calendar day of an instant, as YYYY-MM-DD. */
export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** The key one source is counted under in Redis, and back. Tabs never appear in a normalised value. */
export function sourceKey(source: TrafficSource): string {
  return `${source.source}\t${source.medium}\t${source.campaign}`;
}

export function parseSourceKey(key: string): TrafficSource | null {
  const parts = key.split("\t");
  if (parts.length !== 3) return null;
  const [source, medium, campaign] = parts.map(normalizeTrafficValue) as [string, string, string];
  return { source, medium, campaign };
}

/** How an organiser sees a source: "Direct", a site, or the utm values. */
export function sourceLabel(source: TrafficSource): string {
  if (!source.source) return "Direct or unknown";
  if (source.source === OTHER_SOURCE && !source.medium && !source.campaign) return "Other sources";
  return source.source;
}
