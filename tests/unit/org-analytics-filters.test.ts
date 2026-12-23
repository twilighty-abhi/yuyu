import { describe, expect, it } from "vitest";
import {
  activeFilterNames,
  bucketKeyForDay,
  bucketKeys,
  bucketUnitFor,
  checkCustomRange,
  cleanTag,
  clearedFilters,
  dayInZone,
  orgAnalyticsHref,
  orgAnalyticsSearch,
  parseOrgAnalyticsFilters,
  parseOrgAnalyticsFiltersStrict,
  resolveWindow,
  seriesExcluded,
  shiftDayYears,
  zonedDayStart,
} from "@/lib/orgAnalytics/filters";
import { addDaysToDateOnly, daysBetweenDateOnly, parseDiscoveryDateRange, parseUtcDateOnly } from "@/lib/dateFilter";

const NOW = new Date(Date.UTC(2026, 11, 24, 12, 0));
const ctx = { orgTimeZone: "Asia/Kolkata", now: NOW };
const parse = (query: string) => parseOrgAnalyticsFilters(new URLSearchParams(query), ctx);
const strict = (query: string) => parseOrgAnalyticsFiltersStrict(new URLSearchParams(query), ctx);

describe("shared date-only helpers", () => {
  it("round-trips real days and refuses impossible ones; Discover keeps its behaviour", () => {
    expect(parseUtcDateOnly("2026-02-28")?.toISOString()).toBe("2026-02-28T00:00:00.000Z");
    expect(parseUtcDateOnly("2026-02-30")).toBeNull();
    expect(parseUtcDateOnly("26-02-01")).toBeNull();
    expect(addDaysToDateOnly("2026-12-31", 1)).toBe("2027-01-01");
    expect(daysBetweenDateOnly("2026-01-01", "2026-12-31")).toBe(364);
    expect(parseDiscoveryDateRange("2026-03-01", "2026-02-01").error).toBeTruthy();
    expect(parseDiscoveryDateRange("2026-03-01", "2026-03-02").toExclusive?.toISOString()).toBe("2026-03-03T00:00:00.000Z");
  });
});

describe("parsing", () => {
  it("defaults everything, with the organisation's zone", () => {
    const { filters, notices } = parse("");
    expect(notices).toEqual([]);
    expect(filters).toMatchObject({ range: "12m", from: null, to: null, tz: "Asia/Kolkata", tzExplicit: false, basis: "held", compare: "off", tags: [], people: "all", crew: "exclude", view: "overview", sort: "date" });
    expect(orgAnalyticsSearch(filters)).toBe("");
  });

  it("keeps old ?range= links working and takes the first value of a repeated key", () => {
    expect(parse("range=90d").filters.range).toBe("90d");
    expect(parse("range=all&range=90d").filters.range).toBe("all");
    expect(parseOrgAnalyticsFilters({ range: ["90d", "all"], sort: "going" }, ctx).filters).toMatchObject({ range: "90d", sort: "going" });
  });

  it("falls back on unknown values leniently, and refuses them strictly", () => {
    expect(parse("range=forever&people=robots&sort=title;drop").filters).toMatchObject({ range: "12m", people: "all", sort: "date" });
    expect(strict("range=forever")).toBeNull();
    expect(strict("people=robots")).toBeNull();
    expect(strict("range=90d&people=guests")).toMatchObject({ range: "90d", people: "guests" });
    // Unknown keys (such as utm tags) are ignored, not refused.
    expect(strict("utm_source=x")).not.toBeNull();
  });

  it("cleans tags like the event form, keeps at most three, and refuses a fourth strictly", () => {
    expect(cleanTag("  Machine   Learning ")).toBe("machine learning");
    expect(cleanTag("bad\u0001tag")).toBe("");
    expect(parse("tag=AI&tag=ai&tag=Web%20Dev").filters.tags).toEqual(["ai", "web dev"]);
    expect(parse("tag=a&tag=b&tag=c&tag=d").filters.tags).toEqual(["a", "b", "c"]);
    expect(strict("tag=a&tag=b&tag=c&tag=d")).toBeNull();
    expect(strict(`tag=${"x".repeat(40)}`)).toBeNull();
    expect(strict("tag=%20%20")).toBeNull();
  });

  it("checks group ids, people counts and the time zone", () => {
    expect(parse("group=ckabcdefghijklmnopqrstu").filters.groupId).toBe("ckabcdefghijklmnopqrstu");
    expect(parse("group=../../etc").filters.groupId).toBeNull();
    expect(strict("group=../../etc")).toBeNull();
    expect(parse("minPeople=10&maxPeople=200").filters).toMatchObject({ minPeople: 10, maxPeople: 200 });
    expect(parse("minPeople=300&maxPeople=200").filters).toMatchObject({ minPeople: null, maxPeople: null });
    expect(strict("minPeople=300&maxPeople=200")).toBeNull();
    expect(strict("minPeople=-1")).toBeNull();
    expect(strict("maxPeople=2000000")).toBeNull();
    expect(parse("tz=Europe/London").filters).toMatchObject({ tz: "Europe/London", tzExplicit: true });
    expect(parse("tz=Asia/Kolkata").filters).toMatchObject({ tz: "Asia/Kolkata", tzExplicit: false });
    const bad = parse("tz=Not/AZone");
    expect(bad.filters.tz).toBe("Asia/Kolkata");
    expect(bad.notices).toEqual([{ code: "invalid-tz" }]);
    expect(strict("tz=Not/AZone")).toBeNull();
    expect(strict("tz=Europe/London;DROP")).toBeNull();
  });

  it("turns comparison off for all time", () => {
    expect(parse("range=all&compare=previous").filters.compare).toBe("off");
  });
});

describe("custom ranges", () => {
  it("treats from/to as a custom range and keeps today as the default end", () => {
    expect(parse("from=2026-03-01&to=2026-03-31").filters).toMatchObject({ range: "custom", from: "2026-03-01", to: "2026-03-31" });
    // The organisation's zone is Asia/Kolkata: 24 December there at 17:30.
    expect(parse("from=2026-12-01").filters).toMatchObject({ range: "custom", from: "2026-12-01", to: "2026-12-24" });
    // Dates win over a preset in the same link.
    expect(parse("range=90d&from=2026-03-01&to=2026-03-31").filters.range).toBe("custom");
  });

  it("falls back with a notice for bad ranges, and refuses them strictly", () => {
    for (const query of ["from=2026-02-30&to=2026-03-01", "from=2026-04-01&to=2026-03-01", "from=1999-12-31&to=2000-01-05", "from=2019-01-01&to=2026-01-01", "to=2026-03-01", "range=custom", "from=2026-01-01&to=2028-06-01"]) {
      const { filters, notices } = parse(query);
      expect(filters.range, query).toBe("12m");
      expect(notices[0]?.code, query).toBe("invalid-dates");
      expect(strict(query), query).toBeNull();
    }
  });

  it("allows a year ahead for events held in, and stops activity at today", () => {
    expect(checkCustomRange("2026-12-01", "2027-06-01", "held", "2026-12-24")).toEqual({ from: "2026-12-01", to: "2027-06-01", clamped: false });
    expect(checkCustomRange("2026-12-01", "2027-06-01", "activity", "2026-12-24")).toEqual({ from: "2026-12-01", to: "2026-12-24", clamped: true });
    expect(checkCustomRange("2027-01-01", "2027-02-01", "activity", "2026-12-24")).toHaveProperty("error");
    const { filters, notices } = parse("basis=activity&from=2026-12-01&to=2027-01-15");
    expect(filters.to).toBe("2026-12-24");
    expect(notices).toEqual([{ code: "clamped-to-today" }]);
  });

  it("allows exactly five years (1,827 days) and no more", () => {
    expect(checkCustomRange("2021-12-25", "2026-12-24", "held", "2026-12-24")).not.toHaveProperty("error");
    expect(checkCustomRange("2021-12-23", "2026-12-24", "held", "2026-12-24")).toHaveProperty("error");
  });
});

describe("links", () => {
  it("round-trips, in a fixed key order, without defaults", () => {
    const { filters } = parse("sort=going&view=events&people=guests&tag=b&tag=a&basis=activity&range=90d&crew=include&tz=UTC&compare=year");
    const search = orgAnalyticsSearch(filters);
    expect(search).toBe("range=90d&tz=UTC&basis=activity&compare=year&tag=b&tag=a&people=guests&crew=include&view=events&sort=going");
    expect(parse(search).filters).toEqual(filters);
    expect(orgAnalyticsHref("/x", filters, { view: "overview", sort: "date" })).toBe("/x?range=90d&tz=UTC&basis=activity&compare=year&tag=b&tag=a&people=guests&crew=include");
    expect(orgAnalyticsHref("/csv", filters, {}, { omitView: true })).not.toContain("view=");
  });

  it("writes custom dates instead of range, and exact numbers instead of the size band", () => {
    const { filters } = parse("from=2026-03-01&to=2026-03-31&size=m&minPeople=10");
    expect(orgAnalyticsSearch(filters)).toBe("from=2026-03-01&to=2026-03-31&minPeople=10");
  });

  it("clears event and people filters but keeps the period, zone, basis and tab", () => {
    const { filters } = parse("range=90d&tz=UTC&basis=activity&view=audience&tag=a&people=guests&crew=include&cohort=new&size=l");
    expect(orgAnalyticsSearch(clearedFilters(filters))).toBe("range=90d&tz=UTC&basis=activity&view=audience");
    expect(activeFilterNames(filters)).toEqual(["tag", "size", "people", "crew", "cohort"]);
  });

  it("leaves series dates out for filters series do not have", () => {
    const base = parse("").filters;
    expect(seriesExcluded(base)).toBe(false);
    expect(seriesExcluded({ ...base, privacy: "public" } as typeof base)).toBe(false);
    expect(seriesExcluded({ ...base, tags: ["a"] })).toBe(true);
    expect(seriesExcluded({ ...base, format: "online" })).toBe(true);
    expect(seriesExcluded({ ...base, reg: "team" })).toBe(true);
    expect(seriesExcluded({ ...base, kind: "grouped" })).toBe(true);
  });
});

describe("windows", () => {
  it("starts each day at local midnight, across daylight-saving changes", () => {
    expect(zonedDayStart("2026-03-29", "Europe/London").toISOString()).toBe("2026-03-29T00:00:00.000Z");
    expect(zonedDayStart("2026-03-30", "Europe/London").toISOString()).toBe("2026-03-29T23:00:00.000Z");
    expect(zonedDayStart("2026-11-01", "America/New_York").toISOString()).toBe("2026-11-01T04:00:00.000Z");
    expect(zonedDayStart("2026-11-02", "America/New_York").toISOString()).toBe("2026-11-02T05:00:00.000Z");
    expect(zonedDayStart("2026-03-01", "Asia/Kolkata").toISOString()).toBe("2026-02-28T18:30:00.000Z");
    // Midnight does not exist in Santiago on the day clocks go forward: the first local minute that does.
    const santiago = zonedDayStart("2026-09-06", "America/Santiago");
    expect(dayInZone(santiago, "America/Santiago")).toBe("2026-09-06");
  });

  it("resolves a custom range from the start of `from` to the end of `to` in the zone", () => {
    const window = resolveWindow({ range: "custom", from: "2026-03-01", to: "2026-03-31", tz: "Asia/Kolkata", compare: "off" }, NOW);
    expect(window.from?.toISOString()).toBe("2026-02-28T18:30:00.000Z");
    expect(window.toExclusive.toISOString()).toBe("2026-03-31T18:30:00.000Z");
    expect([window.fromDay, window.toDay, window.label]).toEqual(["2026-03-01", "2026-03-31", "1 Mar 2026 – 31 Mar 2026"]);
    expect(window.includesFuture).toBe(false);
  });

  it("starts presets on local calendar days and ends them now", () => {
    const year = resolveWindow({ range: "year", from: null, to: null, tz: "Asia/Kolkata", compare: "off" }, NOW);
    expect(year.from?.toISOString()).toBe("2025-12-31T18:30:00.000Z");
    expect(year.toExclusive).toEqual(NOW);
    const last = resolveWindow({ range: "lastyear", from: null, to: null, tz: "UTC", compare: "off" }, NOW);
    expect([last.from?.toISOString(), last.toExclusive.toISOString(), last.toDay]).toEqual(["2025-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "2025-12-31"]);
    expect(resolveWindow({ range: "30d", from: null, to: null, tz: "UTC", compare: "off" }, NOW).fromDay).toBe("2026-11-25");
    expect(resolveWindow({ range: "90d", from: null, to: null, tz: "UTC", compare: "off" }, NOW).fromDay).toBe("2026-09-26");
    expect(resolveWindow({ range: "12m", from: null, to: null, tz: "UTC", compare: "off" }, NOW).fromDay).toBe("2025-12-25");
    expect(resolveWindow({ range: "all", from: null, to: null, tz: "UTC", compare: "previous" }, NOW)).toMatchObject({ from: null, fromDay: null, compare: null });
  });

  it("compares with the period just before, or the same dates a year earlier (29 Feb becomes 28 Feb)", () => {
    const previous = resolveWindow({ range: "custom", from: "2026-03-01", to: "2026-03-10", tz: "UTC", compare: "previous" }, NOW);
    expect(previous.compare).toMatchObject({ fromDay: "2026-02-19", toDay: "2026-02-28" });
    const year = resolveWindow({ range: "custom", from: "2028-02-29", to: "2028-03-05", tz: "UTC", compare: "year" }, new Date(Date.UTC(2028, 5, 1)));
    expect(year.compare).toMatchObject({ fromDay: "2027-02-28", toDay: "2027-03-05" });
    expect(shiftDayYears("2028-02-29", -1)).toBe("2027-02-28");
    const ytd = resolveWindow({ range: "year", from: null, to: null, tz: "UTC", compare: "year" }, NOW);
    expect(ytd.compare?.from.toISOString()).toBe("2025-01-01T00:00:00.000Z");
    expect(ytd.compare?.toExclusive.toISOString()).toBe("2025-12-24T12:00:00.000Z");
  });

  it("marks a window that reaches into the future", () => {
    expect(resolveWindow({ range: "custom", from: "2026-12-01", to: "2027-01-31", tz: "UTC", compare: "off" }, NOW).includesFuture).toBe(true);
  });
});

describe("buckets", () => {
  it("picks days up to 31 days, weeks up to 26 weeks, months up to 36 months, then years", () => {
    expect(bucketUnitFor("2026-01-01", "2026-01-31")).toBe("day");
    expect(bucketUnitFor("2026-01-01", "2026-02-01")).toBe("week");
    expect(bucketUnitFor("2026-01-01", addDaysToDateOnly("2026-01-01", 26 * 7 - 1))).toBe("week");
    expect(bucketUnitFor("2026-01-01", addDaysToDateOnly("2026-01-01", 26 * 7))).toBe("month");
    expect(bucketUnitFor("2024-01-01", "2026-12-31")).toBe("month");
    expect(bucketUnitFor("2023-12-01", "2026-12-31")).toBe("year");
  });

  it("keys weeks by their Monday and fills every bucket", () => {
    expect(bucketKeyForDay("2026-12-24", "week")).toBe("2026-12-21");
    expect(bucketKeyForDay("2026-12-21", "week")).toBe("2026-12-21");
    expect(bucketKeyForDay("2026-12-27", "week")).toBe("2026-12-21");
    expect(bucketKeys("2026-12-20", "2027-01-05", "week").map((key) => key.key)).toEqual(["2026-12-14", "2026-12-21", "2026-12-28", "2027-01-04"]);
    expect(bucketKeys("2026-11-15", "2027-01-02", "month").map((key) => key.label)).toEqual(["Nov 26", "Dec 26", "Jan 27"]);
  });
});
