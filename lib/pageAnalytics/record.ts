import "server-only";

import { createHash } from "node:crypto";
import { EventStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { getClientIpFromHeaders } from "@/lib/rateLimit";
import { counterStore, type TargetInput } from "@/lib/pageAnalytics/store";
import { entrySource, isLikelyBot, isMobileUserAgent, optedOut, utcDay, viewTarget, type PageTarget, type PageViewBody, type VisitSourceInput } from "@/lib/pageAnalytics/normalize";

/*
 * The request side of page visit counting. Every function here is best
 * effort: it never throws and never changes what the visitor sees, so a
 * Redis or database problem only means a visit is not counted.
 */

const SETTING_TTL_MS = 30_000;
const EVENT_TTL_MS = 60_000;
const MAX_CACHED_EVENTS = 5_000;

type Cache = {
  setting: { enabled: boolean; expiresAt: number } | null;
  events: Map<string, { countable: boolean; expiresAt: number }>;
  groups: Map<string, { countable: boolean; expiresAt: number }>;
};

// On globalThis so Server Actions (the super-admin switch) and route handlers share it.
const CACHE_KEY = Symbol.for("yuyu.pageAnalyticsCache");

function cacheState(): Cache {
  const scope = globalThis as typeof globalThis & { [CACHE_KEY]?: Cache };
  scope[CACHE_KEY] ??= { setting: null, events: new Map(), groups: new Map() };
  return scope[CACHE_KEY]!;
}

/** Super admin → Settings → "Count page visits" (on unless turned off). */
export async function isPageAnalyticsEnabled(now = Date.now()): Promise<boolean> {
  const state = cacheState();
  if (state.setting && state.setting.expiresAt > now) return state.setting.enabled;
  const row = await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: { pageAnalyticsEnabled: true } });
  const enabled = row?.pageAnalyticsEnabled ?? true;
  state.setting = { enabled, expiresAt: now + SETTING_TTL_MS };
  return enabled;
}

/** Called after the setting changes, so this process stops (or starts) counting at once. */
export function invalidatePageAnalyticsCache() {
  const state = cacheState();
  state.setting = null;
  state.events.clear();
  state.groups.clear();
}

/**
 * Only live events are counted: published, with a released website, as the
 * public page itself requires. The answer is cached briefly, and the caller
 * answers the same either way, so this reveals nothing about an event.
 */
async function isCountableEvent(eventId: string, now = Date.now()): Promise<boolean> {
  const { events } = cacheState();
  const cached = events.get(eventId);
  if (cached && cached.expiresAt > now) return cached.countable;
  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { status: true, page: { select: { isPublished: true } } } });
  const countable = event?.status === EventStatus.PUBLISHED && event.page?.isPublished === true;
  if (events.size >= MAX_CACHED_EVENTS) events.clear();
  events.set(eventId, { countable, expiresAt: now + EVENT_TTL_MS });
  return countable;
}

/**
 * An event group's page is counted only while the group is published, as
 * the public group page itself requires (an owner's preview of an
 * unpublished group never renders the beacon either). Cached like events.
 */
async function isCountableGroup(groupId: string, now = Date.now()): Promise<boolean> {
  const { groups } = cacheState();
  const cached = groups.get(groupId);
  if (cached && cached.expiresAt > now) return cached.countable;
  const group = await prisma.eventGroup.findUnique({ where: { id: groupId }, select: { isPublished: true } });
  const countable = group?.isPublished === true;
  if (groups.size >= MAX_CACHED_EVENTS) groups.clear();
  groups.set(groupId, { countable, expiresAt: now + EVENT_TTL_MS });
  return countable;
}

function isCountable(target: PageTarget): Promise<boolean> {
  return target.kind === "group" ? isCountableGroup(target.id) : isCountableEvent(target.id);
}

/** This site's own host name, so a move between its pages is never a "source". */
export function ownHost(): string | null {
  try {
    return new URL(process.env.NEXT_PUBLIC_BASE_URL ?? "").hostname;
  } catch {
    return null;
  }
}

/**
 * Requests that are never counted: opted out, a crawler, or counting is off.
 * Also used by the sponsor report's clicks and booth scans (lib/sponsorStats.ts).
 */
export async function shouldSkip(headers: Headers): Promise<boolean> {
  return optedOut(headers) || isLikelyBot(headers.get("user-agent")) || !(await isPageAnalyticsEnabled());
}

/**
 * One view of a live event's public pages, or of a published event group's
 * page. The visitor hash mixes the day's random salt, the client address,
 * the user agent and the event (or `g:` and the group), so the same person
 * on two pages, or on two days, gives unrelated hashes.
 */
export async function recordPageView(body: PageViewBody, headers: Headers, now = new Date()): Promise<boolean> {
  try {
    if (await shouldSkip(headers)) return false;
    const target = viewTarget(body);
    if (!(await isCountable(target))) return false;
    const store = counterStore();
    const day = utcDay(now);
    const salt = await store.dailySalt(day);
    const userAgent = headers.get("user-agent") ?? "";
    const subject = target.kind === "event" ? target.id : `g:${target.id}`;
    const visitorHash = createHash("sha256").update(`${salt}\n${getClientIpFromHeaders(headers)}\n${userAgent}\n${subject}`).digest("hex");
    await store.addView(day, target, { mobile: isMobileUserAgent(userAgent), visitorHash, source: body.i ? null : entrySource(body, ownHost()) });
    return true;
  } catch {
    return false;
  }
}

/**
 * The Partners section of a live event's page came into view (the sponsor
 * report, docs/SPONSOR_PORTAL.md). Sent once per page load by
 * `SponsorSectionBeacon`; the same rules as a page view apply.
 */
export async function recordSponsorSectionView(eventId: string, headers: Headers, now = new Date()): Promise<boolean> {
  try {
    if (await shouldSkip(headers)) return false;
    if (!(await isCountableEvent(eventId))) return false;
    await counterStore().addSponsorSectionView(utcDay(now), eventId);
    return true;
  } catch {
    return false;
  }
}

/**
 * A visit through a short link (the redirect itself, before the page loads):
 * an event id, or `{ kind: "group", id }` for an event group's link.
 */
export async function recordShortLinkVisit(target: TargetInput, headers: Headers, now = new Date()): Promise<void> {
  try {
    if (await shouldSkip(headers)) return;
    await counterStore().addShortLinkVisit(utcDay(now), target);
  } catch {
    // Best effort.
  }
}

/**
 * A visit through a published event group's short link. The redirect knows
 * the group by its address only, so the id is looked up here, after the
 * redirect was sent (`after()` in lib/shortLinkResolve.ts).
 */
export async function recordGroupShortLinkVisit(target: { orgSlug: string; groupSlug: string }, headers: Headers, now = new Date()): Promise<void> {
  try {
    if (await shouldSkip(headers)) return;
    const group = await prisma.eventGroup.findFirst({ where: { slug: target.groupSlug, isPublished: true, organisation: { slug: target.orgSlug } }, select: { id: true } });
    if (!group) return;
    await counterStore().addShortLinkVisit(utcDay(now), { kind: "group", id: group.id });
  } catch {
    // Best effort.
  }
}

/**
 * A registration made in a visit that arrived from `visit`. Called by
 * `POST /api/rsvp` only after a registration was created; the source is
 * normalised again here, whatever the browser sent.
 */
export async function recordRegistrationSource(target: { orgSlug: string; eventSlug: string }, visit: VisitSourceInput, headers: Headers, now = new Date()): Promise<void> {
  try {
    if (optedOut(headers) || !(await isPageAnalyticsEnabled())) return;
    const event = await prisma.event.findFirst({ where: { slug: target.eventSlug, organisation: { slug: target.orgSlug } }, select: { id: true } });
    if (!event) return;
    await counterStore().addRegistration(utcDay(now), event.id, entrySource(visit, ownHost()));
  } catch {
    // Best effort.
  }
}

/**
 * A new booking made through a published event group's page, in a visit that
 * arrived from `visit` (docs/EVENT_GROUPS.md, "Page visits"). Called by the
 * group booking action only after a booking was created, once per booking
 * however many people and events it holds; the source is normalised again
 * here, whatever the browser sent.
 */
export async function recordGroupRegistrationSource(target: { orgSlug: string; groupSlug: string }, visit: VisitSourceInput, headers: Headers, now = new Date()): Promise<void> {
  try {
    if (optedOut(headers) || !(await isPageAnalyticsEnabled())) return;
    const group = await prisma.eventGroup.findFirst({ where: { slug: target.groupSlug, isPublished: true, organisation: { slug: target.orgSlug } }, select: { id: true } });
    if (!group) return;
    await counterStore().addRegistration(utcDay(now), { kind: "group", id: group.id }, entrySource(visit, ownHost()));
  } catch {
    // Best effort.
  }
}
