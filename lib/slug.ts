const slugRegex = /[^a-z0-9]+/g;

export function slugifyTitle(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(slugRegex, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "event";
}

export function withSlugSuffix(base: string, suffix: number): string {
  return suffix === 0 ? base : `${base}-${suffix}`;
}

/**
 * Event slugs that would be shadowed by fixed routes under /{orgSlug}/:
 * /{org}/i/{instanceId} (series occurrences) and /{org}/g/{groupSlug}
 * (event groups, docs/EVENT_GROUPS.md). A generated slug equal to one of
 * these gets a numeric suffix instead.
 */
export const RESERVED_EVENT_SLUGS: ReadonlySet<string> = new Set(["g", "i"]);

export function isReservedEventSlug(slug: string): boolean {
  return RESERVED_EVENT_SLUGS.has(slug);
}
