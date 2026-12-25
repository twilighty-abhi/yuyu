import "server-only";

import { EventStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { listedEventAudienceWhere } from "@/lib/eventVisibility";
import { richTextToPlainText, sanitizeRichText } from "@/lib/richText";
import { STRUCTURED_SUB_EVENTS_MAX, type StructuredGroupEvent } from "@/lib/structuredData";

/*
 * Database and rich-text helpers for structured data (lib/structuredData.ts).
 * The builders themselves stay pure; these load only public fields.
 */

/** Plain text from organiser rich text, with the entities sanitize-html leaves decoded. */
export function richTextSummarySource(html: string): string {
  return richTextToPlainText(sanitizeRichText(html))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/**
 * The group's events that may appear as `subEvent`s: only events the public
 * group page already lists (`shownEventIds`), and of those only the ones a
 * search engine may index on their own (published, released, listed
 * audience), so a hidden-link event's address is never put in structured data.
 */
export async function loadIndexableGroupEvents(organisationId: string, groupId: string, shownEventIds: readonly string[]): Promise<StructuredGroupEvent[]> {
  if (shownEventIds.length === 0) return [];
  const events = await prisma.event.findMany({
    where: {
      id: { in: [...shownEventIds] },
      organisationId,
      eventGroupId: groupId,
      status: EventStatus.PUBLISHED,
      page: { is: { isPublished: true } },
      AND: [listedEventAudienceWhere],
    },
    select: { title: true, slug: true, startDateTime: true, endDateTime: true, timezone: true, isOnline: true, location: true },
    orderBy: [{ startDateTime: "asc" }, { id: "asc" }],
    take: STRUCTURED_SUB_EVENTS_MAX,
  });
  return events.map((event) => ({
    title: event.title,
    slug: event.slug,
    start: event.startDateTime,
    end: event.endDateTime,
    timezone: event.timezone,
    isOnline: event.isOnline,
    location: event.location,
  }));
}
