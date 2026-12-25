import { z } from "@/lib/zod";
import { ID_CARD_GRID_SIZES_MM } from "@/lib/idCardPrint";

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

const fieldKey = z.string().trim().min(1).max(160).refine((key) => !key.startsWith("system:"), "Choose a registration answer.");

export const badgeDesignSettingsSchema = z.object({
  widthMm: z.number().min(40).max(300),
  heightMm: z.number().min(40).max(300),
  // Text may be empty while it is being edited; normalising fills the defaults.
  heading: z.string().max(120),
  badgeLabel: z.string().max(40),
  showEmail: z.boolean(),
  template: z.enum(["classic", "bold", "minimal"]),
  footerText: z.string().max(80),
  showLogo: z.boolean(),
  printFieldKeys: z.array(fieldKey).max(16),
  printFieldLabels: z.record(z.string().max(160), z.string().max(60)).refine((labels) => Object.keys(labels).length <= 16, "Too many labels."),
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

export const saveBadgeDesignSchema = z.object({
  organisationSlug: z.string().trim().min(1).max(120),
  eventId: z.string().trim().min(1).max(128),
  design: badgeDesignSettingsSchema,
  /** The shared version these changes were made on; 0 when there was none yet. */
  expectedVersion: z.number().int().min(0).max(2_147_483_647),
}).strict();

export type SaveBadgeDesignInput = z.infer<typeof saveBadgeDesignSchema>;
