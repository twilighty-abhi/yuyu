import "server-only";

import { ContentVisibility, EventPageSectionType, EventStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { resolvePublicEventAccessForUser } from "@/lib/publicEventAccess";
import { safeHttpUrl } from "@/lib/safeHttpUrl";
import { isSponsorOutId } from "@/lib/sponsorReport";

/*
 * Where `/out/sponsor/{id}` sends a visitor (docs/SPONSOR_PORTAL.md,
 * "Report"): the sponsor's website, exactly when the public event page would
 * show that sponsor's link to this visitor. The event must be live (published
 * with its website released) and visible to the viewer (an invite-only event
 * needs an invited, signed-in viewer, as its page does), its Partners section
 * not turned off (no saved section row means on, as on the page), the
 * sponsor published, and its website an http(s) address. Anything else is
 * null, which the route answers with one plain 404, so the redirect never
 * reveals a hidden sponsor, a draft event or an unreleased page.
 */

export type SponsorOutTarget = { sponsorId: string; url: string; countable: boolean };

export async function resolveSponsorOutTarget(rawId: unknown, viewerUserId: string | null): Promise<SponsorOutTarget | null> {
  if (!isSponsorOutId(rawId)) return null;
  const sponsor = await prisma.eventSponsor.findUnique({
    where: { id: rawId },
    select: {
      id: true,
      websiteUrl: true,
      visibility: true,
      event: {
        select: {
          id: true,
          organisationId: true,
          status: true,
          privacyType: true,
          page: { select: { isPublished: true, sections: { where: { type: EventPageSectionType.SPONSORS }, select: { isVisible: true } } } },
        },
      },
    },
  });
  if (!sponsor || sponsor.visibility !== ContentVisibility.PUBLISHED) return null;
  const url = safeHttpUrl(sponsor.websiteUrl);
  if (!url) return null;
  const { event } = sponsor;
  // Live only: an organiser's preview links straight to the website, never through here.
  if (event.status !== EventStatus.PUBLISHED || event.page?.isPublished !== true) return null;
  // The page's own rule (normalizeSections): the Partners section shows unless
  // a saved row turns it off. Events whose sections were never saved have no row.
  const sponsorsSection = event.page.sections[0];
  if (sponsorsSection && !sponsorsSection.isVisible) return null;
  const access = await resolvePublicEventAccessForUser(viewerUserId, {
    organisationId: event.organisationId,
    eventId: event.id,
    status: event.status,
    privacyType: event.privacyType,
    websiteReleased: true,
  });
  if (!access.allowed) return null;
  // Organisers who can edit the page are not counted, as with page visits.
  return { sponsorId: sponsor.id, url, countable: !access.preview };
}
