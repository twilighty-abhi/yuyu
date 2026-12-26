import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { headers } from "next/headers";
import { after } from "next/server";
import { auth } from "@/lib/auth";
import { boothStateForUser, loadBoothView } from "@/lib/core/sponsorLeads";
import { isSponsorBoothCodeShape, sponsorBoothPath } from "@/lib/sponsorLeads";
import { SPONSOR_TIER_LABELS } from "@/lib/sponsorPortal";
import { safeTimeZone } from "@/lib/timeZone";
import { accentStyle } from "@/lib/theme/accent";
import { formatDayLong, formatTimeRange } from "@/lib/format/datetime";
import { Callout, Card, Chip, OrgLogo } from "@/components/ui/display";
import { BoothSharePanel } from "@/components/sponsor-leads/BoothSharePanel";
import { recordSponsorBoothScan } from "@/lib/sponsorStats";

type Props = { params: Promise<{ code: string }> };

// The booth page (docs/SPONSOR_PORTAL.md, "Leads"): reached by scanning a
// sponsor's booth QR. Rendered per request (it shows the signed-in guest's
// own details), never indexed, never cached (proxy.ts) and never leaking the
// code through Referer (next.config.ts).
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Share your details",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/**
 * "Share your name and email with *Sponsor*?" The guest chooses what to share
 * and confirms; nothing is shared by opening the page. An unknown or retired
 * code, a sponsor with lead capture off or an event that isn't live is a
 * plain 404.
 */
export default async function SponsorBoothPage({ params }: Props) {
  const { code } = await params;
  const raw = code?.trim() ?? "";
  if (!isSponsorBoothCodeShape(raw)) notFound();
  const view = await loadBoothView(raw);
  if (!view) notFound();
  // A booth scan for the sponsor report (docs/SPONSOR_PORTAL.md, "Report"):
  // counted after the page is sent, once per browser in 30 minutes, as a number only.
  const requestHeaders = new Headers(await headers());
  const sponsorId = view.sponsor.id;
  after(() => recordSponsorBoothScan(sponsorId, requestHeaders));

  const session = await auth();
  const userId = session?.user?.id ?? null;
  const account = userId ? await boothStateForUser(userId, view) : null;
  const timeZone = safeTimeZone(view.event.timezone);
  const start = new Date(view.event.start);
  const end = new Date(view.event.end);
  const eventHref = `/${encodeURIComponent(view.event.orgSlug)}/${encodeURIComponent(view.event.slug)}`;

  return (
    <div style={accentStyle(view.event.accentColor)} className="yy-accent-scope mx-auto flex w-full max-w-[480px] flex-col gap-5 py-2 sm:py-6">
      <header className="flex flex-col gap-1.5">
        <p className="text-overline text-ink-muted">
          <Link href={eventHref} className="hover:text-ink">
            {view.event.title}
          </Link>{" "}
          · {formatDayLong(start, timeZone)} · {formatTimeRange(start, end, timeZone)}
        </p>
        <div className="flex items-center gap-3">
          <OrgLogo name={view.sponsor.name} src={view.sponsor.logoUrl} size="lg" />
          <div className="flex min-w-0 flex-col gap-1">
            <h1 className="text-h1 wrap-anywhere text-ink">Share your details with {view.sponsor.name}?</h1>
            <Chip size="sm" tone="outline">
              {SPONSOR_TIER_LABELS[view.sponsor.tier]}
            </Chip>
          </div>
        </div>
        <p className="text-body-ui text-ink-secondary">
          {view.sponsor.name} is a sponsor of {view.event.title}, organised by {view.event.orgName}. You choose what to share; nothing is sent until you confirm.
        </p>
      </header>

      <Card as="section" aria-label={`Share with ${view.sponsor.name}`}>
        {!view.open ? (
          <Callout tone="info" className="mb-4">
            Sharing with this event&apos;s sponsors has closed.
          </Callout>
        ) : null}
        <BoothSharePanel
          boothCode={raw}
          sponsorName={view.sponsor.name}
          organiserName={view.event.orgName}
          orgSlug={view.event.orgSlug}
          eventSlug={view.event.slug}
          open={view.open}
          signedIn={Boolean(userId)}
          account={account}
          signInHref={`/login?callbackUrl=${encodeURIComponent(sponsorBoothPath(raw))}`}
        />
      </Card>
    </div>
  );
}
