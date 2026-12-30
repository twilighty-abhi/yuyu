import { describe, expect, it } from "vitest";
import { effectiveOrgView, orgEventViewOrder, orgEventViewWhere, orgHref, parseOrgQuery, seriesPageWindow, SERIES_PAGE_SIZE, type OrgQuery } from "@/lib/orgDashboardQuery";

/*
 * The organisation workspace (/dashboard/:orgSlug): its query string, event
 * tabs and Series paging (lib/orgDashboardQuery.ts).
 */

const base = "/dashboard/acme";
const defaults: OrgQuery = { view: "upcoming", q: "", pages: 1, month: undefined, seriesPage: 1 };

describe("parseOrgQuery", () => {
  it("defaults an empty query", () => {
    expect(parseOrgQuery({})).toEqual(defaults);
  });

  it("reads every known view, including cancelled", () => {
    for (const view of ["upcoming", "draft", "past", "cancelled"] as const) expect(parseOrgQuery({ view }).view).toBe(view);
    expect(parseOrgQuery({ view: "all" }).view).toBe("upcoming");
    expect(parseOrgQuery({ view: "CANCELLED" }).view).toBe("upcoming");
  });

  it("reads and clamps the series page", () => {
    expect(parseOrgQuery({ seriesPage: "3" }).seriesPage).toBe(3);
    for (const bad of ["0", "-2", "abc", "2.5", "1e3", "", "9999999"]) expect(parseOrgQuery({ seriesPage: bad }).seriesPage).toBe(1);
    expect(parseOrgQuery({ seriesPage: ["4", "5"] }).seriesPage).toBe(4);
  });

  it("clamps show, trims the search and checks the month", () => {
    expect(parseOrgQuery({ show: "50" }).pages).toBe(20);
    expect(parseOrgQuery({ show: "nope" }).pages).toBe(1);
    expect(parseOrgQuery({ q: `  ${"x".repeat(150)} ` }).q).toHaveLength(100);
    expect(parseOrgQuery({ month: "2026-12" }).month).toBe("2026-12");
    expect(parseOrgQuery({ month: "Dec 2026" }).month).toBeUndefined();
  });
});

describe("orgHref", () => {
  it("leaves defaults out", () => {
    expect(orgHref(base, defaults, {})).toBe(base);
  });

  it("keeps the event filters when paging series", () => {
    const query: OrgQuery = { view: "cancelled", q: "meetup", pages: 2, month: "2026-11", seriesPage: 1 };
    const href = orgHref(base, query, { seriesPage: 3 });
    const params = new URL(href, "https://example.test").searchParams;
    expect(Object.fromEntries(params)).toEqual({ view: "cancelled", q: "meetup", show: "2", month: "2026-11", seriesPage: "3" });
    expect(orgHref(base, { ...query, seriesPage: 3 }, { seriesPage: 1 })).not.toContain("seriesPage");
  });

  it("keeps the series page when switching event tabs", () => {
    expect(orgHref(base, { ...defaults, seriesPage: 2, pages: 4 }, { view: "past", pages: 1 })).toBe(`${base}?view=past&seriesPage=2`);
  });
});

describe("event views", () => {
  const now = new Date("2026-12-30T10:00:00Z");

  it("keeps drafts and cancelled events for managers", () => {
    expect(effectiveOrgView("draft", false)).toBe("upcoming");
    expect(effectiveOrgView("cancelled", false)).toBe("upcoming");
    expect(effectiveOrgView("past", false)).toBe("past");
    expect(effectiveOrgView("cancelled", true)).toBe("cancelled");
    expect(effectiveOrgView("draft", true)).toBe("draft");
  });

  it("scopes every view to the organisation", () => {
    for (const view of ["upcoming", "draft", "past", "cancelled"] as const) expect(orgEventViewWhere(view, "org_1", now)).toMatchObject({ organisationId: "org_1" });
  });

  it("lists cancelled events in their own tab, and nowhere else", () => {
    expect(orgEventViewWhere("cancelled", "org_1", now)).toEqual({ organisationId: "org_1", status: "CANCELLED" });
    expect(orgEventViewWhere("upcoming", "org_1", now)).toEqual({ organisationId: "org_1", status: { in: ["PUBLISHED", "HIDDEN"] }, endDateTime: { gte: now } });
    expect(orgEventViewWhere("past", "org_1", now)).toEqual({ organisationId: "org_1", status: { in: ["PUBLISHED", "HIDDEN"] }, endDateTime: { lt: now } });
    expect(orgEventViewWhere("draft", "org_1", now)).toEqual({ organisationId: "org_1", status: "DRAFT" });
  });

  it("orders cancelled events latest first", () => {
    expect(orgEventViewOrder("cancelled")[0]).toEqual({ startDateTime: "desc" });
    expect(orgEventViewOrder("upcoming")[0]).toEqual({ startDateTime: "asc" });
    expect(orgEventViewOrder("draft")[0]).toEqual({ createdAt: "desc" });
  });
});

describe("seriesPageWindow", () => {
  it("pages six series at a time", () => {
    expect(SERIES_PAGE_SIZE).toBe(6);
    expect(seriesPageWindow(1, 14)).toEqual({ page: 1, totalPages: 3, skip: 0, take: 6 });
    expect(seriesPageWindow(2, 14)).toEqual({ page: 2, totalPages: 3, skip: 6, take: 6 });
  });

  it("clamps a stale page to the last one", () => {
    expect(seriesPageWindow(9, 14)).toEqual({ page: 3, totalPages: 3, skip: 12, take: 6 });
    expect(seriesPageWindow(2, 6)).toEqual({ page: 1, totalPages: 1, skip: 0, take: 6 });
  });

  it("has one empty page with no series", () => {
    expect(seriesPageWindow(4, 0)).toEqual({ page: 1, totalPages: 1, skip: 0, take: 6 });
    expect(seriesPageWindow(0, 3)).toEqual({ page: 1, totalPages: 1, skip: 0, take: 6 });
  });
});
