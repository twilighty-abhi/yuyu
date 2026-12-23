import "server-only";

import { EventStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { EMAIL_DUPLICATE, EVENT_NOT_OPEN, GROUPED_EVENT_REGISTRATION, INVITE_ONLY_NOT_INVITED, SIGNED_IN_DUPLICATE } from "@/lib/rsvpCore";
import { isPageAnalyticsEnabled } from "@/lib/pageAnalytics/record";
import { isLikelyBot, isMobileUserAgent, optedOut, utcDay } from "@/lib/pageAnalytics/normalize";
import { formCounterStore } from "@/lib/formAnalytics/store";
import { formEventDelta, type FormEventBody, type FormOutcome } from "@/lib/formAnalytics/normalize";

/*
 * The request side of registration form counting (docs/FEATURES.md,
 * "Registration form"). Every function here is best effort: it never throws
 * and never changes what the visitor sees. The same people are left out as
 * for page visits: Do Not Track / Global Privacy Control, crawlers, and
 * everyone while the super admin's "Count page visits and registration form
 * use" switch is off. Only live events are counted.
 */

const EVENT_TTL_MS = 60_000;
const MAX_CACHED = 5_000;

type LiveForm = { countable: boolean; keys: ReadonlySet<string>; expiresAt: number };
type Cache = {
  forms: Map<string, LiveForm>;
  /** "<orgSlug>/<eventSlug>" → the event id, or null when it is not live. */
  slugs: Map<string, { eventId: string | null; expiresAt: number }>;
};

// On globalThis so every bundle's copy of this module shares it.
const CACHE_KEY = Symbol.for("yuyu.formAnalyticsCache");

function cacheState(): Cache {
  const scope = globalThis as typeof globalThis & { [CACHE_KEY]?: Cache };
  scope[CACHE_KEY] ??= { forms: new Map(), slugs: new Map() };
  return scope[CACHE_KEY]!;
}

/** Tests only: forget cached events and question keys. */
export function invalidateFormAnalyticsCache() {
  const state = cacheState();
  state.forms.clear();
  state.slugs.clear();
}

/**
 * Whether an event is live (published, with a released website, as the
 * public page requires) and the keys of its current questions. Cached
 * briefly; callers answer the same either way, so this reveals nothing.
 */
async function liveForm(eventId: string, now = Date.now()): Promise<LiveForm> {
  const { forms } = cacheState();
  const cached = forms.get(eventId);
  if (cached && cached.expiresAt > now) return cached;
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: { status: true, page: { select: { isPublished: true } }, registrationForm: { select: { fields: { select: { key: true } } } } },
  });
  const countable = event?.status === EventStatus.PUBLISHED && event.page?.isPublished === true;
  const entry: LiveForm = { countable, keys: new Set(countable ? event!.registrationForm?.fields.map((field) => field.key) ?? [] : []), expiresAt: now + EVENT_TTL_MS };
  if (forms.size >= MAX_CACHED) forms.clear();
  forms.set(eventId, entry);
  return entry;
}

/** The live event at a public address, or null. `lookup: false` answers from the cache only. */
async function liveEventId(target: { orgSlug: string; eventSlug: string }, lookup: boolean, now = Date.now()): Promise<string | null> {
  const { slugs } = cacheState();
  const id = `${target.orgSlug}/${target.eventSlug}`;
  const cached = slugs.get(id);
  if (cached && cached.expiresAt > now) return cached.eventId;
  if (!lookup) return null;
  const event = await prisma.event.findFirst({
    where: { slug: target.eventSlug, organisation: { slug: target.orgSlug } },
    select: { id: true, status: true, page: { select: { isPublished: true } } },
  });
  const eventId = event && event.status === EventStatus.PUBLISHED && event.page?.isPublished === true ? event.id : null;
  if (slugs.size >= MAX_CACHED) slugs.clear();
  slugs.set(id, { eventId, expiresAt: now + EVENT_TTL_MS });
  return eventId;
}

async function shouldSkip(headers: Headers): Promise<boolean> {
  return optedOut(headers) || isLikelyBot(headers.get("user-agent")) || !(await isPageAnalyticsEnabled());
}

/** One step reported by the browser tracker (POST /api/form-events). */
export async function recordFormEvent(body: FormEventBody, headers: Headers, now = new Date()): Promise<boolean> {
  try {
    if (await shouldSkip(headers)) return false;
    const form = await liveForm(body.e);
    if (!form.countable) return false;
    await formCounterStore().add(utcDay(now), body.e, formEventDelta(body, form.keys));
    return true;
  } catch {
    return false;
  }
}

type RsvpAnswer = { ok: true; data?: { ticketToken?: string | null } | null } | { ok: false; error: string; code?: string; fieldErrors?: unknown };

/** How a registration request ended, in the funnel's terms. */
export function formOutcome(result: RsvpAnswer): FormOutcome {
  if (result.ok) return result.data?.ticketToken ? "registered" : "existing";
  if (result.code === "PASS_REQUIRED" || result.error === EVENT_NOT_OPEN || result.error === INVITE_ONLY_NOT_INVITED || result.error === GROUPED_EVENT_REGISTRATION) return "refusedClosed";
  if (result.error === SIGNED_IN_DUPLICATE || result.error === EMAIL_DUPLICATE) return "existing";
  if (result.error === "Could not save your RSVP." || result.error === "Event not found.") return "refusedOther";
  return "refusedInvalid";
}

/**
 * The end of a registration request sent from a tracked form (`funnel: true`,
 * POST /api/rsvp, run in `after()`): one "sent" plus its outcome. A request
 * refused by the rate limit is counted only when the event is already in the
 * cache, so a flood of refused requests never reaches the database.
 */
export async function recordFormOutcome(target: { orgSlug: string; eventSlug: string }, how: FormOutcome | (() => FormOutcome), headers: Headers, now = new Date()): Promise<boolean> {
  try {
    if (await shouldSkip(headers)) return false;
    const outcome = typeof how === "function" ? how() : how;
    const eventId = await liveEventId(target, outcome !== "refusedLimited");
    if (!eventId) return false;
    const mobile = outcome === "registered" && isMobileUserAgent(headers.get("user-agent"));
    await formCounterStore().add(utcDay(now), eventId, { counts: { submitted: 1, [outcome]: 1, ...(mobile ? { mobileRegistered: 1 } : {}) }, fields: new Map() });
    return true;
  } catch {
    return false;
  }
}
