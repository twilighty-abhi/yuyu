import "server-only";

import { cache } from "react";
import { prisma } from "@/lib/db";
import { utcDay } from "@/lib/pageAnalytics/normalize";
import { FORM_BUILTINS, FORM_STEPS, OTHER_FIELD_KEY, emptyFormCounts, type FormBuiltin, type FormCounts } from "@/lib/formAnalytics/normalize";

/*
 * Registration form numbers for the event Analytics tab (and, through
 * loadOrgFormFunnel, organisation analytics). The caller has already resolved
 * the event (or the organisation's events) and checked the viewer may see
 * registration numbers. Only daily counts per event and per question key are
 * stored, so only counts can come out: no answer, name or address.
 */

const DAY_MS = 86_400_000;
/** Days in the daily chart when no range is given, ending today (UTC). */
export const FORM_CHART_DAYS = 30;
/** Longest daily chart for a custom range: its last days. */
export const MAX_FORM_CHART_DAYS = 92;
/** Questions where fewer people stopped or needed a fix are added up, so no single person stands out. */
export const DROP_OFF_MIN = 3;
/** Events listed by name in the organisation rollup; the rest are added up. */
export const TOP_FORM_EVENTS = 10;
/** Organisation rollup: events where fewer tabs started the form are only in the totals. */
export const ORG_EVENT_MIN_STARTED = 5;

/** Inclusive UTC days. */
export type FormRange = { from: Date; to: Date };

export type FormFunnelStepKey = "views" | "opened" | "started" | "submitted" | "registered";
export type FormFunnelStep = { key: FormFunnelStepKey; label: string; value: number; percentOfPrevious: number | null; overflow: boolean };
export type FormDay = { day: string; opened: number; started: number; registered: number; abandoned: number };
export type FormFunnel = {
  views: number;
  opened: number;
  started: number;
  blocked: number;
  submitted: number;
  registered: number;
  mobileRegistered: number;
  existing: number;
  refused: { closed: number; invalid: number; limited: number; other: number; total: number };
  abandoned: number;
  steps: FormFunnelStep[];
  /** Registered out of started (the usual form completion rate), or null before anyone started. */
  completionRate: number | null;
  /** Share of new registrations sent from a phone, or null before any. */
  mobileShare: number | null;
  days: FormDay[];
};
export type FieldDropOffKind = "builtin" | "question" | "removed" | "other";
export type FieldDropOff = { key: string; label: string; kind: FieldDropOffKind; lastTouched: number; furthest: number; blocked: number; shareOfAbandoned: number | null };

const STEP_LABELS: Record<FormFunnelStepKey, string> = {
  views: "Page views",
  opened: "Opened the form",
  started: "Started",
  submitted: "Sent",
  registered: "Registered",
};

export const BUILTIN_LABELS: Record<FormBuiltin, string> = {
  name: "Name",
  email: "Email",
  team: "Team choice",
  teamName: "Team name",
  seeker: "Looking for a team",
  children: "Children",
  consent: "Guardian consent",
  events: "Event choice",
  minor: "Minor or adult",
  guardian: "Guardian details",
  phone: "Parent's phone",
};

function percent(part: number, whole: number) {
  return whole > 0 ? Math.round((part / whole) * 100) : null;
}

/** The funnel numbers from summed counters and page views. A step larger than the one before is flagged, not turned into a percentage. */
export function funnelFromTotals(totals: FormCounts, views: number, days: FormDay[] = []): FormFunnel {
  const values: Record<FormFunnelStepKey, number> = { views, opened: totals.opened, started: totals.started, submitted: totals.submitted, registered: totals.registered };
  const order: FormFunnelStepKey[] = ["views", "opened", "started", "submitted", "registered"];
  const steps = order.map((key, index) => {
    const value = values[key];
    const previous = index > 0 ? values[order[index - 1]!] : null;
    const overflow = previous != null && value > previous;
    return { key, label: STEP_LABELS[key], value, percentOfPrevious: previous != null && previous > 0 && !overflow ? Math.round((value / previous) * 100) : null, overflow };
  });
  const refused = { closed: totals.refusedClosed, invalid: totals.refusedInvalid, limited: totals.refusedLimited, other: totals.refusedOther, total: 0 };
  refused.total = refused.closed + refused.invalid + refused.limited + refused.other;
  const completion = percent(totals.registered, totals.started);
  return {
    views,
    opened: totals.opened,
    started: totals.started,
    blocked: totals.blocked,
    submitted: totals.submitted,
    registered: totals.registered,
    mobileRegistered: totals.mobileRegistered,
    existing: totals.existing,
    refused,
    abandoned: totals.abandoned,
    steps,
    completionRate: completion == null ? null : Math.min(100, completion),
    mobileShare: percent(totals.mobileRegistered, totals.registered),
    days,
  };
}

/** The days the chart shows: the range (its last MAX_FORM_CHART_DAYS days), or the last FORM_CHART_DAYS days up to `now`. */
export function chartDays(range: FormRange | undefined, now: Date): string[] {
  const end = Date.parse(`${utcDay(range ? range.to : now)}T00:00:00Z`);
  const start = range ? Math.max(Date.parse(`${utcDay(range.from)}T00:00:00Z`), end - (MAX_FORM_CHART_DAYS - 1) * DAY_MS) : end - (FORM_CHART_DAYS - 1) * DAY_MS;
  const days: string[] = [];
  for (let at = start; at <= end; at += DAY_MS) days.push(utcDay(new Date(at)));
  return days;
}

export function fillFormDays(rows: Array<{ day: Date } & Pick<FormCounts, "opened" | "started" | "registered" | "abandoned">>, days: string[]): FormDay[] {
  const byDay = new Map(rows.map((row) => [utcDay(row.day), row]));
  return days.map((day) => {
    const row = byDay.get(day);
    return { day, opened: row?.opened ?? 0, started: row?.started ?? 0, registered: row?.registered ?? 0, abandoned: row?.abandoned ?? 0 };
  });
}

/**
 * Per question, summed over the range: built-ins first (Name, Email, …), then
 * the form's current questions in their current order, then questions since
 * removed (one row), then "Other questions": those below DROP_OFF_MIN on every
 * count and those beyond the daily key cap.
 */
export function rankDropOff(
  rows: Array<{ fieldKey: string; lastTouched: number; furthest: number; blocked: number }>,
  questions: Array<{ key: string; label: string }>,
  abandoned: number,
): FieldDropOff[] {
  const share = (value: number) => (abandoned > 0 ? Math.min(100, Math.round((value / abandoned) * 100)) : null);
  const byKey = new Map(rows.map((row) => [row.fieldKey, row]));
  const result: FieldDropOff[] = [];
  const removed = { lastTouched: 0, furthest: 0, blocked: 0 };
  const other = { lastTouched: 0, furthest: 0, blocked: 0 };
  const add = (target: typeof other, row: { lastTouched: number; furthest: number; blocked: number }) => {
    target.lastTouched += row.lastTouched;
    target.furthest += row.furthest;
    target.blocked += row.blocked;
  };
  const shown = (row: { lastTouched: number; furthest: number; blocked: number }) => Math.max(row.lastTouched, row.furthest, row.blocked) >= DROP_OFF_MIN;
  const place = (key: string, label: string, kind: FieldDropOffKind) => {
    const row = byKey.get(key);
    byKey.delete(key);
    if (!row) return;
    if (!shown(row)) return add(other, row);
    result.push({ key, label, kind, lastTouched: row.lastTouched, furthest: row.furthest, blocked: row.blocked, shareOfAbandoned: share(row.lastTouched) });
  };
  for (const code of FORM_BUILTINS) place(`@${code}`, BUILTIN_LABELS[code], "builtin");
  for (const question of questions) place(question.key, question.label, "question");
  const capped = byKey.get(OTHER_FIELD_KEY);
  if (capped) {
    add(other, capped);
    byKey.delete(OTHER_FIELD_KEY);
  }
  for (const [key, row] of byKey) {
    // "@…" that is no longer a built-in code is folded like any unknown key.
    if (key.startsWith("@")) add(other, row);
    else add(removed, row);
  }
  if (shown(removed)) result.push({ key: "removed", label: "Questions since removed", kind: "removed", ...removed, shareOfAbandoned: share(removed.lastTouched) });
  else add(other, removed);
  if (other.lastTouched || other.furthest || other.blocked) result.push({ key: "other", label: "Other questions", kind: "other", ...other, shareOfAbandoned: share(other.lastTouched) });
  return result;
}

function where(eventIds: string[], range: FormRange | undefined) {
  return { eventId: { in: eventIds }, ...(range ? { day: { gte: new Date(`${utcDay(range.from)}T00:00:00Z`), lte: new Date(`${utcDay(range.to)}T00:00:00Z`) } } : {}) };
}

const SUM_SELECT = Object.fromEntries(FORM_STEPS.map((step) => [step, true])) as Record<(typeof FORM_STEPS)[number], true>;

function toCounts(sum: Partial<Record<(typeof FORM_STEPS)[number], number | null>>): FormCounts {
  const counts = emptyFormCounts();
  for (const step of FORM_STEPS) counts[step] = sum[step] ?? 0;
  return counts;
}

async function loadFunnel(eventIds: string[], now: Date, range?: FormRange): Promise<FormFunnel | null> {
  if (eventIds.length === 0) return null;
  const days = chartDays(range, now);
  const chartWhere = { eventId: { in: eventIds }, day: { gte: new Date(`${days[0]}T00:00:00Z`), lte: new Date(`${days[days.length - 1]}T00:00:00Z`) } };
  const [totals, daily, views] = await Promise.all([
    prisma.eventFormDailyStat.aggregate({ where: where(eventIds, range), _sum: SUM_SELECT, _count: { _all: true } }),
    prisma.eventFormDailyStat.groupBy({ by: ["day"], where: chartWhere, _sum: { opened: true, started: true, registered: true, abandoned: true } }),
    prisma.eventPageDailyStat.aggregate({ where: where(eventIds, range), _sum: { views: true } }),
  ]);
  if (totals._count._all === 0) return null;
  const filled = fillFormDays(
    daily.map((row) => ({ day: row.day, opened: row._sum.opened ?? 0, started: row._sum.started ?? 0, registered: row._sum.registered ?? 0, abandoned: row._sum.abandoned ?? 0 })),
    days,
  );
  return funnelFromTotals(toCounts(totals._sum), views._sum.views ?? 0, filled);
}

/**
 * One event's registration form funnel, or null before anything was counted.
 * Without a range: all time, with the chart over the last 30 days.
 */
export const loadEventFormFunnel = cache(async (eventId: string, now: Date, range?: FormRange) => loadFunnel([eventId], now, range));

/** Where people who left the event's form stopped, per question (see rankDropOff). */
export async function loadEventFieldDropOff(eventId: string, abandoned: number, range?: FormRange): Promise<FieldDropOff[]> {
  const [rows, questions] = await Promise.all([
    prisma.eventFormFieldDailyStat.groupBy({ by: ["fieldKey"], where: where([eventId], range), _sum: { lastTouched: true, furthest: true, blocked: true } }),
    prisma.eventRegistrationField.findMany({ where: { form: { eventId } }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], select: { key: true, label: true } }),
  ]);
  return rankDropOff(
    rows.map((row) => ({ fieldKey: row.fieldKey, lastTouched: row._sum.lastTouched ?? 0, furthest: row._sum.furthest ?? 0, blocked: row._sum.blocked ?? 0 })),
    questions,
    abandoned,
  );
}

export type OrgFormEventRow = { eventId: string; opened: number; started: number; registered: number; abandoned: number; completionRate: number | null };

/**
 * The registration form across the given events of one organisation, plus
 * the events with the most starts. Events below ORG_EVENT_MIN_STARTED starts
 * are counted in the totals and in `otherEvents`, never listed alone.
 */
export async function loadOrgFormFunnel(eventIds: string[], now: Date, range?: FormRange) {
  const funnel = await loadFunnel(eventIds, now, range);
  if (!funnel) return null;
  const grouped = await prisma.eventFormDailyStat.groupBy({ by: ["eventId"], where: where(eventIds, range), _sum: { opened: true, started: true, registered: true, abandoned: true } });
  const rows: OrgFormEventRow[] = grouped
    .map((row) => {
      const started = row._sum.started ?? 0;
      const registered = row._sum.registered ?? 0;
      const completion = percent(registered, started);
      return { eventId: row.eventId, opened: row._sum.opened ?? 0, started, registered, abandoned: row._sum.abandoned ?? 0, completionRate: completion == null ? null : Math.min(100, completion) };
    })
    .sort((a, b) => b.started - a.started || b.registered - a.registered || a.eventId.localeCompare(b.eventId));
  const listed = rows.filter((row) => row.started >= ORG_EVENT_MIN_STARTED).slice(0, TOP_FORM_EVENTS);
  const listedIds = new Set(listed.map((row) => row.eventId));
  const rest = rows.filter((row) => !listedIds.has(row.eventId));
  const otherEvents = rest.length
    ? rest.reduce((sum, row) => ({ events: sum.events + 1, opened: sum.opened + row.opened, started: sum.started + row.started, registered: sum.registered + row.registered, abandoned: sum.abandoned + row.abandoned }), { events: 0, opened: 0, started: 0, registered: 0, abandoned: 0 })
    : null;
  return { ...funnel, perEvent: listed, otherEvents };
}
