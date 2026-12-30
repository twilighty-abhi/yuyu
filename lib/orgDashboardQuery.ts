import type { Prisma } from "@prisma/client";

/*
 * Address-bar state and list filters for one organisation's workspace
 * (app/dashboard/[orgSlug]/(overview)/page.tsx). Pure, so the parsing, the
 * links and the event views can be unit tested without a database.
 */

export const ORG_EVENT_VIEWS = ["upcoming", "draft", "past", "cancelled"] as const;
export type OrgEventView = (typeof ORG_EVENT_VIEWS)[number];

/** Views only people who can manage the organisation's events may open. */
const MANAGER_VIEWS: ReadonlySet<OrgEventView> = new Set(["draft", "cancelled"]);

/** Series cards per page in the Series panel. */
export const SERIES_PAGE_SIZE = 6;
const MAX_SHOW_PAGES = 20;

/** Statuses an ordinary member may see listed. */
export const LISTED_STATUSES = ["PUBLISHED", "HIDDEN"] as const;

export type OrgQuery = { view: OrgEventView; q: string; pages: number; month: string | undefined; seriesPage: number };

type RawSearchParams = { view?: string | string[]; q?: string | string[]; show?: string | string[]; month?: string | string[]; seriesPage?: string | string[] };

function first(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function positiveInt(value: string | undefined, max: number) {
  const parsed = /^\d{1,6}$/.test(value ?? "") ? Number(value) : 1;
  return Math.min(max, Math.max(1, parsed));
}

/** Reads the workspace's query string; anything malformed falls back to the default. */
export function parseOrgQuery(sp: RawSearchParams): OrgQuery {
  const view = first(sp.view);
  const q = first(sp.q);
  const month = first(sp.month);
  return {
    view: ORG_EVENT_VIEWS.includes(view as OrgEventView) ? (view as OrgEventView) : "upcoming",
    q: typeof q === "string" ? q.trim().slice(0, 100) : "",
    pages: positiveInt(first(sp.show), MAX_SHOW_PAGES),
    month: typeof month === "string" && /^\d{4}-\d{2}$/.test(month) ? month : undefined,
    // Clamped to the real page count once the series total is known (`seriesPageWindow`).
    seriesPage: positiveInt(first(sp.seriesPage), 100_000),
  };
}

/** Builds `?…` for this page, keeping the other filters. */
export function orgHref(base: string, query: OrgQuery, change: Partial<OrgQuery>) {
  const next = { ...query, ...change };
  const params = new URLSearchParams();
  if (next.view !== "upcoming") params.set("view", next.view);
  if (next.q) params.set("q", next.q);
  if (next.pages > 1) params.set("show", String(next.pages));
  if (next.month) params.set("month", next.month);
  if (next.seriesPage > 1) params.set("seriesPage", String(next.seriesPage));
  const value = params.toString();
  return value ? `${base}?${value}` : base;
}

/** Drafts and cancelled events are for managers; anyone else lands on Upcoming. */
export function effectiveOrgView(view: OrgEventView, canManage: boolean): OrgEventView {
  return !canManage && MANAGER_VIEWS.has(view) ? "upcoming" : view;
}

/** The events one tab lists, before the title search. */
export function orgEventViewWhere(view: OrgEventView, organisationId: string, now: Date): Prisma.EventWhereInput {
  switch (view) {
    case "upcoming":
      return { organisationId, status: { in: [...LISTED_STATUSES] }, endDateTime: { gte: now } };
    case "draft":
      return { organisationId, status: "DRAFT" };
    case "past":
      return { organisationId, status: { in: [...LISTED_STATUSES] }, endDateTime: { lt: now } };
    case "cancelled":
      return { organisationId, status: "CANCELLED" };
  }
}

/** Upcoming soonest first; drafts newest created; past and cancelled latest date first. */
export function orgEventViewOrder(view: OrgEventView): Prisma.EventOrderByWithRelationInput[] {
  switch (view) {
    case "upcoming":
      return [{ startDateTime: "asc" }, { id: "asc" }];
    case "draft":
      return [{ createdAt: "desc" }, { id: "asc" }];
    case "past":
    case "cancelled":
      return [{ startDateTime: "desc" }, { id: "asc" }];
  }
}

/** The page of series to show, clamped to the pages that exist. */
export function seriesPageWindow(requested: number, total: number) {
  const totalPages = Math.max(1, Math.ceil(Math.max(0, total) / SERIES_PAGE_SIZE));
  const page = Math.min(Math.max(1, Math.floor(requested) || 1), totalPages);
  return { page, totalPages, skip: (page - 1) * SERIES_PAGE_SIZE, take: SERIES_PAGE_SIZE };
}
