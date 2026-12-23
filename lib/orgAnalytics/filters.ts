import { z } from "@/lib/zod";
import { addDaysToDateOnly, daysBetweenDateOnly, parseUtcDateOnly } from "@/lib/dateFilter";
import { cachedDateTimeFormat } from "@/lib/format/intlCache";
import { isValidTimeZone, zonedInputToIso } from "@/lib/timeZone";

/*
 * Organisation analytics filters (/dashboard/:orgSlug/analytics and its CSV):
 * one typed model for the period, time zone, basis, comparison, event and
 * people filters, the tab and the sort. Pure (no Prisma, no React), so the
 * page, the CSV route and client controls share it and it is unit-tested.
 *
 * Two parsers share one rule set. The page parses leniently: a bad value
 * falls back to its default (with a notice for dates and time zones), so an
 * old or hand-edited link never fails. The CSV parses strictly: any
 * malformed value refuses the request. Filters only ever narrow an
 * organisation-scoped query; they never grant access.
 */

export const ORG_ANALYTICS_PRESETS = ["30d", "90d", "12m", "year", "lastyear", "all"] as const;
export type OrgAnalyticsPreset = (typeof ORG_ANALYTICS_PRESETS)[number];
export const DEFAULT_PRESET: OrgAnalyticsPreset = "12m";

export const PRESET_LABELS: Record<OrgAnalyticsPreset, string> = {
  "30d": "Last 30 days",
  "90d": "Last 90 days",
  "12m": "Last 12 months",
  year: "This year",
  lastyear: "Last year",
  all: "All time",
};

export const BASES = ["held", "activity"] as const;
export const COMPARES = ["off", "previous", "year"] as const;
export const FORMATS = ["all", "online", "inperson"] as const;
export const PRIVACIES = ["all", "public", "link", "approval", "invite"] as const;
export const KINDS = ["all", "single", "series", "grouped"] as const;
export const REGS = ["all", "team", "individual"] as const;
export const SIZES = ["all", "s", "m", "l", "xl"] as const;
export const PEOPLE = ["all", "accounts", "guests", "passes", "children", "walkins"] as const;
export const CREW = ["exclude", "include"] as const;
export const COHORTS = ["all", "new", "returning"] as const;
export const VIEWS = ["overview", "audience", "timing", "events", "traffic"] as const;
export const ORG_ANALYTICS_SORTS = ["date", "going", "turnout", "fill", "feedback"] as const;

export type OrgAnalyticsBasis = (typeof BASES)[number];
export type OrgAnalyticsCompare = (typeof COMPARES)[number];
export type OrgAnalyticsView = (typeof VIEWS)[number];
export type OrgAnalyticsSort = (typeof ORG_ANALYTICS_SORTS)[number];
export type OrgAnalyticsPeople = (typeof PEOPLE)[number];

export type OrgAnalyticsFilters = {
  range: OrgAnalyticsPreset | "custom";
  /** Inclusive calendar days in `tz`, set only for a custom range. */
  from: string | null;
  to: string | null;
  /** The resolved zone: the `tz` parameter or the organisation's default. */
  tz: string;
  /** True when `tz` differs from the organisation's default; only then is it written to links. */
  tzExplicit: boolean;
  basis: OrgAnalyticsBasis;
  compare: OrgAnalyticsCompare;
  /** Up to MAX_TAGS cleaned tags; an event with any one of them matches. */
  tags: string[];
  format: (typeof FORMATS)[number];
  privacy: (typeof PRIVACIES)[number];
  kind: (typeof KINDS)[number];
  groupId: string | null;
  reg: (typeof REGS)[number];
  size: (typeof SIZES)[number];
  minPeople: number | null;
  maxPeople: number | null;
  people: OrgAnalyticsPeople;
  crew: (typeof CREW)[number];
  cohort: (typeof COHORTS)[number];
  view: OrgAnalyticsView;
  sort: OrgAnalyticsSort;
};

export const MAX_TAGS = 3;
/** Earliest day a custom range may start. */
export const EARLIEST_DAY = "2000-01-01";
/** Longest custom range, in days (five years). */
export const MAX_SPAN_DAYS = 1827;
/** How far into the future a custom range may end when counting events held (for planning). */
export const MAX_FUTURE_DAYS = 366;
export const MAX_PEOPLE = 1_000_000;

/** Audience size bands, by people going (crew left out). */
export const SIZE_BANDS: Record<Exclude<(typeof SIZES)[number], "all">, { min: number; max: number | null; label: string }> = {
  s: { min: 1, max: 50, label: "1–50 people" },
  m: { min: 51, max: 200, label: "51–200 people" },
  l: { min: 201, max: 1000, label: "201–1,000 people" },
  xl: { min: 1001, max: null, label: "More than 1,000 people" },
};

export const BASIS_LABELS: Record<OrgAnalyticsBasis, string> = { held: "Events held in", activity: "Activity in" };
export const COMPARE_LABELS: Record<OrgAnalyticsCompare, string> = { off: "Don't compare", previous: "Previous period", year: "Same period last year" };
export const FORMAT_LABELS: Record<OrgAnalyticsFilters["format"], string> = { all: "Any format", online: "Online", inperson: "In person" };
export const PRIVACY_LABELS: Record<OrgAnalyticsFilters["privacy"], string> = { all: "Any privacy", public: "Public", link: "Link only", approval: "Approval needed", invite: "Invite only" };
export const KIND_LABELS: Record<OrgAnalyticsFilters["kind"], string> = { all: "Any kind", single: "One-off events", series: "Series dates", grouped: "Events in a group" };
export const REG_LABELS: Record<OrgAnalyticsFilters["reg"], string> = { all: "Any registration", team: "Team registration", individual: "Individual registration" };
export const PEOPLE_LABELS: Record<OrgAnalyticsPeople, string> = {
  all: "Everyone",
  accounts: "Signed-in accounts",
  guests: "Guests without an account",
  passes: "Group passes",
  children: "Children",
  walkins: "Walk-ins at the door",
};
export const CREW_LABELS: Record<OrgAnalyticsFilters["crew"], string> = { exclude: "Crew left out", include: "Crew included" };
export const COHORT_LABELS: Record<OrgAnalyticsFilters["cohort"], string> = { all: "Both", new: "New people", returning: "Returning people" };
export const VIEW_LABELS: Record<OrgAnalyticsView, string> = { overview: "Overview", audience: "Audience", timing: "Timing", events: "Events", traffic: "Page visits" };

export const DEFAULT_FILTERS: Omit<OrgAnalyticsFilters, "tz" | "tzExplicit"> = {
  range: DEFAULT_PRESET,
  from: null,
  to: null,
  basis: "held",
  compare: "off",
  tags: [],
  format: "all",
  privacy: "all",
  kind: "all",
  groupId: null,
  reg: "all",
  size: "all",
  minPeople: null,
  maxPeople: null,
  people: "all",
  crew: "exclude",
  cohort: "all",
  view: "overview",
  sort: "date",
};

/** Filters that narrow which events count. Any of them except privacy and kind=series leaves series dates out. */
export function seriesExcluded(filters: Pick<OrgAnalyticsFilters, "tags" | "format" | "groupId" | "reg" | "kind">): boolean {
  return filters.tags.length > 0 || filters.format !== "all" || filters.groupId != null || filters.reg === "team" || filters.kind === "single" || filters.kind === "grouped";
}

/** Names of the event and people filters that are on (not the period, zone, basis, tab or sort). For notices and the audit. */
export function activeFilterNames(filters: OrgAnalyticsFilters): string[] {
  const names: string[] = [];
  if (filters.tags.length) names.push("tag");
  if (filters.format !== "all") names.push("format");
  if (filters.privacy !== "all") names.push("privacy");
  if (filters.kind !== "all") names.push("kind");
  if (filters.groupId) names.push("group");
  if (filters.reg !== "all") names.push("reg");
  if (filters.minPeople != null || filters.maxPeople != null) names.push("people-range");
  else if (filters.size !== "all") names.push("size");
  if (filters.people !== "all") names.push("people");
  if (filters.crew !== "exclude") names.push("crew");
  if (filters.cohort !== "all") names.push("cohort");
  return names;
}

/* ---------- Parsing ---------- */

export type SearchParamsLike = URLSearchParams | Record<string, string | string[] | undefined>;

export type OrgAnalyticsNotice =
  | { code: "invalid-dates"; message: string }
  | { code: "clamped-to-today" }
  | { code: "invalid-tz" };

export type ParseContext = {
  /** The organisation's default zone (already validated). */
  orgTimeZone: string;
  now: Date;
};

function values(params: SearchParamsLike, key: string): string[] {
  if (params instanceof URLSearchParams) return params.getAll(key);
  const value = params[key];
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

const TZ_PATTERN = /^[A-Za-z0-9_+\-/]{1,64}$/;
const GROUP_ID = /^c[a-z0-9]{20,30}$/;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const tzSchema = z
  .string()
  .regex(TZ_PATTERN)
  .refine((value) => isValidTimeZone(value));
const daySchema = z
  .string()
  .regex(DAY_PATTERN)
  .refine((value) => parseUtcDateOnly(value) != null);
const groupSchema = z.string().regex(GROUP_ID);
const peopleCountSchema = z
  .string()
  .regex(/^\d{1,7}$/)
  .transform(Number)
  .pipe(z.number().int().min(0).max(MAX_PEOPLE));
const tagSchema = z
  .string()
  .max(64)
  .transform(cleanTag)
  .pipe(z.string().min(1).max(32));

/** An event tag as the event form saves it: trimmed, lower case, inner whitespace collapsed. */
export function cleanTag(value: string): string {
  if (/[\u0000-\u001f\u007f]/.test(value)) return "";
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Today's calendar day in a zone. */
export function dayInZone(at: Date, timeZone: string): string {
  const parts = cachedDateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/**
 * The first instant of a calendar day in a zone. Midnight normally; where a
 * daylight-saving jump skips midnight, the first local time that exists.
 */
export function zonedDayStart(day: string, timeZone: string): Date {
  for (let minutes = 0; minutes <= 180; minutes += 15) {
    const hh = String(Math.floor(minutes / 60)).padStart(2, "0");
    const mm = String(minutes % 60).padStart(2, "0");
    const iso = zonedInputToIso(`${day}T${hh}:${mm}`, timeZone);
    if (iso) return new Date(iso);
  }
  // Rare: no early local time converted cleanly. Walk forward to the first instant on that day.
  const utcMidnight = Date.parse(`${day}T00:00:00Z`);
  for (let at = utcMidnight - 15 * 3_600_000; at <= utcMidnight + 15 * 3_600_000; at += 15 * 60_000) {
    if (dayInZone(new Date(at), timeZone) === day) return new Date(at);
  }
  return new Date(utcMidnight);
}

/** The same calendar day one or more years earlier; 29 February becomes 28 February. */
export function shiftDayYears(day: string, years: number): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const year = y + years;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const date = m === 2 && d === 29 && !leap ? 28 : d;
  return `${String(year).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(date).padStart(2, "0")}`;
}

type Mode = "lenient" | "strict";

class StrictParseError extends Error {}

function pick<T extends readonly string[]>(params: SearchParamsLike, key: string, allowed: T, fallback: T[number], mode: Mode): T[number] {
  const raw = values(params, key)[0];
  if (raw == null || raw === "") return fallback;
  if ((allowed as readonly string[]).includes(raw)) return raw as T[number];
  if (mode === "strict") throw new StrictParseError(key);
  return fallback;
}

function parseWith(params: SearchParamsLike, context: ParseContext, mode: Mode): { filters: OrgAnalyticsFilters; notices: OrgAnalyticsNotice[] } {
  const notices: OrgAnalyticsNotice[] = [];
  const fail = (key: string) => {
    if (mode === "strict") throw new StrictParseError(key);
  };

  // Time zone first: today's date and every window depend on it.
  let tz = context.orgTimeZone;
  const rawTz = values(params, "tz")[0];
  if (rawTz) {
    const parsed = tzSchema.safeParse(rawTz);
    if (parsed.success) tz = parsed.data;
    else {
      fail("tz");
      notices.push({ code: "invalid-tz" });
    }
  }

  const basis = pick(params, "basis", BASES, "held", mode);
  let range: OrgAnalyticsFilters["range"] = pick(params, "range", [...ORG_ANALYTICS_PRESETS, "custom"] as const, DEFAULT_PRESET, mode);
  let from: string | null = null;
  let to: string | null = null;
  const rawFrom = values(params, "from")[0]?.trim() ?? "";
  const rawTo = values(params, "to")[0]?.trim() ?? "";
  if (rawFrom || rawTo || range === "custom") {
    const result = checkCustomRange(rawFrom, rawTo, basis, dayInZone(context.now, tz));
    if ("error" in result) {
      fail("from");
      notices.push({ code: "invalid-dates", message: result.error });
      range = DEFAULT_PRESET;
    } else {
      range = "custom";
      from = result.from;
      to = result.to;
      if (result.clamped) notices.push({ code: "clamped-to-today" });
    }
  }

  const tags: string[] = [];
  for (const raw of values(params, "tag")) {
    const parsed = tagSchema.safeParse(raw);
    if (!parsed.success) {
      fail("tag");
      continue;
    }
    if (!tags.includes(parsed.data)) tags.push(parsed.data);
  }
  if (tags.length > MAX_TAGS) fail("tag");

  let groupId: string | null = null;
  const rawGroup = values(params, "group")[0];
  if (rawGroup) {
    const parsed = groupSchema.safeParse(rawGroup);
    if (parsed.success) groupId = parsed.data;
    else fail("group");
  }

  const count = (key: string): number | null => {
    const raw = values(params, key)[0];
    if (raw == null || raw === "") return null;
    const parsed = peopleCountSchema.safeParse(raw);
    if (parsed.success) return parsed.data;
    fail(key);
    return null;
  };
  let minPeople = count("minPeople");
  let maxPeople = count("maxPeople");
  if (minPeople != null && maxPeople != null && minPeople > maxPeople) {
    fail("minPeople");
    minPeople = null;
    maxPeople = null;
  }

  const filters: OrgAnalyticsFilters = {
    range,
    from,
    to,
    tz,
    tzExplicit: tz !== context.orgTimeZone,
    basis,
    compare: pick(params, "compare", COMPARES, "off", mode),
    tags: tags.slice(0, MAX_TAGS),
    format: pick(params, "format", FORMATS, "all", mode),
    privacy: pick(params, "privacy", PRIVACIES, "all", mode),
    kind: pick(params, "kind", KINDS, "all", mode),
    groupId,
    reg: pick(params, "reg", REGS, "all", mode),
    size: pick(params, "size", SIZES, "all", mode),
    minPeople,
    maxPeople,
    people: pick(params, "people", PEOPLE, "all", mode),
    crew: pick(params, "crew", CREW, "exclude", mode),
    cohort: pick(params, "cohort", COHORTS, "all", mode),
    view: pick(params, "view", VIEWS, "overview", mode),
    sort: pick(params, "sort", ORG_ANALYTICS_SORTS, "date", mode),
  };
  // Comparison needs a start: none for all time.
  if (filters.range === "all") filters.compare = "off";
  return { filters, notices };
}

/** Lenient parse for the page: never fails; bad values fall back to their defaults. */
export function parseOrgAnalyticsFilters(params: SearchParamsLike, context: ParseContext) {
  return parseWith(params, context, "lenient");
}

/** Strict parse for the CSV: null when any parameter is malformed. */
export function parseOrgAnalyticsFiltersStrict(params: SearchParamsLike, context: ParseContext): OrgAnalyticsFilters | null {
  try {
    return parseWith(params, context, "strict").filters;
  } catch (error) {
    if (error instanceof StrictParseError) return null;
    throw error;
  }
}

/**
 * Checks a custom range. `to` defaults to today. Events held may end up to a
 * year ahead (to see sign-ups for coming events); activity cannot happen in
 * the future, so a later end is moved back to today.
 */
export function checkCustomRange(rawFrom: string, rawTo: string, basis: OrgAnalyticsBasis, today: string): { from: string; to: string; clamped: boolean } | { error: string } {
  if (!rawFrom) return { error: "Choose a start date." };
  if (!daySchema.safeParse(rawFrom).success || (rawTo && !daySchema.safeParse(rawTo).success)) return { error: "Choose valid calendar dates." };
  let to = rawTo || today;
  let clamped = false;
  if (basis === "activity" && to > today) {
    to = today;
    clamped = true;
  }
  if (rawFrom < EARLIEST_DAY) return { error: "Choose a start date in 2000 or later." };
  if (rawFrom > to) return { error: "The start date must be on or before the end date." };
  if (basis === "held" && daysBetweenDateOnly(today, to) > MAX_FUTURE_DAYS) return { error: "Choose an end date at most a year from today." };
  if (daysBetweenDateOnly(rawFrom, to) + 1 > MAX_SPAN_DAYS) return { error: "Choose a period of five years or less." };
  return { from: rawFrom, to, clamped };
}

/* ---------- Links ---------- */

/**
 * The canonical query string for a set of filters: keys in a fixed order,
 * defaults left out, so every link (period, tab, sort, chip removal, CSV) is
 * the complete state and stays short.
 */
export function orgAnalyticsSearch(filters: OrgAnalyticsFilters, options: { omitView?: boolean } = {}): string {
  const params = new URLSearchParams();
  if (filters.range === "custom" && filters.from && filters.to) {
    params.set("from", filters.from);
    params.set("to", filters.to);
  } else if (filters.range !== DEFAULT_PRESET && filters.range !== "custom") params.set("range", filters.range);
  if (filters.tzExplicit) params.set("tz", filters.tz);
  if (filters.basis !== "held") params.set("basis", filters.basis);
  if (filters.compare !== "off" && filters.range !== "all") params.set("compare", filters.compare);
  for (const tag of filters.tags) params.append("tag", tag);
  if (filters.format !== "all") params.set("format", filters.format);
  if (filters.privacy !== "all") params.set("privacy", filters.privacy);
  if (filters.kind !== "all") params.set("kind", filters.kind);
  if (filters.groupId) params.set("group", filters.groupId);
  if (filters.reg !== "all") params.set("reg", filters.reg);
  if (filters.minPeople != null || filters.maxPeople != null) {
    if (filters.minPeople != null) params.set("minPeople", String(filters.minPeople));
    if (filters.maxPeople != null) params.set("maxPeople", String(filters.maxPeople));
  } else if (filters.size !== "all") params.set("size", filters.size);
  if (filters.people !== "all") params.set("people", filters.people);
  if (filters.crew !== "exclude") params.set("crew", filters.crew);
  if (filters.cohort !== "all") params.set("cohort", filters.cohort);
  if (!options.omitView && filters.view !== "overview") params.set("view", filters.view);
  if (filters.sort !== "date") params.set("sort", filters.sort);
  return params.toString();
}

/** A link to the page (or the CSV) with some filters changed. */
export function orgAnalyticsHref(base: string, filters: OrgAnalyticsFilters, patch: Partial<OrgAnalyticsFilters> = {}, options: { omitView?: boolean } = {}): string {
  const next = { ...filters, ...patch };
  if ("tz" in patch && patch.tz) next.tzExplicit = patch.tzExplicit ?? true;
  const search = orgAnalyticsSearch(next, options);
  return search ? `${base}?${search}` : base;
}

/** The same filters with every event and people filter cleared (period, zone, basis, comparison and tab kept). */
export function clearedFilters(filters: OrgAnalyticsFilters): OrgAnalyticsFilters {
  return { ...filters, tags: [], format: "all", privacy: "all", kind: "all", groupId: null, reg: "all", size: "all", minPeople: null, maxPeople: null, people: "all", crew: "exclude", cohort: "all" };
}

/* ---------- Windows ---------- */

export type BucketUnit = "day" | "week" | "month" | "year";

export type OrgAnalyticsWindow = {
  /** Start instant (inclusive); null for all time. */
  from: Date | null;
  /** End instant (exclusive): now for presets, the day after `to` for a custom range. */
  toExclusive: Date;
  /** Inclusive calendar days in the zone; `fromDay` is null for all time. */
  fromDay: string | null;
  toDay: string;
  label: string;
  /** True when the window reaches past now (a custom range ending in the future). */
  includesFuture: boolean;
  compare: { from: Date; toExclusive: Date; fromDay: string; toDay: string; label: string } | null;
};

const DAY_MS = 86_400_000;

function lastDayBefore(instant: Date, timeZone: string) {
  return dayInZone(new Date(instant.getTime() - 1), timeZone);
}

/**
 * The window a set of filters covers, in their zone. Presets end now; a custom
 * range runs from the start of `from` to the end of `to`. The comparison
 * window has the same filters: "previous" is the same length just before,
 * "year" is the same local dates a year earlier.
 */
export function resolveWindow(filters: Pick<OrgAnalyticsFilters, "range" | "from" | "to" | "tz" | "compare">, now: Date): OrgAnalyticsWindow {
  const tz = filters.tz;
  const today = dayInZone(now, tz);
  let fromDay: string | null;
  let toExclusive = now;
  let label: string;
  switch (filters.range) {
    case "custom":
      fromDay = filters.from!;
      toExclusive = zonedDayStart(addDaysToDateOnly(filters.to!, 1), tz);
      label = `${formatDayLabel(filters.from!)} – ${formatDayLabel(filters.to!)}`;
      break;
    case "30d":
      fromDay = addDaysToDateOnly(today, -29);
      label = PRESET_LABELS["30d"];
      break;
    case "90d":
      fromDay = addDaysToDateOnly(today, -89);
      label = PRESET_LABELS["90d"];
      break;
    case "12m":
      fromDay = addDaysToDateOnly(shiftDayYears(today, -1), 1);
      label = PRESET_LABELS["12m"];
      break;
    case "year":
      fromDay = `${today.slice(0, 4)}-01-01`;
      label = PRESET_LABELS.year;
      break;
    case "lastyear": {
      const year = Number(today.slice(0, 4)) - 1;
      fromDay = `${year}-01-01`;
      toExclusive = zonedDayStart(`${year + 1}-01-01`, tz);
      label = PRESET_LABELS.lastyear;
      break;
    }
    case "all":
      fromDay = null;
      label = PRESET_LABELS.all;
      break;
  }
  const from = fromDay ? zonedDayStart(fromDay, tz) : null;
  const toDay = lastDayBefore(toExclusive, tz);

  let compare: OrgAnalyticsWindow["compare"] = null;
  if (from && fromDay && filters.compare === "previous") {
    const length = toExclusive.getTime() - from.getTime();
    const prevFrom = new Date(from.getTime() - length);
    compare = { from: prevFrom, toExclusive: from, fromDay: dayInZone(prevFrom, tz), toDay: lastDayBefore(from, tz), label: "previous period" };
  } else if (from && fromDay && filters.compare === "year") {
    const prevFromDay = shiftDayYears(fromDay, -1);
    const prevFrom = zonedDayStart(prevFromDay, tz);
    // Shift the end by a year on the local clock (for a preset that ends now, the same time a year ago).
    const endDay = dayInZone(toExclusive, tz);
    const endStart = zonedDayStart(endDay, tz);
    const intoDay = toExclusive.getTime() - endStart.getTime();
    const prevTo = new Date(zonedDayStart(shiftDayYears(endDay, -1), tz).getTime() + intoDay);
    compare = { from: prevFrom, toExclusive: prevTo, fromDay: prevFromDay, toDay: lastDayBefore(prevTo, tz), label: "same period last year" };
  }
  return { from, toExclusive, fromDay, toDay, label, includesFuture: toExclusive.getTime() > now.getTime(), compare };
}

/**
 * Chart bucket size for a span: days up to 31 days, ISO weeks up to 26
 * weeks, months up to 36 months, then years. Keeps a chart to about 36 bars.
 */
export function bucketUnitFor(fromDay: string, toDay: string): BucketUnit {
  const days = daysBetweenDateOnly(fromDay, toDay) + 1;
  if (days <= 31) return "day";
  if (days <= 26 * 7) return "week";
  const months = (Number(toDay.slice(0, 4)) - Number(fromDay.slice(0, 4))) * 12 + Number(toDay.slice(5, 7)) - Number(fromDay.slice(5, 7)) + 1;
  return months <= 36 ? "month" : "year";
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `2026-03-05` → `5 Mar 2026`. */
export function formatDayLabel(day: string): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

/** The bucket a calendar day belongs to: `YYYY-MM-DD` (day, or the Monday of its ISO week), `YYYY-MM` or `YYYY`. */
export function bucketKeyForDay(day: string, unit: BucketUnit): string {
  switch (unit) {
    case "day":
      return day;
    case "week": {
      const date = parseUtcDateOnly(day)!;
      const isoDow = (date.getUTCDay() + 6) % 7; // Monday 0
      return addDaysToDateOnly(day, -isoDow);
    }
    case "month":
      return day.slice(0, 7);
    case "year":
      return day.slice(0, 4);
  }
}

/** Every bucket from the one holding `fromDay` to the one holding `toDay`, oldest first. */
export function bucketKeys(fromDay: string, toDay: string, unit: BucketUnit): Array<{ key: string; label: string }> {
  const keys: Array<{ key: string; label: string }> = [];
  if (fromDay > toDay) return keys;
  if (unit === "day" || unit === "week") {
    const step = unit === "day" ? 1 : 7;
    let day = bucketKeyForDay(fromDay, unit);
    const last = bucketKeyForDay(toDay, unit);
    while (day <= last && keys.length < 400) {
      const [, m, d] = day.split("-").map(Number) as [number, number, number];
      keys.push({ key: day, label: `${d} ${MONTHS[m - 1]}` });
      day = addDaysToDateOnly(day, step);
    }
    return keys;
  }
  if (unit === "month") {
    let index = Number(fromDay.slice(0, 4)) * 12 + Number(fromDay.slice(5, 7)) - 1;
    const last = Number(toDay.slice(0, 4)) * 12 + Number(toDay.slice(5, 7)) - 1;
    for (; index <= last && keys.length < 400; index += 1) {
      const year = Math.floor(index / 12);
      const month = index % 12;
      keys.push({ key: `${year}-${String(month + 1).padStart(2, "0")}`, label: `${MONTHS[month]} ${String(year).slice(2)}` });
    }
    return keys;
  }
  for (let year = Number(fromDay.slice(0, 4)); year <= Number(toDay.slice(0, 4)) && keys.length < 400; year += 1) keys.push({ key: String(year), label: String(year) });
  return keys;
}

/** The days a window covers, for an "all time" window starting at the earliest counted item. */
export function windowDays(window: OrgAnalyticsWindow, earliest: Date | null, timeZone: string): { fromDay: string; toDay: string } {
  const fromDay = window.fromDay ?? (earliest ? dayInZone(earliest, timeZone) : window.toDay);
  return { fromDay: fromDay > window.toDay ? window.toDay : fromDay, toDay: window.toDay };
}

export { DAY_MS as ORG_ANALYTICS_DAY_MS };
