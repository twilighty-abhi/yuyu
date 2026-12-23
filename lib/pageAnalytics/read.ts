import "server-only";

import { cache } from "react";
import { prisma } from "@/lib/db";
import { sourceLabel, utcDay, type TrafficSource } from "@/lib/pageAnalytics/normalize";

/*
 * Page visit numbers for the event Analytics tab, the event group page and
 * organisation analytics. The caller has already resolved the event (or the
 * group, or the organisation's events and groups) and checked the viewer may
 * see registration numbers. Only daily counts are
 * stored, so only counts can come out.
 */

const DAY_MS = 86_400_000;
/** Days in the daily chart, ending today (UTC). */
export const VISIT_CHART_DAYS = 30;
/** Sources listed by name; the rest are added up. */
export const TOP_SOURCES = 8;

export type VisitDay = { day: string; views: number; visitors: number };
export type VisitSourceRow = TrafficSource & { label: string; views: number; registrations: number };
export type PageVisits = {
  views: number;
  /** Daily visitors added up: someone who came on two days counts twice. */
  visitors: number;
  mobileViews: number;
  shortLinkVisits: number;
  /** Entry views (the first page of each visit) and the registrations credited to them. */
  entries: number;
  registrations: number;
  days: VisitDay[];
  sources: VisitSourceRow[];
  /** Entry views and registrations of the sources beyond TOP_SOURCES. */
  otherSources: { views: number; registrations: number } | null;
};

/** The last `count` UTC days up to `now`, oldest first, with zero for days without visits. */
export function fillDays(rows: Array<{ day: Date; views: number; visitors: number }>, now: Date, count = VISIT_CHART_DAYS): VisitDay[] {
  const byDay = new Map(rows.map((row) => [utcDay(row.day), row]));
  const today = Date.parse(`${utcDay(now)}T00:00:00Z`);
  return Array.from({ length: count }, (_, index) => {
    const day = utcDay(new Date(today - (count - 1 - index) * DAY_MS));
    const row = byDay.get(day);
    return { day, views: row?.views ?? 0, visitors: row?.visitors ?? 0 };
  });
}

/** Sources by entry views (then registrations), the top ones named and the rest added up. */
export function rankSources(rows: Array<TrafficSource & { views: number; registrations: number }>, top = TOP_SOURCES) {
  const sorted = [...rows].sort((a, b) => b.views - a.views || b.registrations - a.registrations || sourceLabel(a).localeCompare(sourceLabel(b)));
  const rest = sorted.slice(top);
  return {
    sources: sorted.slice(0, top).map((row) => ({ ...row, label: sourceLabel(row) })),
    otherSources: rest.length ? { views: rest.reduce((sum, row) => sum + row.views, 0), registrations: rest.reduce((sum, row) => sum + row.registrations, 0) } : null,
  };
}

/** Inclusive UTC days (`YYYY-MM-DD`) to count visits on; `fromDay` null means from the first day counted. */
export type VisitDayRange = { fromDay: string | null; toDay: string };

/** Every UTC day from `fromDay` to `toDay`, oldest first, with zero for days without visits. */
export function fillDayRange(rows: Array<{ day: Date; views: number; visitors: number }>, fromDay: string, toDay: string): VisitDay[] {
  const byDay = new Map(rows.map((row) => [utcDay(row.day), row]));
  const first = Date.parse(`${fromDay}T00:00:00Z`);
  const last = Date.parse(`${toDay}T00:00:00Z`);
  const days: VisitDay[] = [];
  for (let at = first; at <= last; at += DAY_MS) {
    const day = utcDay(new Date(at));
    const row = byDay.get(day);
    days.push({ day, views: row?.views ?? 0, visitors: row?.visitors ?? 0 });
  }
  return days;
}

/** The days a range covers; an open start begins at the first day with visits. */
function rangeDays(rows: Array<{ day: Date; views: number; visitors: number }>, range: VisitDayRange): VisitDay[] {
  const first = range.fromDay ?? (rows.length ? rows.map((row) => utcDay(row.day)).sort()[0]! : range.toDay);
  return fillDayRange(rows, first, range.toDay);
}

/** The Prisma day filter for a range, or none. */
function dayWhere(range?: VisitDayRange) {
  return range ? { day: { ...(range.fromDay ? { gte: new Date(`${range.fromDay}T00:00:00Z`) } : {}), lte: new Date(`${range.toDay}T00:00:00Z`) } } : {};
}

type Totals = { views: number; visitors: number; mobileViews: number; shortLinkVisits: number; rows: number };
type SourceSum = TrafficSource & { views: number; registrations: number };
type Loaded = { totals: Totals; daily: Array<{ day: Date; views: number; visitors: number }>; sources: SourceSum[] };
const NOTHING: Loaded = { totals: { views: 0, visitors: 0, mobileViews: 0, shortLinkVisits: 0, rows: 0 }, daily: [], sources: [] };

async function loadEventRows(eventIds: string[], chartFrom: Date, range?: VisitDayRange): Promise<Loaded> {
  if (eventIds.length === 0) return NOTHING;
  const [totals, daily, sources] = await Promise.all([
    prisma.eventPageDailyStat.aggregate({ where: { eventId: { in: eventIds }, ...dayWhere(range) }, _sum: { views: true, visitors: true, mobileViews: true, shortLinkVisits: true }, _count: { _all: true } }),
    prisma.eventPageDailyStat.groupBy({ by: ["day"], where: { eventId: { in: eventIds }, ...(range ? dayWhere(range) : { day: { gte: chartFrom } }) }, _sum: { views: true, visitors: true } }),
    prisma.eventTrafficSource.groupBy({ by: ["source", "medium", "campaign"], where: { eventId: { in: eventIds }, ...dayWhere(range) }, _sum: { views: true, registrations: true } }),
  ]);
  return {
    totals: { views: totals._sum.views ?? 0, visitors: totals._sum.visitors ?? 0, mobileViews: totals._sum.mobileViews ?? 0, shortLinkVisits: totals._sum.shortLinkVisits ?? 0, rows: totals._count._all },
    daily: daily.map((row) => ({ day: row.day, views: row._sum.views ?? 0, visitors: row._sum.visitors ?? 0 })),
    sources: sources.map((row) => ({ source: row.source, medium: row.medium, campaign: row.campaign, views: row._sum.views ?? 0, registrations: row._sum.registrations ?? 0 })),
  };
}

async function loadGroupRows(groupIds: string[], chartFrom: Date, range?: VisitDayRange): Promise<Loaded> {
  if (groupIds.length === 0) return NOTHING;
  const [totals, daily, sources] = await Promise.all([
    prisma.eventGroupPageDailyStat.aggregate({ where: { groupId: { in: groupIds }, ...dayWhere(range) }, _sum: { views: true, visitors: true, mobileViews: true, shortLinkVisits: true }, _count: { _all: true } }),
    prisma.eventGroupPageDailyStat.groupBy({ by: ["day"], where: { groupId: { in: groupIds }, ...(range ? dayWhere(range) : { day: { gte: chartFrom } }) }, _sum: { views: true, visitors: true } }),
    prisma.eventGroupTrafficSource.groupBy({ by: ["source", "medium", "campaign"], where: { groupId: { in: groupIds }, ...dayWhere(range) }, _sum: { views: true, registrations: true } }),
  ]);
  return {
    totals: { views: totals._sum.views ?? 0, visitors: totals._sum.visitors ?? 0, mobileViews: totals._sum.mobileViews ?? 0, shortLinkVisits: totals._sum.shortLinkVisits ?? 0, rows: totals._count._all },
    daily: daily.map((row) => ({ day: row.day, views: row._sum.views ?? 0, visitors: row._sum.visitors ?? 0 })),
    sources: sources.map((row) => ({ source: row.source, medium: row.medium, campaign: row.campaign, views: row._sum.views ?? 0, registrations: row._sum.registrations ?? 0 })),
  };
}

/** Adds up event and group numbers: totals, the same day, and the same source. */
function combine(parts: Loaded[]): Loaded {
  if (parts.length === 1) return parts[0]!;
  const totals = { ...NOTHING.totals };
  const days = new Map<string, { day: Date; views: number; visitors: number }>();
  const sources = new Map<string, SourceSum>();
  for (const part of parts) {
    for (const key of Object.keys(totals) as Array<keyof Totals>) totals[key] += part.totals[key];
    for (const row of part.daily) {
      const existing = days.get(utcDay(row.day));
      if (existing) {
        existing.views += row.views;
        existing.visitors += row.visitors;
      } else days.set(utcDay(row.day), { ...row });
    }
    for (const row of part.sources) {
      const key = `${row.source}\t${row.medium}\t${row.campaign}`;
      const existing = sources.get(key);
      if (existing) {
        existing.views += row.views;
        existing.registrations += row.registrations;
      } else sources.set(key, { ...row });
    }
  }
  return { totals, daily: [...days.values()], sources: [...sources.values()] };
}

async function loadVisits(eventIds: string[], groupIds: string[], now: Date, range?: VisitDayRange): Promise<PageVisits | null> {
  if (eventIds.length === 0 && groupIds.length === 0) return null;
  const chartFrom = new Date(Date.parse(`${utcDay(now)}T00:00:00Z`) - (VISIT_CHART_DAYS - 1) * DAY_MS);
  const parts = await Promise.all([...(eventIds.length ? [loadEventRows(eventIds, chartFrom, range)] : []), ...(groupIds.length ? [loadGroupRows(groupIds, chartFrom, range)] : [])]);
  const { totals, daily, sources: sourceRows } = combine(parts);
  if (totals.rows === 0 && sourceRows.length === 0) return null;
  const ranked = rankSources(sourceRows);
  return {
    views: totals.views,
    visitors: totals.visitors,
    mobileViews: totals.mobileViews,
    shortLinkVisits: totals.shortLinkVisits,
    entries: sourceRows.reduce((sum, row) => sum + row.views, 0),
    registrations: sourceRows.reduce((sum, row) => sum + row.registrations, 0),
    // With a range, totals, sources and days are limited to its UTC days.
    days: range ? rangeDays(daily, range) : fillDays(daily, now),
    ...ranked,
  };
}

/** One event's page visits, or null before anything was counted. */
export const loadEventPageVisits = cache(async (eventId: string, now: Date) => loadVisits([eventId], [], now));

/** One event group page's visits, or null before anything was counted. */
export const loadGroupPageVisits = cache(async (groupId: string, now: Date) => loadVisits([], [groupId], now));

/**
 * Page visits across the given events of one organisation (organisation
 * analytics), plus the pages of the given event groups (the groups of those
 * events: see `groupIdsOfEvents`). With a range, only visits on those UTC
 * days count, and `days` covers the whole range instead of the last 30 days.
 */
export async function loadOrgPageVisits(eventIds: string[], now: Date, groupIds: string[] = [], range?: VisitDayRange) {
  return loadVisits(eventIds, groupIds, now, range);
}

/** The event groups, in this organisation, that any of these events belongs to. */
export async function groupIdsOfEvents(organisationId: string, eventIds: string[]): Promise<string[]> {
  if (eventIds.length === 0) return [];
  const rows = await prisma.event.findMany({
    where: { organisationId, id: { in: eventIds }, eventGroupId: { not: null } },
    select: { eventGroupId: true },
    distinct: ["eventGroupId"],
  });
  return rows.map((row) => row.eventGroupId).filter((id): id is string => Boolean(id));
}
