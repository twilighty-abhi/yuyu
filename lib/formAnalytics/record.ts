import "server-only";

import { EventStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { EMAIL_DUPLICATE, EVENT_NOT_OPEN, GROUPED_EVENT_REGISTRATION, INVITE_ONLY_NOT_INVITED, SIGNED_IN_DUPLICATE } from "@/lib/rsvpCore";
import { isPageAnalyticsEnabled } from "@/lib/pageAnalytics/record";
import { isLikelyBot, isMobileUserAgent, optedOut, utcDay } from "@/lib/pageAnalytics/normalize";
import { formCounterStore } from "@/lib/formAnalytics/store";
import { formEventDelta, type FormEventBody, type FormOutcome, type GroupFormEventBody } from "@/lib/formAnalytics/normalize";
import { REGISTRATION_BUSY_MESSAGE } from "@/lib/transactionBusy";
import type { BookingOutcome, PassResult } from "@/lib/core/groupPasses";

/*
 * The request side of registration form counting (docs/FEATURES.md,
 * "Registration form"). Every function here is best effort: it never throws
 * and never changes what the visitor sees. The same people are left out as
 * for page visits: Do Not Track / Global Privacy Control, crawlers, and
 * everyone while the super admin's "Count page visits and registration form
 * use" switch is off. Only live events are counted, and for event group forms
 * (docs/EVENT_GROUPS.md, "Registration form") only published groups, in the
 * group's own store and tables, never its events'.
 */

const EVENT_TTL_MS = 60_000;
const MAX_CACHED = 5_000;

type LiveForm = { countable: boolean; keys: ReadonlySet<string>; expiresAt: number };
type Cache = {
  forms: Map<string, LiveForm>;
  /** "<orgSlug>/<eventSlug>" → the event id, or null when it is not live. */
  slugs: Map<string, { eventId: string | null; expiresAt: number }>;
  /** Event group id → whether it is published, and its current question keys. */
  groupForms: Map<string, LiveForm>;
  /** "<orgSlug>/<groupSlug>" → the group id, or null when it is not published. */
  groupSlugs: Map<string, { groupId: string | null; expiresAt: number }>;
};

// On globalThis so every bundle's copy of this module shares it.
const CACHE_KEY = Symbol.for("yuyu.formAnalyticsCache");

function cacheState(): Cache {
  const scope = globalThis as typeof globalThis & { [CACHE_KEY]?: Cache };
  const state = (scope[CACHE_KEY] ??= {} as Cache);
  // Filled field by field: a process may still hold an older shape of this object.
  state.forms ??= new Map();
  state.slugs ??= new Map();
  state.groupForms ??= new Map();
  state.groupSlugs ??= new Map();
  return state;
}

/** Tests only: forget cached events, event groups and question keys. */
export function invalidateFormAnalyticsCache() {
  const state = cacheState();
  state.forms.clear();
  state.slugs.clear();
  state.groupForms.clear();
  state.groupSlugs.clear();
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

/**
 * Whether an event group is published (as its public page and booking
 * require; an owner's preview of an unpublished group is never counted) and
 * the keys of its current questions (EventGroupField.key). Cached like liveForm.
 */
async function liveGroupForm(groupId: string, now = Date.now()): Promise<LiveForm> {
  const { groupForms } = cacheState();
  const cached = groupForms.get(groupId);
  if (cached && cached.expiresAt > now) return cached;
  const group = await prisma.eventGroup.findUnique({ where: { id: groupId }, select: { isPublished: true, fields: { select: { key: true } } } });
  const countable = group?.isPublished === true;
  const entry: LiveForm = { countable, keys: new Set(countable ? group!.fields.map((field) => field.key) : []), expiresAt: now + EVENT_TTL_MS };
  if (groupForms.size >= MAX_CACHED) groupForms.clear();
  groupForms.set(groupId, entry);
  return entry;
}

/** The published event group at a public address, or null. `lookup: false` answers from the cache only. */
async function liveGroupId(target: { orgSlug: string; groupSlug: string }, lookup: boolean, now = Date.now()): Promise<string | null> {
  const { groupSlugs } = cacheState();
  const id = `${target.orgSlug}/${target.groupSlug}`;
  const cached = groupSlugs.get(id);
  if (cached && cached.expiresAt > now) return cached.groupId;
  if (!lookup) return null;
  const group = await prisma.eventGroup.findFirst({ where: { slug: target.groupSlug, organisation: { slug: target.orgSlug } }, select: { id: true, isPublished: true } });
  const groupId = group?.isPublished === true ? group.id : null;
  if (groupSlugs.size >= MAX_CACHED) groupSlugs.clear();
  groupSlugs.set(id, { groupId, expiresAt: now + EVENT_TTL_MS });
  return groupId;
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

/**
 * One step reported by the browser tracker on an event group's page
 * (POST /api/form-events with `g`). Counted in the group store only, with
 * question references checked against the group's current questions.
 */
export async function recordGroupFormEvent(body: GroupFormEventBody, headers: Headers, now = new Date()): Promise<boolean> {
  try {
    if (await shouldSkip(headers)) return false;
    const form = await liveGroupForm(body.g);
    if (!form.countable) return false;
    await formCounterStore("group").add(utcDay(now), body.g, formEventDelta(body, form.keys));
    return true;
  } catch {
    return false;
  }
}

/** lib/core/groupPasses.ts refusals that mean the chosen events no longer take this booking. */
const GROUP_CLOSED = [/ has closed\.$/, / needs no registration: /, /^One of the chosen events is no longer available\./, /^One of the chosen events is (?:no longer|not) part of this group\./];
/** Refusals that are not about the answers: the group is gone, or the database was busy. */
const GROUP_OTHER = new Set(["Event group not found.", REGISTRATION_BUSY_MESSAGE]);

/**
 * How an event group booking request ended, in the funnel's terms: a new
 * booking is "registered", an email that already has a booking "existing"
 * (counted apart, so the completion rate is not inflated); a refusal is
 * sorted by its reason, with anything about the answers "refusedInvalid".
 * Rate-limit refusals never reach bookGroupPasses: the action counts them
 * as "refusedLimited" itself.
 */
export function groupFormOutcome(result: PassResult<BookingOutcome>): FormOutcome {
  if (result.ok) return result.data.kind === "created" ? "registered" : "existing";
  if (GROUP_CLOSED.some((pattern) => pattern.test(result.error))) return "refusedClosed";
  if (GROUP_OTHER.has(result.error)) return "refusedOther";
  return "refusedInvalid";
}

/**
 * The end of a booking request sent from a tracked event group form
 * (`funnel: true` to bookGroupPassesAction, run in `after()`): one "sent"
 * plus its outcome, one per request however many people or events it holds,
 * for a published group only. A request refused by the rate limit is counted
 * only when the group is already in the cache, so a flood of refused requests
 * never reaches the database. `options.skip` is asked last, once the request
 * would otherwise be counted (the action passes its owner/admin check there,
 * so a refused flood never pays for it).
 */
export async function recordGroupFormOutcome(
  target: { orgSlug: string; groupSlug: string },
  how: FormOutcome | (() => FormOutcome),
  headers: Headers,
  now = new Date(),
  options: { skip?: () => boolean | Promise<boolean> } = {},
): Promise<boolean> {
  try {
    if (await shouldSkip(headers)) return false;
    const outcome = typeof how === "function" ? how() : how;
    const groupId = await liveGroupId(target, outcome !== "refusedLimited");
    if (!groupId) return false;
    if (options.skip && (await options.skip())) return false;
    const mobile = outcome === "registered" && isMobileUserAgent(headers.get("user-agent"));
    await formCounterStore("group").add(utcDay(now), groupId, { counts: { submitted: 1, [outcome]: 1, ...(mobile ? { mobileRegistered: 1 } : {}) }, fields: new Map() });
    return true;
  } catch {
    return false;
  }
}
