import "server-only";

import { cache } from "react";
import { EventStatus } from "@prisma/client";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { prisma } from "@/lib/db";
import { groupPagePath } from "@/lib/passPaths";
import { isShortCodeShape } from "@/lib/shortLink";

/** Where a live short code points: an event page or an event group page. */
export type ShortLinkTarget =
  | { kind: "event"; orgSlug: string; eventSlug: string }
  | { kind: "group"; orgSlug: string; groupSlug: string };

/**
 * What a short code points at, or null when the code is malformed, unknown,
 * or points at a page that is not publicly live.
 *
 * Only the public status rules are mirrored here, so a short code never
 * reveals the slug of something hidden:
 * - an event must be published with a released website, as
 *   `resolvePublicEventAccess` requires for anonymous visitors (a draft,
 *   hidden, cancelled, or unreleased event is null);
 * - an event group must be published, as `loadPublicGroup` requires (an
 *   unpublished group is null even though its owners can preview it).
 * Audience rules (invite-only, approval) are deliberately left to the
 * destination page, which enforces its own access.
 *
 * The server actions never give a group a code an event already uses, or the
 * reverse, so at most one of the two lookups can match.
 */
export async function resolveShortLinkTarget(code: string): Promise<ShortLinkTarget | null> {
  if (!isShortCodeShape(code)) return null;
  const event = await prisma.event.findUnique({
    where: { shortCode: code },
    select: {
      slug: true,
      status: true,
      organisation: { select: { slug: true } },
      page: { select: { isPublished: true } },
    },
  });
  if (event) {
    if (event.status !== EventStatus.PUBLISHED || event.page?.isPublished !== true) return null;
    return { kind: "event", orgSlug: event.organisation.slug, eventSlug: event.slug };
  }
  const group = await prisma.eventGroup.findUnique({
    where: { shortCode: code },
    select: { slug: true, isPublished: true, organisation: { select: { slug: true } } },
  });
  if (!group || !group.isPublished) return null;
  return { kind: "group", orgSlug: group.organisation.slug, groupSlug: group.slug };
}

/** The canonical public path for a short code (event or event group page), or null as above. */
export async function resolveShortCode(code: string): Promise<string | null> {
  const target = await resolveShortLinkTarget(code);
  if (!target) return null;
  return target.kind === "event" ? `/${target.orgSlug}/${target.eventSlug}` : groupPagePath(target.orgSlug, target.groupSlug);
}

/**
 * Per-request short-link lookup for a root path segment that matched no
 * organisation. Rate limited by client IP before touching the database; a
 * limited request resolves to null so it is indistinguishable from an unknown
 * code. Memoised per request so the layout and page share one limiter hit.
 */
export const resolveShortLinkSegment = cache(async (segment: string): Promise<string | null> => {
  if (!isShortCodeShape(segment)) return null;
  if (await isActionRateLimited("shortLink")) return null;
  return resolveShortCode(segment);
});
