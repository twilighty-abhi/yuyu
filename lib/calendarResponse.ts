import "server-only";
import crypto from "node:crypto";
import { createCalendarDocument } from "@/lib/calendarInvite";
import type { LoadedCalendar } from "@/lib/calendarFeeds";

/*
 * HTTP answers for the calendar feeds and .ics downloads (docs/ROUTES.md,
 * "Calendar feeds"). The body is deterministic for the same data (no
 * generation time in it), so the strong ETag only changes when an entry does
 * and calendar apps that revalidate get a 304.
 */

/** Public feeds: shared caches may keep them briefly, so an unpublished event drops out within minutes. */
export const PUBLIC_FEED_CACHE_CONTROL = "public, max-age=900, stale-while-revalidate=300";
/** Personal feeds and ticket downloads are bearer-capability answers: never stored. */
export const PRIVATE_FEED_CACHE_CONTROL = "private, no-store, max-age=0";

/** The same empty 404 for every refusal: unknown, hidden, unreleased, invite-only, malformed, replaced or turned off. */
export function calendarNotFound() {
  return new Response(null, { status: 404, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}

export function calendarEtag(body: string) {
  return `"${crypto.createHash("sha256").update(body, "utf8").digest("base64url").slice(0, 32)}"`;
}

/** RFC 9110 weak comparison for If-None-Match: `*`, or any listed tag equal once a `W/` prefix is dropped. */
export function etagMatches(ifNoneMatch: string | null, etag: string) {
  if (!ifNoneMatch) return false;
  const bare = etag.replace(/^W\//, "");
  return ifNoneMatch.split(",").some((candidate) => {
    const tag = candidate.trim();
    return tag === "*" || tag.replace(/^W\//, "") === bare;
  });
}

export function calendarResponse(request: Request, calendar: LoadedCalendar, disposition: "inline" | "attachment") {
  const body = createCalendarDocument(calendar.document);
  const etag = calendarEtag(body);
  const headers: Record<string, string> = {
    "Cache-Control": calendar.audience === "public" ? PUBLIC_FEED_CACHE_CONTROL : PRIVATE_FEED_CACHE_CONTROL,
    ETag: etag,
    "X-Content-Type-Options": "nosniff",
    // Feeds are data, not pages: keep them out of search results.
    "X-Robots-Tag": "noindex, nofollow",
  };
  if (calendar.audience === "private") headers["Referrer-Policy"] = "no-referrer";
  if (etagMatches(request.headers.get("if-none-match"), etag)) return new Response(null, { status: 304, headers });
  return new Response(body, {
    status: 200,
    headers: {
      ...headers,
      "Content-Type": "text/calendar; charset=utf-8",
      "Content-Disposition": `${disposition}; filename="${calendar.filename}"`,
    },
  });
}
