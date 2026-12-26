import { z } from "@/lib/zod";
import { cachedDateTimeFormat } from "@/lib/format/intlCache";
import { recordId, sponsorEventTarget } from "@/lib/sponsorPortal";

/*
 * The sponsor report (docs/SPONSOR_PORTAL.md, "Report"; roadmap 6.2, part 4):
 * counts only. Section views of the event page's Partners section, website
 * clicks through the counted `/out/sponsor/{id}` redirect, booth page opens,
 * leads, and visits and registrations from the sponsor's share kit link.
 * Nothing here identifies a visitor or a guest. Shared by the organiser's
 * panel, the sponsor portal and the tests, so it holds no server-only code.
 */

/** A sponsor id as it appears in `/out/sponsor/{id}`: a cuid. Checked before any lookup. */
const SPONSOR_OUT_ID = /^[a-z0-9]{20,40}$/;

export function isSponsorOutId(value: unknown): value is string {
  return typeof value === "string" && SPONSOR_OUT_ID.test(value);
}

/** The counted website link of a sponsor on the public event page. */
export function sponsorOutPath(sponsorId: string): string {
  return `/out/sponsor/${encodeURIComponent(sponsorId)}`;
}

/** Event page → Sponsors: show (or stop showing) the report in the sponsor's portal. */
export const setSponsorReportSharedSchema = sponsorEventTarget.extend({ sponsorId: recordId, shared: z.boolean() }).strict();

/** The body of the section view beacon (`POST /api/visits`): the event id and `k: "sponsors"`. */
export const sponsorSectionViewSchema = z
  .object({ e: z.string().regex(/^[a-z0-9]{20,40}$/), k: z.literal("sponsors") })
  .strict();

export type SponsorReportDay = { day: string; sectionViews: number; websiteClicks: number; boothScans: number };

export type SponsorReport = {
  /** Page loads where the event page's Partners section came into view (shared by every sponsor listed there). */
  sectionViews: number;
  websiteClicks: number;
  boothScans: number;
  leads: { total: number; withName: number; withEmail: number };
  /** Visits to the event page through the sponsor's share kit link, and registrations made in those visits. */
  shareLink: { visits: number; registrations: number };
  /** UTC days with anything counted, newest first. */
  days: SponsorReportDay[];
  /** More days had counts than the list shows (the totals still cover them). */
  truncatedDays: boolean;
};

/** The most days listed in a report (the totals always cover every day). */
export const SPONSOR_REPORT_MAX_DAYS = 60;

type DayInput = { day: string; sectionViews?: number; websiteClicks?: number; boothScans?: number };

/**
 * Merge per-day counts (section views from the event, clicks and scans from
 * the sponsor) into one newest-first list without empty days, capped at
 * `SPONSOR_REPORT_MAX_DAYS`.
 */
export function mergeSponsorReportDays(inputs: DayInput[]): { days: SponsorReportDay[]; truncated: boolean } {
  const byDay = new Map<string, SponsorReportDay>();
  for (const input of inputs) {
    const entry = byDay.get(input.day) ?? { day: input.day, sectionViews: 0, websiteClicks: 0, boothScans: 0 };
    entry.sectionViews += Math.max(0, input.sectionViews ?? 0);
    entry.websiteClicks += Math.max(0, input.websiteClicks ?? 0);
    entry.boothScans += Math.max(0, input.boothScans ?? 0);
    byDay.set(input.day, entry);
  }
  const days = [...byDay.values()].filter((entry) => entry.sectionViews || entry.websiteClicks || entry.boothScans).sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));
  return { days: days.slice(0, SPONSOR_REPORT_MAX_DAYS), truncated: days.length > SPONSOR_REPORT_MAX_DAYS };
}

/** An empty report: what a sponsor with nothing counted yet sees. */
export function emptySponsorReport(): SponsorReport {
  return { sectionViews: 0, websiteClicks: 0, boothScans: 0, leads: { total: 0, withName: 0, withEmail: 0 }, shareLink: { visits: 0, registrations: 0 }, days: [], truncatedDays: false };
}

const REPORT_DAY_FORMAT: Intl.DateTimeFormatOptions = { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" };

/** "Fri, 14 Mar 2031" for a UTC day key (counts are kept per UTC day). */
export function formatReportDay(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return day;
  return cachedDateTimeFormat("en-GB", REPORT_DAY_FORMAT).format(date);
}
