import { describe, expect, it } from "vitest";
import { defaultIdCardPrintSettings, normalizeIdCardPrintSettings, settingsForStock } from "@/lib/idCardPrint";
import {
  BADGE_PRINT_BATCH_SIZE,
  BADGE_PRINT_RUN_OPEN_MS,
  BADGE_SHEET_MARGIN_MM,
  DEFAULT_BADGE_PRINT_FILTER,
  MAX_BADGES_PER_RUN,
  badgePrintBatches,
  badgePrintFilterSchema,
  badgePrintRunIsOpen,
  badgePrintSearchParams,
  badgeSheetLayout,
  badgeSlot,
  createBadgePrintRunSchema,
  loadBadgePrintBatchSchema,
  nameParts,
  parseBadgePrintSearchParams,
  sortBadgeRows,
  type BadgePrintFilter,
  type BadgeSortRow,
} from "@/lib/badgePrint";
import { badgeDocumentHtml } from "@/components/checkin/id-card/printCards";
import type { IdCardAttendee } from "@/components/checkin/id-card/shared";

/*
 * Bulk badge printing (docs/FEATURES.md, "Bulk badge printing"): the page's
 * address, the strict action schemas, print order, batches, the run's
 * lifetime, sheet layouts with crop marks, and the print document.
 */

const filter = (patch: Partial<BadgePrintFilter> = {}): BadgePrintFilter => ({ ...DEFAULT_BADGE_PRINT_FILTER, ...patch });

describe("the page's address", () => {
  it("round-trips every filter and sort, leaving defaults out", () => {
    const view = {
      filter: filter({ status: "ACTIVE", crew: "guests", checkedIn: "no", teamId: "team_1", list: { id: "list_1", state: "out" }, printed: "notPrinted" }),
      sort: "team" as const,
    };
    const params = badgePrintSearchParams(view);
    expect(params.toString()).toBe("status=ACTIVE&crew=guests&checkedIn=no&team=team_1&list=out%3Alist_1&printed=notPrinted&sort=team");
    expect(parseBadgePrintSearchParams(Object.fromEntries(params))).toEqual(view);
    expect(badgePrintSearchParams({ filter: filter(), sort: "lastName" }).toString()).toBe("");
  });

  it("falls back to the defaults for anything unknown or malformed", () => {
    expect(parseBadgePrintSearchParams({})).toEqual({ filter: DEFAULT_BADGE_PRINT_FILTER, sort: "lastName" });
    expect(parseBadgePrintSearchParams({
      status: "REJECTED",
      crew: "everyone",
      checkedIn: ["yes", "no"],
      team: "bad id with spaces",
      list: "maybe:list_1",
      printed: "x",
      sort: "email",
    })).toEqual({ filter: filter({ checkedIn: "yes" }), sort: "lastName" });
    expect(parseBadgePrintSearchParams({ list: "in:../../x" }).filter.list).toBeNull();
    expect(parseBadgePrintSearchParams({ list: "in:list_9" }).filter.list).toEqual({ id: "list_9", state: "in" });
  });
});

describe("action schemas", () => {
  const base = { organisationSlug: "example", eventId: "event_1", layout: "a4", sort: "lastName" };

  it("accept a filter run and a reprint", () => {
    expect(createBadgePrintRunSchema.safeParse({ ...base, source: { kind: "filter", filter: filter() } }).success).toBe(true);
    expect(createBadgePrintRunSchema.safeParse({ ...base, source: { kind: "reprint", runId: "run_1" } }).success).toBe(true);
  });

  it("refuse unknown keys, unknown values, rejected registrations and NUL characters", () => {
    expect(createBadgePrintRunSchema.safeParse({ ...base, source: { kind: "filter", filter: filter() }, rsvpIds: ["r1"] }).success).toBe(false);
    expect(createBadgePrintRunSchema.safeParse({ ...base, layout: "a3", source: { kind: "filter", filter: filter() } }).success).toBe(false);
    expect(createBadgePrintRunSchema.safeParse({ ...base, sort: "email", source: { kind: "filter", filter: filter() } }).success).toBe(false);
    expect(createBadgePrintRunSchema.safeParse({ ...base, source: { kind: "reprint", runId: "run_1", filter: filter() } }).success).toBe(false);
    expect(createBadgePrintRunSchema.safeParse({ ...base, source: { kind: "everyone" } }).success).toBe(false);
    expect(badgePrintFilterSchema.safeParse({ ...filter(), status: "REJECTED" }).success).toBe(false);
    expect(badgePrintFilterSchema.safeParse({ ...filter(), extra: true }).success).toBe(false);
    expect(badgePrintFilterSchema.safeParse({ ...filter(), teamId: "team\u0000" }).success).toBe(false);
    expect(badgePrintFilterSchema.safeParse({ ...filter(), list: { id: "l1", state: "in", extra: 1 } }).success).toBe(false);
  });

  it("bound the batch number to a full run", () => {
    const batch = { organisationSlug: "example", eventId: "event_1", runId: "run_1" };
    const last = Math.ceil(MAX_BADGES_PER_RUN / BADGE_PRINT_BATCH_SIZE) - 1;
    expect(loadBadgePrintBatchSchema.safeParse({ ...batch, batch: 0 }).success).toBe(true);
    expect(loadBadgePrintBatchSchema.safeParse({ ...batch, batch: last }).success).toBe(true);
    expect(loadBadgePrintBatchSchema.safeParse({ ...batch, batch: last + 1 }).success).toBe(false);
    expect(loadBadgePrintBatchSchema.safeParse({ ...batch, batch: -1 }).success).toBe(false);
    expect(loadBadgePrintBatchSchema.safeParse({ ...batch, batch: 1.5 }).success).toBe(false);
  });
});

describe("print order", () => {
  const row = (rsvpId: string, displayName: string, teamName: string | null, minute: number): BadgeSortRow => ({
    rsvpId,
    displayName,
    teamName,
    registeredAt: new Date(Date.UTC(2027, 0, 1, 9, minute)),
  });
  const rows = [
    row("r1", "Zoë Adams", "Owls", 4),
    row("r2", "anil kumar", null, 1),
    row("r3", "Émile Zola", "Bees", 3),
    row("r4", "Ben", "Owls", 2),
    row("r5", "Ana Kumar", "Bees", 0),
  ];
  const order = (sort: Parameters<typeof sortBadgeRows>[1]) => sortBadgeRows(rows, sort).map((item) => item.rsvpId);

  it("splits first and last names on the first and last word", () => {
    expect(nameParts("  Mary  Jane Watson ")).toEqual({ first: "Mary", last: "Watson" });
    expect(nameParts("Ben")).toEqual({ first: "Ben", last: "Ben" });
    expect(nameParts("")).toEqual({ first: "", last: "" });
  });

  it("sorts by last name, then first name, ignoring case and accents", () => {
    expect(order("lastName")).toEqual(["r1", "r4", "r5", "r2", "r3"]);
  });

  it("sorts by first name, then last name", () => {
    expect(order("firstName")).toEqual(["r5", "r2", "r4", "r3", "r1"]);
  });

  it("sorts by team with people without a team last", () => {
    expect(order("team")).toEqual(["r5", "r3", "r4", "r1", "r2"]);
  });

  it("sorts by registration order, then id", () => {
    expect(order("registration")).toEqual(["r5", "r2", "r4", "r3", "r1"]);
    // Registration order wins over names.
    const early = [row("late", "Aaron Early", null, 9), row("first", "Zed Last", null, 0)];
    expect(sortBadgeRows(early, "registration").map((item) => item.rsvpId)).toEqual(["first", "late"]);
    const tied = [row("b", "Same", null, 0), row("a", "Same", null, 0)];
    expect(sortBadgeRows(tied, "registration").map((item) => item.rsvpId)).toEqual(["a", "b"]);
    expect(sortBadgeRows(tied, "lastName").map((item) => item.rsvpId)).toEqual(["a", "b"]);
  });

  it("orders numbers in names numerically and never changes its input", () => {
    const numbered = [row("x", "Guest 10", null, 0), row("y", "Guest 9", null, 1)];
    expect(sortBadgeRows(numbered, "lastName").map((item) => item.rsvpId)).toEqual(["y", "x"]);
    expect(numbered.map((item) => item.rsvpId)).toEqual(["x", "y"]);
  });
});

describe("batches and the run's lifetime", () => {
  it("prints in batches of 200, the last one shorter", () => {
    expect(badgePrintBatches(0)).toEqual([]);
    expect(badgePrintBatches(1)).toEqual([{ index: 0, from: 1, to: 1 }]);
    expect(badgePrintBatches(200)).toEqual([{ index: 0, from: 1, to: 200 }]);
    expect(badgePrintBatches(401)).toEqual([
      { index: 0, from: 1, to: 200 },
      { index: 1, from: 201, to: 400 },
      { index: 2, from: 401, to: 401 },
    ]);
    expect(badgePrintBatches(MAX_BADGES_PER_RUN)).toHaveLength(25);
  });

  it("keeps a run open to its printer for 24 hours", () => {
    const start = new Date("2027-02-03T12:00:00.000Z");
    expect(badgePrintRunIsOpen(start, start)).toBe(true);
    expect(badgePrintRunIsOpen(start, new Date(start.getTime() + BADGE_PRINT_RUN_OPEN_MS - 1))).toBe(true);
    expect(badgePrintRunIsOpen(start, new Date(start.getTime() + BADGE_PRINT_RUN_OPEN_MS))).toBe(false);
    // A clock that runs behind never opens a run from the future.
    expect(badgePrintRunIsOpen(start, new Date(start.getTime() - 1000))).toBe(false);
  });
});

describe("sheet layouts", () => {
  it("prints one badge per page at the badge's own size", () => {
    expect(badgeSheetLayout("single", 101.6, 76.2)).toMatchObject({ pageWidthMm: 101.6, pageHeightMm: 76.2, perSheet: 1, orientation: "landscape", cropMarks: [] });
  });

  it("fits as many badges as each sheet holds, turning it when that holds more", () => {
    // A6 portrait: one on A4 portrait, two side by side on A4 landscape.
    expect(badgeSheetLayout("a4", 105, 148)).toMatchObject({ orientation: "landscape", columns: 2, rows: 1, perSheet: 2, pageWidthMm: 297, pageHeightMm: 210 });
    // 3 × 4 in pouch badges: four on A4 and on Letter.
    expect(badgeSheetLayout("a4", 76.2, 101.6)).toMatchObject({ orientation: "portrait", columns: 2, rows: 2, perSheet: 4 });
    expect(badgeSheetLayout("letter", 76.2, 101.6)).toMatchObject({ orientation: "portrait", columns: 2, rows: 2, perSheet: 4, pageWidthMm: 215.9, pageHeightMm: 279.4 });
    // ID cards: ten on A4.
    expect(badgeSheetLayout("a4", 85.6, 53.98)).toMatchObject({ columns: 2, rows: 5, perSheet: 10 });
    // Exactly the printable width still fits.
    expect(badgeSheetLayout("a4", 210 - 2 * BADGE_SHEET_MARGIN_MM, 100)).toMatchObject({ columns: 1 });
  });

  it("refuses a badge bigger than the sheet", () => {
    expect(badgeSheetLayout("a4", 300, 300)).toBeNull();
    expect(badgeSheetLayout("letter", 200, 280)).toBeNull();
    expect(badgeSheetLayout("a4", 0, 50)).toBeNull();
  });

  it("centres the badges and keeps every crop mark in the margin, never over a badge", () => {
    for (const [width, height] of [[76.2, 101.6], [85.6, 53.98], [105, 148], [101.6, 152.4]] as const) {
      for (const paper of ["a4", "letter"] as const) {
        const layout = badgeSheetLayout(paper, width, height);
        expect(layout).not.toBeNull();
        if (!layout) continue;
        const right = layout.originXMm + layout.columns * width;
        const bottom = layout.originYMm + layout.rows * height;
        expect(layout.originXMm).toBeCloseTo(layout.pageWidthMm - right, 1);
        expect(layout.originYMm).toBeCloseTo(layout.pageHeightMm - bottom, 1);
        expect(layout.cropMarks).toHaveLength(2 * (layout.columns + 1) + 2 * (layout.rows + 1));
        for (const mark of layout.cropMarks) {
          for (const [x, y] of [[mark.x1, mark.y1], [mark.x2, mark.y2]]) {
            expect(x).toBeGreaterThanOrEqual(0);
            expect(y).toBeGreaterThanOrEqual(0);
            expect(x).toBeLessThanOrEqual(layout.pageWidthMm);
            expect(y).toBeLessThanOrEqual(layout.pageHeightMm);
            const inside = x > layout.originXMm + 0.01 && x < right - 0.01 && y > layout.originYMm + 0.01 && y < bottom - 0.01;
            expect(inside).toBe(false);
          }
        }
      }
    }
  });

  it("places badges left to right, top to bottom, sheet after sheet", () => {
    const layout = badgeSheetLayout("a4", 76.2, 101.6)!;
    expect(badgeSlot(layout, 0)).toEqual({ page: 0, xMm: layout.originXMm, yMm: layout.originYMm });
    expect(badgeSlot(layout, 1)).toEqual({ page: 0, xMm: Math.round((layout.originXMm + 76.2) * 100) / 100, yMm: layout.originYMm });
    expect(badgeSlot(layout, 2)).toEqual({ page: 0, xMm: layout.originXMm, yMm: Math.round((layout.originYMm + 101.6) * 100) / 100 });
    expect(badgeSlot(layout, 4)).toEqual({ page: 1, xMm: layout.originXMm, yMm: layout.originYMm });
  });
});

describe("the print document", () => {
  const settings = normalizeIdCardPrintSettings({ ...defaultIdCardPrintSettings("Open House", "Example Org"), widthMm: 76.2, heightMm: 101.6, showEmail: true }, "Open House", "Example Org");
  const attendee = (name: string): IdCardAttendee => ({
    displayName: name,
    email: "guest@example.com",
    checkInQrToken: "not-a-real-token",
    checkInDetails: [],
    registrationDetails: [],
    teamName: null,
  });
  const badges = (names: string[]) => names.map((name) => ({ settings, attendee: attendee(name), qrDataUrl: "data:image/png;base64,AAAA", logoUrl: null }));

  it("puts several badges on each sheet with crop marks", () => {
    const layout = badgeSheetLayout("a4", 76.2, 101.6)!;
    const html = badgeDocumentHtml({ settings, badges: badges(["A One", "B Two", "C Three", "D Four", "E Five"]), layout, title: "Open House badges 1–5" });
    expect(html).toContain("@page { size: 210mm 297mm; margin: 0; }");
    expect(html.match(/<section class="page">/g)).toHaveLength(2);
    expect(html.match(/<div class="slot"/g)).toHaveLength(5);
    expect(html.match(/<span class="crop /g)).toHaveLength(2 * layout.cropMarks.length);
    expect(html).toContain("<title>Open House badges 1–5</title>");
  });

  it("prints one badge per page at the badge size, without crop marks", () => {
    const layout = badgeSheetLayout("single", 76.2, 101.6)!;
    const html = badgeDocumentHtml({ settings, badges: badges(["A One", "B Two"]), layout, title: "t" });
    expect(html).toContain("@page { size: 76.2mm 101.6mm; margin: 0; }");
    expect(html.match(/<section class="page">/g)).toHaveLength(2);
    expect(html).not.toContain('class="crop');
  });

  it("prints the background artwork on blank stock, behind everything", () => {
    const background = "/api/uploads/organisations/clorg123/badge-backgrounds/123e4567-e89b-42d3-a456-426614174000.webp";
    const withBackground = normalizeIdCardPrintSettings({ ...settings, backgroundImageUrl: background }, "Open House", "Example Org");
    const layout = badgeSheetLayout("single", 76.2, 101.6)!;
    const html = badgeDocumentHtml({ settings: withBackground, badges: [{ settings: withBackground, attendee: attendee("A One"), qrDataUrl: "data:image/png;base64,AAAA", logoUrl: null }], layout, title: "t" });
    expect(html).toContain(`<main class="card classic blank"><img class="bg" src="${background}" alt="">`);
  });

  it("never prints the background on pre-printed cards, nor the heading, label, footer or logo it hides", () => {
    const background = "/api/uploads/organisations/clorg123/badge-backgrounds/123e4567-e89b-42d3-a456-426614174000.webp";
    const blank = normalizeIdCardPrintSettings({ ...settings, backgroundImageUrl: background }, "Open House", "Example Org");
    const preprinted = normalizeIdCardPrintSettings({ ...blank, ...settingsForStock(blank, "preprinted") }, "Open House", "Example Org");
    const layout = badgeSheetLayout("single", 76.2, 101.6)!;
    const html = badgeDocumentHtml({ settings: preprinted, badges: [{ settings: preprinted, attendee: attendee("A One"), qrDataUrl: "data:image/png;base64,AAAA", logoUrl: null }], layout, title: "t" });
    expect(html).not.toContain('class="bg"');
    expect(html).not.toContain("badge-backgrounds");
    expect(html).not.toContain('class="heading"');
    expect(html).not.toContain('class="footer"');
    expect(html).not.toContain('class="top"');
    expect(html).not.toContain('class="email"');
    expect(html).toContain('class="card minimal preprinted"');
    expect(html).toMatch(/class="name" style="[^"]*text-align:center;/);
    expect(html).toContain('class="qr"');
  });

  it("leaves the QR off when it is switched off, and the heading when only the label shows", () => {
    const noQr = normalizeIdCardPrintSettings({ ...settings, showQr: false, showHeading: false }, "Open House", "Example Org");
    const layout = badgeSheetLayout("single", 76.2, 101.6)!;
    const html = badgeDocumentHtml({ settings: noQr, badges: [{ settings: noQr, attendee: attendee("A One"), qrDataUrl: "data:image/png;base64,AAAA", logoUrl: null }], layout, title: "t" });
    expect(html).not.toContain('class="qr"');
    expect(html).not.toContain('class="heading"');
    expect(html).toContain('class="label"');
  });

  it("moves everything on the page by the printer offset, crop marks included", () => {
    const shifted = normalizeIdCardPrintSettings({ ...settings, printOffsetXMm: 1.5, printOffsetYMm: -2 }, "Open House", "Example Org");
    const layout = badgeSheetLayout("a4", 76.2, 101.6)!;
    const html = badgeDocumentHtml({ settings: shifted, badges: [{ settings: shifted, attendee: attendee("A One"), qrDataUrl: "data:image/png;base64,AAAA", logoUrl: null }], layout, title: "t" });
    expect(html).toMatch(/<section class="page"><div class="shift" style="transform:translate\(1\.5mm,-2mm\)"><div class="slot"[\s\S]*<span class="crop /);
    const plain = badgeDocumentHtml({ settings, badges: badges(["A One"]), layout, title: "t" });
    expect(plain).toContain('<div class="shift"><div class="slot"');
  });

  it("centres answers when their box is centred", () => {
    const centred = normalizeIdCardPrintSettings({ ...settings, printFieldKeys: ["registration:company"], elementAlign: { ...settings.elementAlign, details: "center" } }, "Open House", "Example Org");
    const layout = badgeSheetLayout("single", 76.2, 101.6)!;
    const person = { ...attendee("A One"), registrationDetails: [{ key: "company", label: "Company", value: "Tech4Good" }] };
    const html = badgeDocumentHtml({ settings: centred, badges: [{ settings: centred, attendee: person, qrDataUrl: "data:image/png;base64,AAAA", logoUrl: null }], layout, title: "t" });
    expect(html).toContain('<div style="justify-content:center;gap:1.5mm;"><dt>Company:</dt><dd style="text-align:center">Tech4Good</dd></div>');
  });

  it("escapes names, emails and the title", () => {
    const layout = badgeSheetLayout("single", 76.2, 101.6)!;
    const html = badgeDocumentHtml({ settings, badges: badges(['<img src=x onerror="alert(1)">']), layout, title: "</title><script>" });
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  });
});
