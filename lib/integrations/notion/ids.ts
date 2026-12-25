/*
 * Notion ids and links (docs/INTEGRATIONS.md, "Notion"). Pure, so the
 * connect form's checks and the adapter share one parser. A Notion id is 32
 * hexadecimal digits, written with or without the dashes of a UUID; Yuyu
 * stores and compares them without dashes, in lower case, and only ever puts
 * a checked id into an API path.
 */

const ID = /^[0-9a-f]{32}$/;

/** The id without dashes, in lower case, or null when it is not a Notion id. */
export function normaliseNotionId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const compact = value.trim().toLowerCase().replace(/-/g, "");
  return ID.test(compact) ? compact : null;
}

/** Hosts Notion serves pages from: notion.so, notion.com and public notion.site pages. */
export function isNotionHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "notion.so" ||
    host.endsWith(".notion.so") ||
    host === "notion.com" ||
    host.endsWith(".notion.com") ||
    host.endsWith(".notion.site")
  );
}

/**
 * The page id in a link the organiser pasted ("Copy link" in Notion), or a
 * bare id. Links must be https and on a Notion host; the id is the 32 hex
 * digits that end the last path segment ("Event-guests-0123…"), or the `p`
 * parameter of a page opened as a preview.
 */
export function parseNotionPageLink(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const value = input.trim();
  if (!value || value.length > 2048) return null;
  const bare = normaliseNotionId(value);
  if (bare) return bare;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || !isNotionHost(url.hostname)) return null;
  const preview = normaliseNotionId(url.searchParams.get("p"));
  if (preview) return preview;
  const segment = url.pathname.split("/").filter(Boolean).pop() ?? "";
  const dashed = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(segment);
  if (dashed) return normaliseNotionId(dashed[1]);
  const match = /([0-9a-f]{32})$/i.exec(segment);
  return match ? match[1]!.toLowerCase() : null;
}

/** A link to show for a database or page: https on a Notion host only, otherwise none. */
export function safeNotionUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && isNotionHost(url.hostname) ? url.toString() : null;
  } catch {
    return null;
  }
}
