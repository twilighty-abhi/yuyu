/**
 * Client-safe helpers for event-group pass secrets (docs/EVENT_GROUPS.md):
 * shape checks before any lookup, and the paths built from them. No crypto
 * and no server imports, so client components and the offline check-in
 * client can use them. Generating and hashing secrets stays in the
 * server-only lib/passTokens.ts.
 */
export const SCAN_CODE_PREFIX = "yyp_";

/** Shape checks before any lookup, so malformed values never reach the database. */
export function isScanCodeShape(value: unknown): value is string {
  return typeof value === "string" && /^yyp_[A-Za-z0-9_-]{26,40}$/.test(value);
}

export function isPassTokenShape(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{40,64}$/.test(value);
}

export function passViewPath(viewToken: string): string {
  return `/pass/${encodeURIComponent(viewToken)}`;
}

export function passManagePath(rawManageToken: string): string {
  return `/pass/manage/${encodeURIComponent(rawManageToken)}`;
}

export function groupPagePath(orgSlug: string, groupSlug: string): string {
  return `/${encodeURIComponent(orgSlug)}/g/${encodeURIComponent(groupSlug)}`;
}

/**
 * The page that prints several passes of one booking together. Built from the
 * passes' read-only view tokens (joined by "."), never the manage token, so a
 * printed sheet or its link can't change the booking.
 */
export function passPrintPath(viewTokens: readonly string[]): string {
  return `/pass/print/${viewTokens.map(encodeURIComponent).join(".")}`;
}

export function parsePassPrintTokens(segment: string): string[] {
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    return [];
  }
  return decoded.split(".").filter(Boolean);
}
