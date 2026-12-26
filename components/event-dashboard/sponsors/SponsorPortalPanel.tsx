import Link from "next/link";
import type { EventDashboardContext } from "@/lib/eventDashboard/context";
import { loadSponsorPortalData } from "@/lib/eventDashboard/sponsorPortal";
import { shareKitAvailability } from "@/lib/shareKitData";
import { getRequestOrigin } from "@/lib/publicUrl";
import { isPageAnalyticsEnabled } from "@/lib/pageAnalytics/record";
import { todayKeyIn } from "@/lib/sponsorPortal";
import { safeTimeZone } from "@/lib/timeZone";
import { Callout, EmptyState } from "@/components/ui/display";
import { NoPermission } from "../panels/shared";
import { SponsorDeliverablesCard } from "./SponsorDeliverablesCard";
import { SponsorPortalCard } from "./SponsorPortalCard";

/**
 * Event page · Sponsors (docs/SPONSOR_PORTAL.md): the sponsor portal for
 * organisers with MANAGE_SPONSORS (owners and admins hold it through their
 * role). Sponsors themselves are added in Page & programme.
 */
export async function SponsorPortalPanel({ ctx }: { ctx: EventDashboardContext }) {
  const { event, organisation, permissions, now } = ctx;
  if (!permissions.canManageSponsors) {
    return <NoPermission>You do not have permission to manage sponsors for this event. Ask an organisation admin for the Sponsors permission.</NoPermission>;
  }
  const [data, countingOn] = await Promise.all([loadSponsorPortalData(event.id, await getRequestOrigin()), isPageAnalyticsEnabled()]);
  const availability = shareKitAvailability({ status: event.status, privacyType: event.privacyType, page: event.page });
  const kitReason = (visibility: string) => (!availability.available ? availability.reason : visibility !== "PUBLISHED" ? "Show this sponsor on the event page first." : null);
  const todayKey = todayKeyIn(safeTimeZone(event.timezone), now);
  return (
    <div className="flex flex-col gap-5">
      <Callout tone="info" title="Sponsor portal">
        Invite people at each sponsor to a private portal where they update their logo, description and website (you approve each change before it
        appears), send the items on your checklist and, when you give them staff passes, name their booth staff. Turn on lead capture to give a sponsor a
        booth QR code that guests scan to share their details with it, if they choose. Each sponsor&apos;s report counts section views, website clicks,
        booth scans and leads; you choose whether the sponsor sees it.{" "}
        <Link href="/help/event-page/sponsor-portal" className="font-semibold underline underline-offset-4">
          How the sponsor portal works
        </Link>
      </Callout>
      <SponsorDeliverablesCard organisationSlug={organisation.slug} eventId={event.id} deliverables={data.deliverables} />
      {data.sponsors.length === 0 ? (
        <EmptyState title="No sponsors yet">Add sponsors in Page &amp; programme, then come back here to invite their contacts.</EmptyState>
      ) : (
        data.sponsors.map((sponsor) => (
          <SponsorPortalCard
            key={sponsor.id}
            organisationSlug={organisation.slug}
            eventId={event.id}
            sponsor={sponsor}
            deliverables={data.deliverables}
            todayKey={todayKey}
            shareKitUnavailable={kitReason(sponsor.visibility)}
            countingOff={!countingOn}
          />
        ))
      )}
    </div>
  );
}
