import { describe, expect, it } from "vitest";
import { defaultIdCardPrintSettings, exportIdCardDesign, normalizeIdCardPrintSettings } from "@/lib/idCardPrint";
import {
  deskDesignStatus,
  metaAfterEdit,
  newestSharedDesign,
  parseStoredSharedDesign,
  parseSyncMeta,
  resolveDeskDesign,
  sameBadgeDesign,
  shouldOfferSharedSave,
  type SharedBadgeDesign,
} from "@/lib/badgeDesign";
import { BADGE_DESIGN_MAX_BYTES, badgeDesignSettingsSchema, badgeDesignStoredBytes, saveBadgeDesignSchema } from "@/lib/badgeDesignSchema";

const defaults = defaultIdCardPrintSettings("Open House", "Example Org");
const custom = normalizeIdCardPrintSettings({ ...defaults, heading: "Welcome", template: "bold" }, "Open House", "Example Org");
const other = normalizeIdCardPrintSettings({ ...defaults, heading: "Hello there" }, "Open House", "Example Org");
const shared = (version: number, settings = custom): SharedBadgeDesign => ({ version, settings, updatedAt: "2027-02-01T10:00:00.000Z" });

/** A design as the previous release saved it: without the settings added for pre-printed cards. */
const ADDED_SETTINGS = ["stock", "backgroundImageUrl", "backgroundOpacity", "printOffsetXMm", "printOffsetYMm", "showHeading", "showQr", "elementAlign"];
const withoutAddedSettings = (design: object) => Object.fromEntries(Object.entries(design).filter(([key]) => !ADDED_SETTINGS.includes(key)));

describe("badge design schema", () => {
  it("accepts every design the designer produces, including a design file's settings", () => {
    expect(badgeDesignSettingsSchema.safeParse(defaults).success).toBe(true);
    expect(badgeDesignSettingsSchema.safeParse(custom).success).toBe(true);
    const file = JSON.parse(exportIdCardDesign(custom)) as { settings: unknown };
    expect(badgeDesignSettingsSchema.safeParse(file.settings).success).toBe(true);
    for (const size of [{ widthMm: 85.6, heightMm: 53.98 }, { widthMm: 300, heightMm: 40 }]) {
      const design = normalizeIdCardPrintSettings({ ...defaults, ...size }, "Open House");
      expect(badgeDesignSettingsSchema.safeParse(design).success).toBe(true);
    }
  });

  it("refuses unknown keys, wrong types and values outside the designer's limits", () => {
    const bad: Array<Record<string, unknown>> = [
      { ...defaults, extra: "value" },
      { ...defaults, widthMm: 39 },
      { ...defaults, heightMm: 301 },
      { ...defaults, widthMm: "105" },
      { ...defaults, heading: "x".repeat(121) },
      { ...defaults, badgeLabel: "x".repeat(41) },
      { ...defaults, footerText: "x".repeat(81) },
      { ...defaults, template: "fancy" },
      { ...defaults, gridSizeMm: 3 },
      { ...defaults, printFieldKeys: ["system:email"] },
      { ...defaults, printFieldKeys: Array.from({ length: 17 }, (_, index) => `registration:q${index}`) },
      { ...defaults, printFieldLabels: Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`k${index}`, "Label"])) },
      { ...defaults, printFieldLabels: { company: "x".repeat(61) } },
      { ...defaults, elementPositions: { ...defaults.elementPositions, qr: { xMm: 10, yMm: 10, zMm: 1 } } },
      { ...defaults, elementPositions: { ...defaults.elementPositions, extra: { xMm: 1, yMm: 1 } } },
      { ...defaults, elementSizes: { ...defaults.elementSizes, name: Number.POSITIVE_INFINITY } },
      { ...defaults, elementTextSizes: { ...defaults.elementTextSizes, name: 49 } },
      { ...defaults, elementBold: { ...defaults.elementBold, name: "yes" } },
      { ...defaults, heading: "Null\u0000byte" },
      { ...defaults, heading: "Unit\u001fseparator" },
      { ...defaults, badgeLabel: "Tab\there" },
      { ...defaults, footerText: "Delete\u007f" },
      { ...defaults, printFieldKeys: ["registration:\u0001"] },
      { ...defaults, printFieldLabels: { "company\u0002": "Company" } },
      { ...defaults, printFieldLabels: { company: "Two\nlines" } },
    ];
    for (const design of bad) expect(badgeDesignSettingsSchema.safeParse(design).success, JSON.stringify(design).slice(0, 80)).toBe(false);
    const missing: Record<string, unknown> = { ...defaults };
    delete missing.showGrid;
    expect(badgeDesignSettingsSchema.safeParse(missing).success).toBe(false);
  });

  it("keeps every design it accepts within the database's size check", () => {
    // Control characters are stored as six-byte escapes, so filling every
    // string with them would outgrow the check; the schema refuses them.
    const control = (length: number, seed: number) => `${String.fromCharCode(1 + (seed % 30))}`.repeat(length);
    const keys = Array.from({ length: 16 }, (_, index) => control(160 - 2, index) + String(index).padStart(2, "0"));
    const oversized = {
      ...defaults,
      heading: control(120, 1),
      badgeLabel: control(40, 2),
      footerText: control(80, 3),
      printFieldKeys: keys,
      printFieldLabels: Object.fromEntries(keys.map((key, index) => [key, control(60, index)])),
    };
    expect(badgeDesignSettingsSchema.safeParse(oversized).success).toBe(false);

    // The largest design the schema allows (three-byte characters everywhere) still fits.
    const wide = (length: number, index: number) => `${"\u20ac".repeat(length - 2)}${String(index).padStart(2, "0")}`;
    const wideKeys = Array.from({ length: 16 }, (_, index) => wide(160, index));
    const largest = {
      ...defaults,
      heading: "\u20ac".repeat(120),
      badgeLabel: "\u20ac".repeat(40),
      footerText: "\u20ac".repeat(80),
      printFieldKeys: wideKeys,
      printFieldLabels: Object.fromEntries(wideKeys.map((key) => [key, "\u20ac".repeat(60)])),
    };
    expect(badgeDesignSettingsSchema.safeParse(largest).success).toBe(true);
    const stored = normalizeIdCardPrintSettings(largest, "Open House", "Example Org");
    expect(badgeDesignStoredBytes(stored)).toBeLessThanOrEqual(BADGE_DESIGN_MAX_BYTES);
  });

  it("never under-counts the bytes PostgreSQL stores for a design", () => {
    // JSONB's text form: one space after every ':' and ',' (PostgreSQL's jsonb_out).
    const jsonbText = (value: unknown): string => {
      if (Array.isArray(value)) return `[${value.map(jsonbText).join(", ")}]`;
      if (value && typeof value === "object") {
        return `{${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${jsonbText(item)}`).join(", ")}}`;
      }
      return JSON.stringify(value);
    };
    for (const design of [defaults, custom, { ...custom, printFieldKeys: ["registration:a", "registration:b"], printFieldLabels: { a: "A", b: "B" } }]) {
      expect(badgeDesignStoredBytes(design)).toBeGreaterThanOrEqual(new TextEncoder().encode(jsonbText(design)).length);
    }
  });

  it("needs the event, the design and the version it replaces, and nothing else", () => {
    const input = { organisationSlug: "example", eventId: "evt_1", design: defaults, expectedVersion: 0 };
    expect(saveBadgeDesignSchema.safeParse(input).success).toBe(true);
    expect(saveBadgeDesignSchema.safeParse({ ...input, expectedVersion: -1 }).success).toBe(false);
    expect(saveBadgeDesignSchema.safeParse({ ...input, expectedVersion: 1.5 }).success).toBe(false);
    expect(saveBadgeDesignSchema.safeParse({ ...input, organisationId: "org_1" }).success).toBe(false);
    expect(saveBadgeDesignSchema.safeParse({ ...input, eventId: "" }).success).toBe(false);
  });
});

describe("badge design schema: pre-printed cards and backgrounds", () => {
  const background = "/api/uploads/organisations/clorg123/badge-backgrounds/123e4567-e89b-42d3-a456-426614174000.webp";
  const preprinted = normalizeIdCardPrintSettings({ ...defaults, stock: "preprinted", backgroundImageUrl: background, printOffsetXMm: -2.5, showQr: false, elementAlign: { ...defaults.elementAlign, name: "center" } }, "Open House", "Example Org");

  it("accepts a pre-printed design with a background, alignment and a printer offset", () => {
    expect(badgeDesignSettingsSchema.safeParse(preprinted).success).toBe(true);
    expect(badgeDesignStoredBytes(preprinted)).toBeLessThan(BADGE_DESIGN_MAX_BYTES);
  });

  it("accepts a design from a desk still running the previous page, without the new settings", () => {
    expect(badgeDesignSettingsSchema.safeParse(withoutAddedSettings(defaults)).success).toBe(true);
  });

  it("refuses backgrounds that are not badge-background uploads, and values outside the limits", () => {
    for (const patch of [
      { backgroundImageUrl: "https://example.com/card.png" },
      { backgroundImageUrl: background.replace("badge-backgrounds", "certificate-backgrounds") },
      { backgroundImageUrl: `${background}#x` },
      { stock: "plastic" },
      { printOffsetXMm: 10.5 },
      { printOffsetYMm: -11 },
      { backgroundOpacity: 0.1 },
      { showQr: "yes" },
      { elementAlign: { ...defaults.elementAlign, name: "justify" } },
      { elementAlign: { ...defaults.elementAlign, extra: "left" } },
    ]) {
      expect(badgeDesignSettingsSchema.safeParse({ ...preprinted, ...patch }).success, JSON.stringify(patch)).toBe(false);
    }
  });
});

describe("which design a desk prints with", () => {
  it("compares designs by content, not key order", () => {
    const reordered = Object.fromEntries(Object.entries(custom).reverse()) as typeof custom;
    expect(sameBadgeDesign(custom, reordered)).toBe(true);
    expect(sameBadgeDesign(custom, other)).toBe(false);
  });

  it("uses the browser copy, or the default, while nothing is shared", () => {
    expect(resolveDeskDesign({ local: null, meta: null, shared: null })).toEqual({ settings: null, persist: false, meta: null, replacedLocal: false });
    expect(resolveDeskDesign({ local: custom, meta: null, shared: null })).toMatchObject({ settings: custom, persist: false, replacedLocal: false });
  });

  it("adopts the shared design on a desk with no copy, without a warning", () => {
    expect(resolveDeskDesign({ local: null, meta: null, shared: shared(1) })).toEqual({
      settings: custom, persist: true, meta: { version: 1, dirty: false }, replacedLocal: false,
    });
  });

  it("keeps a copy based on the current shared version, with or without unsaved changes", () => {
    expect(resolveDeskDesign({ local: other, meta: { version: 2, dirty: true }, shared: shared(2) })).toMatchObject({ settings: other, persist: false, replacedLocal: false });
    expect(resolveDeskDesign({ local: custom, meta: { version: 2, dirty: false }, shared: shared(2) })).toMatchObject({ settings: custom, persist: false });
  });

  it("keeps a copy this desk saved after the page loaded (newer than the page's shared version)", () => {
    expect(resolveDeskDesign({ local: other, meta: { version: 3, dirty: false }, shared: shared(2) })).toMatchObject({ settings: other, persist: false });
  });

  it("switches to a newer shared version and warns only when unsaved changes differ from it", () => {
    expect(resolveDeskDesign({ local: other, meta: { version: 1, dirty: true }, shared: shared(2) })).toEqual({
      settings: custom, persist: true, meta: { version: 2, dirty: false }, replacedLocal: true,
    });
    expect(resolveDeskDesign({ local: other, meta: { version: 1, dirty: false }, shared: shared(2) })).toMatchObject({ settings: custom, replacedLocal: false });
    expect(resolveDeskDesign({ local: custom, meta: { version: 1, dirty: true }, shared: shared(2) })).toMatchObject({ settings: custom, replacedLocal: false });
  });

  it("treats a browser design from before sharing as unsaved work when a shared design arrives", () => {
    expect(resolveDeskDesign({ local: other, meta: null, shared: shared(1) })).toMatchObject({ settings: custom, persist: true, replacedLocal: true });
  });

  it("records edits against the shared version they were made on", () => {
    expect(metaAfterEdit(other, null)).toEqual({ version: 0, dirty: true });
    expect(metaAfterEdit(other, shared(4))).toEqual({ version: 4, dirty: true });
    // Undoing back to the shared design is clean again.
    expect(metaAfterEdit(custom, shared(4))).toEqual({ version: 4, dirty: false });
  });

  it("reports whether the desk prints the shared design", () => {
    expect(deskDesignStatus(custom, null)).toBe("local");
    expect(deskDesignStatus(custom, shared(1))).toBe("shared");
    expect(deskDesignStatus(other, shared(1))).toBe("changed");
  });

  it("prefers the newest known shared design", () => {
    expect(newestSharedDesign(null, undefined)).toBeNull();
    expect(newestSharedDesign(shared(2), null)?.version).toBe(2);
    expect(newestSharedDesign(null, shared(3))?.version).toBe(3);
    expect(newestSharedDesign(shared(2), shared(3))?.version).toBe(3);
    expect(newestSharedDesign(shared(4), shared(3))?.version).toBe(4);
  });

  it("offers to share a browser design only when it is worth it and allowed", () => {
    const base = { canSave: true, shared: null, local: custom, defaults, dismissed: false };
    expect(shouldOfferSharedSave(base)).toBe(true);
    expect(shouldOfferSharedSave({ ...base, canSave: false })).toBe(false);
    expect(shouldOfferSharedSave({ ...base, shared: shared(1) })).toBe(false);
    expect(shouldOfferSharedSave({ ...base, dismissed: true })).toBe(false);
    expect(shouldOfferSharedSave({ ...base, local: null })).toBe(false);
    expect(shouldOfferSharedSave({ ...base, local: defaults })).toBe(false);
  });

  it("shows a design another tab on this device saved as shared, not as this tab's change", () => {
    // Tab A saved version 2; tab B's page still carries version 1.
    const adopted = parseStoredSharedDesign(JSON.stringify(shared(2, other)));
    expect(adopted).toEqual({ version: 2, settings: other, updatedAt: "2027-02-01T10:00:00.000Z" });
    const known = newestSharedDesign(shared(1), adopted ? { ...adopted, settings: other } : null);
    const decision = resolveDeskDesign({ local: other, meta: { version: 2, dirty: false }, shared: known });
    expect(decision).toMatchObject({ settings: other, persist: false });
    expect(deskDesignStatus(decision.settings ?? defaults, known)).toBe("shared");
  });

  it("reads only well-formed stored shared designs", () => {
    expect(parseStoredSharedDesign(null)).toBeNull();
    expect(parseStoredSharedDesign("not json")).toBeNull();
    expect(parseStoredSharedDesign("null")).toBeNull();
    expect(parseStoredSharedDesign(JSON.stringify({ version: 0, settings: custom, updatedAt: "x" }))).toBeNull();
    expect(parseStoredSharedDesign(JSON.stringify({ version: 1.5, settings: custom, updatedAt: "x" }))).toBeNull();
    expect(parseStoredSharedDesign(JSON.stringify({ version: 1, settings: null, updatedAt: "x" }))).toBeNull();
    expect(parseStoredSharedDesign(JSON.stringify({ version: 1, settings: custom }))).toBeNull();
  });

  it("reads only well-formed sync records", () => {
    expect(parseSyncMeta(null)).toBeNull();
    expect(parseSyncMeta("not json")).toBeNull();
    expect(parseSyncMeta("[]")).toBeNull();
    expect(parseSyncMeta(JSON.stringify({ version: -1 }))).toBeNull();
    expect(parseSyncMeta(JSON.stringify({ version: 1.5, dirty: true }))).toBeNull();
    expect(parseSyncMeta(JSON.stringify({ version: 2, dirty: "yes" }))).toEqual({ version: 2, dirty: false });
    expect(parseSyncMeta(JSON.stringify({ version: 3, dirty: true }))).toEqual({ version: 3, dirty: true });
  });
});
