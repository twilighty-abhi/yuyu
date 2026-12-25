import { z } from "@/lib/zod";

/*
 * Bulk badge printing (docs/FEATURES.md, "Bulk badge printing"; roadmap 5.2,
 * steps 2 to 4): the filters, sorts and sheet layouts of the Print badges
 * page, and the pure rules behind them. No I/O here, so it is safe in client
 * components and unit tests. The server side lives in lib/core/badgePrints.ts.
 */

/** Badges handed to the browser per print window. */
export const BADGE_PRINT_BATCH_SIZE = 200;
/** Badges in one print run; the `BadgePrint_badge_count_range` CHECK matches. */
export const MAX_BADGES_PER_RUN = 5_000;
/** How long the person who started a run can fetch its batches (and their QR values). */
export const BADGE_PRINT_RUN_OPEN_MS = 24 * 60 * 60 * 1000;
/** Rows shown in the page's preview list; the run itself takes every match. */
export const BADGE_PRINT_PREVIEW_ROWS = 100;
/** Print runs listed under History. */
export const BADGE_PRINT_HISTORY_ROWS = 20;

export const BADGE_PRINT_STATUSES = ["CONFIRMED", "WAITLISTED", "PENDING_APPROVAL", "ACTIVE"] as const;
export type BadgePrintStatus = (typeof BADGE_PRINT_STATUSES)[number];
export const BADGE_PRINT_STATUS_LABELS: Record<BadgePrintStatus, string> = {
  CONFIRMED: "Confirmed",
  WAITLISTED: "Waitlisted",
  PENDING_APPROVAL: "Pending approval",
  ACTIVE: "Confirmed, waitlisted or pending",
};

export const BADGE_PRINT_CREW = ["any", "crew", "guests"] as const;
export const BADGE_PRINT_CHECKED_IN = ["any", "yes", "no"] as const;
export const BADGE_PRINT_PRINTED = ["any", "notPrinted", "printed"] as const;

/** Sorts; must match the `BadgePrint_known_sort` CHECK. */
export const BADGE_PRINT_SORTS = ["firstName", "lastName", "team", "registration"] as const;
export type BadgePrintSort = (typeof BADGE_PRINT_SORTS)[number];
export const BADGE_PRINT_SORT_LABELS: Record<BadgePrintSort, string> = {
  firstName: "First name",
  lastName: "Last name",
  team: "Team",
  registration: "Registration order",
};

/** Layouts; must match the `BadgePrint_known_layout` CHECK. */
export const BADGE_PRINT_LAYOUTS = ["single", "a4", "letter"] as const;
export type BadgePrintLayout = (typeof BADGE_PRINT_LAYOUTS)[number];
export const BADGE_PRINT_LAYOUT_LABELS: Record<BadgePrintLayout, string> = {
  single: "One badge per page",
  a4: "A4 sheets",
  letter: "Letter sheets",
};

const id = z.string().trim().min(1).max(128);

export const badgePrintFilterSchema = z.object({
  status: z.enum(BADGE_PRINT_STATUSES),
  crew: z.enum(BADGE_PRINT_CREW),
  checkedIn: z.enum(BADGE_PRINT_CHECKED_IN),
  /** TEAM events: only this team's members. */
  teamId: id.nullable(),
  /** Only people checked into (`in`) or not checked into (`out`) one of the event's check-in lists. */
  list: z.object({ id, state: z.enum(["in", "out"]) }).strict().nullable(),
  /** `notPrinted`: in no print run yet, so new registrations since the last run. */
  printed: z.enum(BADGE_PRINT_PRINTED),
}).strict();

export type BadgePrintFilter = z.infer<typeof badgePrintFilterSchema>;

export const DEFAULT_BADGE_PRINT_FILTER: BadgePrintFilter = {
  status: "CONFIRMED",
  crew: "any",
  checkedIn: "any",
  teamId: null,
  list: null,
  printed: "any",
};

const target = { organisationSlug: z.string().trim().min(1).max(120), eventId: id };

export const createBadgePrintRunSchema = z.object({
  ...target,
  layout: z.enum(BADGE_PRINT_LAYOUTS),
  sort: z.enum(BADGE_PRINT_SORTS),
  source: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("filter"), filter: badgePrintFilterSchema }).strict(),
    /** The same people as an earlier run of this event, in the same order. */
    z.object({ kind: z.literal("reprint"), runId: id }).strict(),
  ]),
}).strict();

export type CreateBadgePrintRunInput = z.infer<typeof createBadgePrintRunSchema>;

export const loadBadgePrintBatchSchema = z.object({
  ...target,
  runId: id,
  batch: z.number().int().min(0).max(Math.ceil(MAX_BADGES_PER_RUN / BADGE_PRINT_BATCH_SIZE) - 1),
}).strict();

export type LoadBadgePrintBatchInput = z.infer<typeof loadBadgePrintBatchSchema>;

/* ---------- The page's address ---------- */

export type BadgePrintView = { filter: BadgePrintFilter; sort: BadgePrintSort };

type SearchParams = Record<string, string | string[] | undefined>;

function first(params: SearchParams, key: string) {
  const value = params[key];
  return typeof value === "string" ? value : Array.isArray(value) ? value[0] : undefined;
}

function pick<T extends string>(values: readonly T[], value: string | undefined, fallback: T): T {
  return value !== undefined && (values as readonly string[]).includes(value) ? (value as T) : fallback;
}

const idShape = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The filters and sort in the page's address, leniently: anything unknown
 * falls back to the default, so an old or edited link still opens the page.
 * Team and list ids are only shape-checked here; the page offers the event's
 * own, and the server re-checks them before printing.
 */
export function parseBadgePrintSearchParams(params: SearchParams): BadgePrintView {
  const team = first(params, "team");
  const listParam = first(params, "list");
  const listMatch = listParam ? /^(in|out):(.+)$/.exec(listParam) : null;
  return {
    filter: {
      status: pick(BADGE_PRINT_STATUSES, first(params, "status"), DEFAULT_BADGE_PRINT_FILTER.status),
      crew: pick(BADGE_PRINT_CREW, first(params, "crew"), "any"),
      checkedIn: pick(BADGE_PRINT_CHECKED_IN, first(params, "checkedIn"), "any"),
      teamId: team && idShape.test(team) ? team : null,
      list: listMatch && idShape.test(listMatch[2]) ? { id: listMatch[2], state: listMatch[1] as "in" | "out" } : null,
      printed: pick(BADGE_PRINT_PRINTED, first(params, "printed"), "any"),
    },
    sort: pick(BADGE_PRINT_SORTS, first(params, "sort"), "lastName"),
  };
}

/** The page's query string for a view; defaults are left out. */
export function badgePrintSearchParams({ filter, sort }: BadgePrintView): URLSearchParams {
  const params = new URLSearchParams();
  if (filter.status !== DEFAULT_BADGE_PRINT_FILTER.status) params.set("status", filter.status);
  if (filter.crew !== "any") params.set("crew", filter.crew);
  if (filter.checkedIn !== "any") params.set("checkedIn", filter.checkedIn);
  if (filter.teamId) params.set("team", filter.teamId);
  if (filter.list) params.set("list", `${filter.list.state}:${filter.list.id}`);
  if (filter.printed !== "any") params.set("printed", filter.printed);
  if (sort !== "lastName") params.set("sort", sort);
  return params;
}

/* ---------- Sorting ---------- */

export type BadgeSortRow = {
  rsvpId: string;
  displayName: string;
  teamName: string | null;
  /** Registration time, the "registration number" order. */
  registeredAt: Date;
};

/** First and last name from a display name: the first and the last word (one word is both). */
export function nameParts(displayName: string) {
  const words = displayName.trim().split(/\s+/).filter(Boolean);
  return { first: words[0] ?? "", last: words.at(-1) ?? "" };
}

let collator: Intl.Collator | null = null;
function compareText(a: string, b: string) {
  collator ??= new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
  return collator.compare(a, b);
}

function byRegistration(a: BadgeSortRow, b: BadgeSortRow) {
  const time = a.registeredAt.getTime() - b.registeredAt.getTime();
  if (time !== 0) return time;
  return a.rsvpId < b.rsvpId ? -1 : a.rsvpId > b.rsvpId ? 1 : 0;
}

/**
 * Rows in print order. Names compare without case or accents and with
 * numbers in numeric order; ties fall back to registration order, so the
 * same filters always print the same order. The Team sort puts people
 * without a team last.
 */
export function sortBadgeRows<T extends BadgeSortRow>(rows: readonly T[], sort: BadgePrintSort): T[] {
  const keyed = rows.map((row) => ({ row, name: nameParts(row.displayName) }));
  keyed.sort((a, b) => {
    if (sort === "registration") return byRegistration(a.row, b.row);
    let result = 0;
    if (sort === "firstName") result = compareText(a.name.first, b.name.first) || compareText(a.name.last, b.name.last);
    else if (sort === "lastName") result = compareText(a.name.last, b.name.last) || compareText(a.name.first, b.name.first);
    else if (sort === "team") {
      const teamA = a.row.teamName?.trim() ?? "";
      const teamB = b.row.teamName?.trim() ?? "";
      if (!teamA !== !teamB) result = teamA ? -1 : 1;
      else result = compareText(teamA, teamB) || compareText(a.name.first, b.name.first) || compareText(a.name.last, b.name.last);
    }
    return result || compareText(a.row.displayName, b.row.displayName) || byRegistration(a.row, b.row);
  });
  return keyed.map(({ row }) => row);
}

/* ---------- Batches ---------- */

export type BadgePrintBatch = { index: number; from: number; to: number };

/** The print windows of a run: 1-based, inclusive badge numbers per batch. */
export function badgePrintBatches(badgeCount: number, size = BADGE_PRINT_BATCH_SIZE): BadgePrintBatch[] {
  const batches: BadgePrintBatch[] = [];
  for (let index = 0; index * size < badgeCount; index += 1) {
    batches.push({ index, from: index * size + 1, to: Math.min(badgeCount, (index + 1) * size) });
  }
  return batches;
}

/** Whether the person who started a run may still fetch its batches. */
export function badgePrintRunIsOpen(createdAt: Date, now = new Date()) {
  const age = now.getTime() - createdAt.getTime();
  return age >= 0 && age < BADGE_PRINT_RUN_OPEN_MS;
}

/* ---------- Sheet layouts ---------- */

export const BADGE_SHEET_SIZES = {
  a4: { label: "A4", widthMm: 210, heightMm: 297 },
  letter: { label: "Letter", widthMm: 215.9, heightMm: 279.4 },
} as const;

/** White space kept clear around a sheet's badges: printers cannot print the edge, and crop marks live here. */
export const BADGE_SHEET_MARGIN_MM = 10;
export const CROP_MARK_GAP_MM = 1.5;
export const CROP_MARK_LENGTH_MM = 5;

export type CropMark = { x1: number; y1: number; x2: number; y2: number };

export type BadgeSheetLayout = {
  pageWidthMm: number;
  pageHeightMm: number;
  orientation: "portrait" | "landscape";
  columns: number;
  rows: number;
  perSheet: number;
  /** Top-left corner of the first badge. */
  originXMm: number;
  originYMm: number;
  badgeWidthMm: number;
  badgeHeightMm: number;
  /** Short lines in the margin along every cut, never over a badge. */
  cropMarks: CropMark[];
};

const round2 = (value: number) => Math.round(value * 100) / 100;

function gridOn(pageWidthMm: number, pageHeightMm: number, badgeWidthMm: number, badgeHeightMm: number) {
  // A hair of tolerance so a badge that fits exactly is not lost to rounding.
  const columns = Math.max(0, Math.floor((pageWidthMm - 2 * BADGE_SHEET_MARGIN_MM + 0.01) / badgeWidthMm));
  const rows = Math.max(0, Math.floor((pageHeightMm - 2 * BADGE_SHEET_MARGIN_MM + 0.01) / badgeHeightMm));
  return { columns, rows, perSheet: columns * rows };
}

function cropMarks(originX: number, originY: number, columns: number, rows: number, width: number, height: number): CropMark[] {
  const marks: CropMark[] = [];
  const right = originX + columns * width;
  const bottom = originY + rows * height;
  for (let column = 0; column <= columns; column += 1) {
    const x = round2(originX + column * width);
    marks.push({ x1: x, y1: round2(originY - CROP_MARK_GAP_MM - CROP_MARK_LENGTH_MM), x2: x, y2: round2(originY - CROP_MARK_GAP_MM) });
    marks.push({ x1: x, y1: round2(bottom + CROP_MARK_GAP_MM), x2: x, y2: round2(bottom + CROP_MARK_GAP_MM + CROP_MARK_LENGTH_MM) });
  }
  for (let row = 0; row <= rows; row += 1) {
    const y = round2(originY + row * height);
    marks.push({ x1: round2(originX - CROP_MARK_GAP_MM - CROP_MARK_LENGTH_MM), y1: y, x2: round2(originX - CROP_MARK_GAP_MM), y2: y });
    marks.push({ x1: round2(right + CROP_MARK_GAP_MM), y1: y, x2: round2(right + CROP_MARK_GAP_MM + CROP_MARK_LENGTH_MM), y2: y });
  }
  return marks;
}

/**
 * How badges of the given size go on the page. `single` is one badge per
 * page, the page sized to the badge (badge stock and label printers). A4 and
 * Letter fit as many whole badges as the sheet holds inside a 10 mm margin,
 * butted together so one cut separates two badges, turning the sheet to
 * landscape when that holds more. Null when not even one badge fits.
 */
export function badgeSheetLayout(layout: BadgePrintLayout, badgeWidthMm: number, badgeHeightMm: number): BadgeSheetLayout | null {
  if (!(badgeWidthMm > 0 && badgeHeightMm > 0)) return null;
  if (layout === "single") {
    return {
      pageWidthMm: badgeWidthMm,
      pageHeightMm: badgeHeightMm,
      orientation: badgeWidthMm > badgeHeightMm ? "landscape" : "portrait",
      columns: 1,
      rows: 1,
      perSheet: 1,
      originXMm: 0,
      originYMm: 0,
      badgeWidthMm,
      badgeHeightMm,
      cropMarks: [],
    };
  }
  const sheet = BADGE_SHEET_SIZES[layout];
  const portrait = gridOn(sheet.widthMm, sheet.heightMm, badgeWidthMm, badgeHeightMm);
  const landscape = gridOn(sheet.heightMm, sheet.widthMm, badgeWidthMm, badgeHeightMm);
  const turn = landscape.perSheet > portrait.perSheet;
  const grid = turn ? landscape : portrait;
  if (grid.perSheet === 0) return null;
  const pageWidthMm = turn ? sheet.heightMm : sheet.widthMm;
  const pageHeightMm = turn ? sheet.widthMm : sheet.heightMm;
  const originXMm = round2((pageWidthMm - grid.columns * badgeWidthMm) / 2);
  const originYMm = round2((pageHeightMm - grid.rows * badgeHeightMm) / 2);
  return {
    pageWidthMm,
    pageHeightMm,
    orientation: turn ? "landscape" : "portrait",
    columns: grid.columns,
    rows: grid.rows,
    perSheet: grid.perSheet,
    originXMm,
    originYMm,
    badgeWidthMm,
    badgeHeightMm,
    cropMarks: cropMarks(originXMm, originYMm, grid.columns, grid.rows, badgeWidthMm, badgeHeightMm),
  };
}

/** Where badge `index` (0-based within the print window) lands: its page and top-left corner. */
export function badgeSlot(layout: BadgeSheetLayout, index: number) {
  const page = Math.floor(index / layout.perSheet);
  const slot = index % layout.perSheet;
  const column = slot % layout.columns;
  const row = Math.floor(slot / layout.columns);
  return {
    page,
    xMm: round2(layout.originXMm + column * layout.badgeWidthMm),
    yMm: round2(layout.originYMm + row * layout.badgeHeightMm),
  };
}
