import { z } from "@/lib/zod";
import { ID_CARD_BACKGROUND_OPACITY, ID_CARD_GRID_SIZES_MM, ID_CARD_PRINT_OFFSET_LIMIT_MM, ID_CARD_STOCKS, ID_CARD_TEXT_ALIGNS, isBadgeBackgroundUrl } from "@/lib/idCardPrint";

/*
 * The shared badge design's boundary (docs/FEATURES.md, "Badge printing").
 * The browser sends the designer's settings (the same object a design file
 * carries under `settings`); this schema refuses anything that is not that
 * shape within the designer's own limits, and the core then normalises it
 * with `normalizeIdCardPrintSettings` before it is stored. Unknown keys are
 * refused, so nothing else can ride along into the database.
 */

/** Millimetres anywhere on the largest stock the designer allows. */
const mm = z.number().min(0).max(300);

function perElement<T extends z.ZodType>(value: T) {
  return z.object({ header: value, name: value, email: value, details: value, qr: value, footer: value, logo: value }).strict();
}

/*
 * Control characters (C0 and DEL) never come from the designer's one-line
 * inputs, and each one grows six-fold when the design is stored as JSON
 * (`\u001f`), so a design within the length limits below could otherwise
 * outgrow the database's size check.
 */
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
const noControlCharacters = (value: string) => !CONTROL_CHARACTER.test(value);
const text = (max: number) => z.string().max(max).refine(noControlCharacters, "Remove control characters.");

const fieldKey = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .refine(noControlCharacters, "Remove control characters.")
  .refine((key) => !key.startsWith("system:"), "Choose a registration answer.");

const offset = z.number().min(-ID_CARD_PRINT_OFFSET_LIMIT_MM).max(ID_CARD_PRINT_OFFSET_LIMIT_MM);

export const badgeDesignSettingsSchema = z.object({
  /*
   * Added with pre-printed stock and background images. Optional, so a desk
   * still running the previous page can save during a rollout; normalising
   * fills the defaults. The core checks the background belongs to the
   * event's organisation.
   */
  stock: z.enum(ID_CARD_STOCKS).optional(),
  backgroundImageUrl: z.string().max(300).refine(isBadgeBackgroundUrl, "Upload the background image again.").nullable().optional(),
  backgroundOpacity: z.number().min(ID_CARD_BACKGROUND_OPACITY.min).max(ID_CARD_BACKGROUND_OPACITY.max).optional(),
  printOffsetXMm: offset.optional(),
  printOffsetYMm: offset.optional(),
  showHeading: z.boolean().optional(),
  showQr: z.boolean().optional(),
  elementAlign: perElement(z.enum(ID_CARD_TEXT_ALIGNS)).optional(),
  widthMm: z.number().min(40).max(300),
  heightMm: z.number().min(40).max(300),
  // Text may be empty while it is being edited; normalising fills the defaults.
  heading: text(120),
  badgeLabel: text(40),
  showEmail: z.boolean(),
  template: z.enum(["classic", "bold", "minimal"]),
  footerText: text(80),
  showLogo: z.boolean(),
  printFieldKeys: z.array(fieldKey).max(16),
  printFieldLabels: z.record(text(160), text(60)).refine((labels) => Object.keys(labels).length <= 16, "Too many labels."),
  elementPositions: perElement(z.object({ xMm: mm, yMm: mm }).strict()),
  elementSizes: perElement(mm),
  elementBold: perElement(z.boolean()),
  elementTextSizes: perElement(z.number().min(0).max(48)),
  gridSizeMm: z.number().refine((size) => (ID_CARD_GRID_SIZES_MM as readonly number[]).includes(size), "Choose a grid size."),
  showGrid: z.boolean(),
  nameAutoFit: z.boolean(),
  showBadgeLabel: z.boolean(),
  showFooter: z.boolean(),
}).strict();

/**
 * The database's own ceiling on the stored design (the
 * `EventBadgeDesign_design_size` CHECK, in bytes of the JSONB text form).
 */
export const BADGE_DESIGN_MAX_BYTES = 32_768;

/**
 * An upper bound on the bytes PostgreSQL stores for this design. JSONB's
 * text form puts one space after each `:` and `,`; indenting by one space
 * adds at least as much, so this never under-counts.
 */
export function badgeDesignStoredBytes(design: unknown) {
  return new TextEncoder().encode(JSON.stringify(design, null, 1) ?? "").length;
}

export const badgeDesignTargetSchema = z.object({
  organisationSlug: z.string().trim().min(1).max(120),
  eventId: z.string().trim().min(1).max(128),
}).strict();

export const saveBadgeDesignSchema = badgeDesignTargetSchema.extend({
  design: badgeDesignSettingsSchema,
  /** The shared version these changes were made on; 0 when there was none yet. */
  expectedVersion: z.number().int().min(0).max(2_147_483_647),
}).strict();

export type SaveBadgeDesignInput = z.infer<typeof saveBadgeDesignSchema>;
