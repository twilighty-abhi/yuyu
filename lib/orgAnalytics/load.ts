import "server-only";

import type { Prisma } from "@prisma/client";
import {
  buildScope,
  loadAttendanceAnswers,
  loadAudienceMix,
  loadDailyActivity,
  loadLeadTime,
  loadNewVsReturning,
  loadOrgAnalyticsRows,
  loadOrgFilteredEventIds,
  loadRepeatAttendance,
  loadSignupHeatmap,
  type AttendanceAnswers,
  type AudienceMix,
  type HeatmapCell,
  type LeadTime,
  type NewVsReturning,
} from "@/lib/orgAnalytics";
import type { OrgAnalyticsFilters, OrgAnalyticsWindow } from "@/lib/orgAnalytics/filters";
import { approvalOutcomes, byFormat, byPrivacy, perTag, statusMix, topEvents, waitlistDemand, weekdayPerformance } from "@/lib/orgAnalytics/compare";
import { bucketColumns, bucketPlan, groupDays, orgTotals, type BucketPlan, type OrgEventRow, type OrgTotals, type PeriodColumn, type RepeatAttendance, type SeriesColumn } from "@/lib/orgAnalyticsMetrics";

export type { SeriesColumn } from "@/lib/orgAnalyticsMetrics";

/*
 * What each organisation analytics tab reads. Every tab loads the rows (one
 * events statement, one series statement, one counts pass, one feedback
 * pass) and then only its own cards, so a page load stays at a handful of
 * statements. Runs inside withAnalyticsSnapshot.
 */

type Db = Prisma.TransactionClient;

export type OrgAnalyticsViewData = {
  rows: OrgEventRow[];
  truncated: boolean;
  seriesLeftOut: boolean;
  totals: OrgTotals;
  previous: OrgTotals | null;
  overview?: { plan: BucketPlan; columns: PeriodColumn[] | null; activity: SeriesColumn[] | null; top: ReturnType<typeof topEvents> };
  audience?: {
    status: ReturnType<typeof statusMix>;
    mix: AudienceMix;
    cohorts: NewVsReturning;
    repeat: RepeatAttendance;
    answers: AttendanceAnswers;
    approval: ReturnType<typeof approvalOutcomes>;
    waitlist: ReturnType<typeof waitlistDemand>;
  };
  timing?: { plan: BucketPlan | null; signups: SeriesColumn[]; heatmap: HeatmapCell[]; leadTime: LeadTime; weekdays: ReturnType<typeof weekdayPerformance> };
  events?: { tags: ReturnType<typeof perTag>; formats: ReturnType<typeof byFormat>; privacy: ReturnType<typeof byPrivacy> };
  /** Event ids whose page visits the Traffic tab counts (read outside the snapshot). */
  trafficEventIds?: string[];
};

export async function loadOrgAnalyticsView(db: Db, organisationId: string, filters: OrgAnalyticsFilters, window: OrgAnalyticsWindow, now: Date): Promise<OrgAnalyticsViewData> {
  const range = { from: window.from, toExclusive: window.toExclusive };
  const { rows, truncated, seriesLeftOut } = await loadOrgAnalyticsRows(db, organisationId, filters, range);
  const totals = orgTotals(rows, now, filters.basis);
  const scope = buildScope(organisationId, filters, range);
  const data: OrgAnalyticsViewData = { rows, truncated, seriesLeftOut, totals, previous: null };
  const earliest = rows.length ? new Date(Math.min(...rows.map((row) => row.start.getTime()))) : null;

  switch (filters.view) {
    case "overview": {
      if (window.compare) {
        const previous = await loadOrgAnalyticsRows(db, organisationId, filters, { from: window.compare.from, toExclusive: window.compare.toExclusive });
        data.previous = orgTotals(previous.rows, now, filters.basis);
      }
      if (filters.basis === "held") {
        const plan = bucketPlan(window, earliest, filters.tz);
        data.overview = { plan, columns: bucketColumns(rows, plan, filters.tz, now), activity: null, top: topEvents(rows, now) };
      } else {
        const days = await loadDailyActivity(db, scope, rows);
        const plan = bucketPlan(window, days.length ? new Date(`${days[0]!.day}T12:00:00Z`) : null, "UTC");
        data.overview = { plan, columns: null, activity: groupDays(plan, days), top: topEvents(rows, now) };
      }
      break;
    }
    case "audience": {
      const mix = await loadAudienceMix(db, scope, rows);
      const cohorts = await loadNewVsReturning(db, scope, rows);
      const repeat = await loadRepeatAttendance(db, scope, rows);
      const answers = await loadAttendanceAnswers(db, scope, rows);
      data.audience = { status: statusMix(rows), mix, cohorts, repeat, answers, approval: approvalOutcomes(rows), waitlist: waitlistDemand(rows, now) };
      break;
    }
    case "timing": {
      const days = await loadDailyActivity(db, scope, rows);
      const heatmap = await loadSignupHeatmap(db, scope, rows);
      const leadTime = await loadLeadTime(db, scope, rows);
      // Events held in a period take sign-ups before it: start the chart at the first one.
      const withSignups = days.filter((day) => day.registrations > 0);
      let plan: BucketPlan | null = null;
      if (withSignups.length) {
        const first = withSignups[0]!.day;
        const last = withSignups[withSignups.length - 1]!.day;
        plan = filters.basis === "activity" ? bucketPlan(window, new Date(`${first}T12:00:00Z`), "UTC") : bucketPlan({ fromDay: first, toDay: last > window.toDay ? last : window.toDay }, null, "UTC");
      }
      data.timing = { plan, signups: plan ? groupDays(plan, days) : [], heatmap, leadTime, weekdays: weekdayPerformance(rows, now) };
      break;
    }
    case "events":
      data.events = { tags: perTag(rows, now), formats: byFormat(rows, now), privacy: byPrivacy(rows, now) };
      break;
    case "traffic":
      data.trafficEventIds = filters.basis === "held" ? rows.filter((row) => row.kind === "event").map((row) => row.id) : await loadOrgFilteredEventIds(db, organisationId, filters);
      break;
  }
  return data;
}
