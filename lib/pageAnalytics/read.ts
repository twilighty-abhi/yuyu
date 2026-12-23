import "server-only";

import { cache } from "react";
import { prisma } from "@/lib/db";
import { sourceLabel, utcDay, type TrafficSource } from "@/lib/pageAnalytics/normalize";

/*
 * Page visit numbers for the event Analytics tab and organisation analytics.
 * The caller has already resolved the event (or the organisation's events)
 * and checked the viewer may see registration numbers. Only daily counts are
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

async function loadVisits(eventIds: string[], now: Date, range?: VisitDayRange): Promise<PageVisits | null> {
  if (eventIds.length === 0) return null;
  const chartFrom = new Date(Date.parse(`${utcDay(now)}T00:00:00Z`) - (VISIT_CHART_DAYS - 1) * DAY_MS);
  // With a range, totals, sources and the daily rows are limited to its days.
  const day = range ? { ...(range.fromDay ? { gte: new Date(`${range.fromDay}T00:00:00Z`) } : {}), lte: new Date(`${range.toDay}T00:00:00Z`) } : undefined;
  const [totals, daily, sources] = await Promise.all([
    prisma.eventPageDailyStat.aggregate({ where: { eventId: { in: eventIds }, ...(day ? { day } : {}) }, _sum: { views: true, visitors: true, mobileViews: true, shortLinkVisits: true }, _count: { _all: true } }),
    prisma.eventPageDailyStat.groupBy({ by: ["day"], where: { eventId: { in: eventIds }, day: day ?? { gte: chartFrom } }, _sum: { views: true, visitors: true } }),
    prisma.eventTrafficSource.groupBy({ by: ["source", "medium", "campaign"], where: { eventId: { in: eventIds }, ...(day ? { day } : {}) }, _sum: { views: true, registrations: true } }),
  ]);
  const sourceRows = sources.map((row) => ({ source: row.source, medium: row.medium, campaign: row.campaign, views: row._sum.views ?? 0, registrations: row._sum.registrations ?? 0 }));
  if (totals._count._all === 0 && sourceRows.length === 0) return null;
  const ranked = rankSources(sourceRows);
  return {
    views: totals._sum.views ?? 0,
    visitors: totals._sum.visitors ?? 0,
    mobileViews: totals._sum.mobileViews ?? 0,
    shortLinkVisits: totals._sum.shortLinkVisits ?? 0,
    entries: sourceRows.reduce((sum, row) => sum + row.views, 0),
    registrations: sourceRows.reduce((sum, row) => sum + row.registrations, 0),
    days: range ? rangeDays(daily, range) : fillDays(daily.map((row) => ({ day: row.day, views: row._sum.views ?? 0, visitors: row._sum.visitors ?? 0 })), now),
    ...ranked,
  };
}

function rangeDays(daily: Array<{ day: Date; _sum: { views: number | null; visitors: number | null } }>, range: VisitDayRange): VisitDay[] {
  const rows = daily.map((row) => ({ day: row.day, views: row._sum.views ?? 0, visitors: row._sum.visitors ?? 0 }));
  const first = range.fromDay ?? (rows.length ? rows.map((row) => utcDay(row.day)).sort()[0]! : range.toDay);
  return fillDayRange(rows, first, range.toDay);
}

/** One event's page visits, or null before anything was counted. */
export const loadEventPageVisits = cache(async (eventId: string, now: Date) => loadVisits([eventId], now));

/**
 * Page visits across the given events of one organisation (organisation
 * analytics). With a range, only visits on those UTC days count, and `days`
 * covers the whole range instead of the last 30 days.
 */
export async function loadOrgPageVisits(eventIds: string[], now: Date, range?: VisitDayRange) {
  return loadVisits(eventIds, now, range);
}
