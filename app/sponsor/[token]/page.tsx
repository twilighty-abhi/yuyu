import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { loadSponsorPortalView } from "@/lib/core/sponsorPortalPublic";
import { isSponsorPortalTokenShape, formatDueOn, SPONSOR_TIER_LABELS } from "@/lib/sponsorPortal";
import { getRequestOrigin } from "@/lib/publicUrl";
import { safeTimeZone } from "@/lib/timeZone";
import { accentStyle } from "@/lib/theme/accent";
import { formatDayLong, formatTimeRange } from "@/lib/format/datetime";
import { Callout, Card, CardHeader, Chip } from "@/components/ui/display";
import { ShareKitPanel } from "@/components/share-kit/ShareKitPanel";
import { SponsorProfileForm } from "@/components/sponsor-portal/SponsorProfileForm";
import { SponsorDeliverableItem } from "@/components/sponsor-portal/SponsorDeliverableItem";
import { SponsorStaffPasses } from "@/components/sponsor-portal/SponsorStaffPasses";
import { SponsorPortalLeads } from "@/components/sponsor-leads/SponsorPortalLeads";
import { sponsorBoothUrl } from "@/lib/sponsorLeads";
import { SponsorReportFigures } from "@/components/sponsor-report/SponsorReportFigures";

type Props = { params: Promise<{ token: string }> };

// The sponsor portal link is a bearer capability (docs/SPONSOR_PORTAL.md):
// render per request, never cache (proxy.ts sends `private, no-store`), never
// index, and never leak the address through Referer (next.config.ts).
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Sponsor portal",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/**
 * The sponsor portal: one contact's view of their own sponsor on one event.
 * An unknown, replaced, turned-off or closed link is a plain 404.
 */
export default async function SponsorPortalPage({ params }: Props) {
  const { token } = await params;
  const raw = token?.trim() ?? "";
  if (!isSponsorPortalTokenShape(raw)) notFound();
  const origin = await getRequestOrigin();
  const view = await loadSponsorPortalView(raw, origin);
  if (!view) notFound();

  const timeZone = safeTimeZone(view.timezone);
  const start = new Date(view.eventStart);
  const end = new Date(view.eventEnd);
  const when = `${formatDayLong(start, timeZone)} · ${formatTimeRange(start, end, timeZone)}`;
  const closesOn = formatDueOn(view.closesAt.slice(0, 10));
  const done = view.deliverables.filter((item) => item.state === "accepted").length;

  return (
    <div style={accentStyle(view.accentColor)} className="yy-accent-scope mx-auto flex w-full max-w-[720px] flex-col gap-6 py-2 sm:py-6">
      <header className="flex flex-col gap-1.5">
        <p className="text-overline text-ink-muted">{view.organisationName} · Sponsor portal</p>
        <h1 className="text-h1 wrap-anywhere text-ink">{view.sponsor.name} at {view.eventTitle}</h1>
        <p className="text-body-ui text-ink-secondary">{when}</p>
        <p className="text-body-ui text-ink-secondary">
          Hello {view.contactName}. This private page is for {view.sponsor.name}. Keep the link to yourself: anyone with it can make changes for your
          organisation. It works until {closesOn}.
        </p>
      </header>

      <Card as="section" aria-labelledby="portal-profile-title">
        <CardHeader
          title={<span id="portal-profile-title">Your profile on the event page</span>}
          description="Changes you send here are checked by the organisers before they appear on the event page."
          action={<Chip size="sm" tone="outline">{SPONSOR_TIER_LABELS[view.sponsor.tier]}</Chip>}
        />
        {view.sponsor.visibility !== "PUBLISHED" ? (
          <Callout tone="info" className="mb-4">The organisers have not shown your profile on the event page yet.</Callout>
        ) : null}
        {view.lastDecision?.status === "REJECTED" ? (
          <Callout tone="warning" title="The organisers did not accept your last change" className="mb-4">
            {view.lastDecision.note || "They did not leave a note. You can send a new change."}
          </Callout>
        ) : null}
        <SponsorProfileForm
          token={raw}
          live={{ logoUrl: view.sponsor.logoUrl, description: view.sponsor.description, websiteUrl: view.sponsor.websiteUrl ?? "" }}
          pending={view.pending ? { logoUrl: view.pending.logoUrl, description: view.pending.description, websiteUrl: view.pending.websiteUrl ?? "", submittedAt: view.pending.submittedAt } : null}
        />
      </Card>

      <Card as="section" aria-labelledby="portal-deliverables-title">
        <CardHeader
          title={<span id="portal-deliverables-title">What the organisers need from you</span>}
          description={view.deliverables.length > 0 ? `${done} of ${view.deliverables.length} done.` : "The organisers have not asked for anything yet."}
        />
        {view.deliverables.length > 0 ? (
          <ul className="flex flex-col gap-3">
            {view.deliverables.map((item) => (
              <li key={item.id}>
                <SponsorDeliverableItem token={raw} timeZone={timeZone} item={item} />
              </li>
            ))}
          </ul>
        ) : null}
      </Card>

      {view.staff ? (
        <Card as="section" aria-labelledby="portal-staff-title">
          <CardHeader
            title={<span id="portal-staff-title">Staff passes</span>}
            description="Name the people working at your stand. Each gets their own ticket by email, outside the event's guest places."
          />
          <SponsorStaffPasses token={raw} staff={view.staff} sponsorName={view.sponsor.name} />
        </Card>
      ) : null}

      {view.leads ? (
        <Card as="section" aria-labelledby="portal-leads-title">
          <CardHeader
            title={<span id="portal-leads-title">Leads</span>}
            description="Guests who chose to share their details with you, from your booth code or their ticket."
          />
          <SponsorPortalLeads
            token={raw}
            sponsorName={view.sponsor.name}
            boothUrl={view.leads.boothCode ? sponsorBoothUrl(origin, view.leads.boothCode) : null}
            open={view.leads.open}
            total={view.leads.total}
            leads={view.leads.leads}
          />
        </Card>
      ) : null}

      {view.report ? (
        <Card as="section" aria-labelledby="portal-report-title">
          <CardHeader
            title={<span id="portal-report-title">Your report</span>}
            description={
              view.eventEnded
                ? `How guests found ${view.sponsor.name} at ${view.eventTitle}.`
                : `How guests are finding ${view.sponsor.name} so far. The numbers keep growing until the event ends.`
            }
          />
          <SponsorReportFigures report={view.report} sponsorName={view.sponsor.name} audience="sponsor" />
        </Card>
      ) : null}

      <Card as="section" aria-labelledby="portal-share-title">
        <CardHeader
          title={<span id="portal-share-title">Share kit</span>}
          description={view.shareKit ? "A ready-made image, post and link to tell people you are supporting the event." : "Your share kit appears here once the organisers publish your profile and turn on share kits."}
        />
        {view.shareKit ? <ShareKitPanel imagePath={view.shareKit.imagePath} imageAlt={`Proud partner of ${view.eventTitle}: ${view.sponsor.name}`} postText={view.shareKit.postText} link={view.shareKit.link} /> : null}
      </Card>
    </div>
  );
}
