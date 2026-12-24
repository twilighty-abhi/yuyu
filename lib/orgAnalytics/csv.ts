import { safeTimeZone, zonedIsoWithOffset } from "@/lib/timeZone";
import { rowFill, rowTurnout, type OrgEventRow } from "@/lib/orgAnalyticsMetrics";
import type { OrgAnalyticsBasis } from "@/lib/orgAnalytics/filters";

/*
 * Organisation analytics CSV columns. The first eleven are the original
 * columns, in their original order, for anyone already reading this file;
 * newer columns are only ever appended. Counts and titles only: never names,
 * emails, tickets or answers. `buildCsv` neutralises a title or tag that
 * looks like a formula.
 */

export const ORG_ANALYTICS_CSV_HEADER = [
  "Start (UTC)",
  "Event",
  "Kind",
  "Registrations",
  "Going",
  "Waitlist",
  "Checked in",
  "Turnout %",
  "Capacity",
  "Full %",
  "Feedback responses",
  // Appended after the original eleven.
  "Start (local, event zone)",
  "Type",
  "Tags",
  "Format",
  "Privacy",
  "Pending approval",
  "Declined",
  "Crew",
  "Sign-ups in range",
] as const;

const cell = (value: number | null) => (value == null ? "" : String(value));

const PRIVACY: Record<string, string> = { PUBLIC: "Public", HIDDEN_LINK: "Link only", APPROVAL_REQUIRED: "Approval needed", INVITE_ONLY: "Invite only" };

/** One CSV row. For "activity in", the counts are of registrations made and check-ins in the period. */
export function orgAnalyticsCsvRow(row: OrgEventRow, now: Date, basis: OrgAnalyticsBasis = "held"): string[] {
  const held = basis === "held";
  return [
    row.start.toISOString().slice(0, 16).replace("T", " "),
    row.title,
    row.kind === "event" ? "Event" : "Series date",
    String(row.responded),
    String(row.going),
    String(row.waitlisted),
    String(row.checkedIn),
    held ? cell(rowTurnout(row, now)) : "",
    cell(row.capacity),
    held ? cell(rowFill(row)) : "",
    cell(row.feedback),
    zonedIsoWithOffset(row.start, safeTimeZone(row.timeZone)),
    row.kind === "occurrence" ? "Series date" : row.grouped ? "Event in a group" : "One-off event",
    row.tags.join("; "),
    row.kind === "occurrence" ? "" : row.isOnline ? "Online" : "In person",
    PRIVACY[row.privacy] ?? "",
    String(row.pending),
    String(row.rejected),
    String(row.crew),
    held ? "" : String(row.responded),
  ];
}
