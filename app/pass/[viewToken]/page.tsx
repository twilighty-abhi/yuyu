import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Link from "next/link";
import { ArrowLeft, Check } from "lucide-react";
import { getPassView, type PassEventView } from "@/lib/core/groupPasses";
import { groupPagePath } from "@/lib/passTokens";
import { accentStyle } from "@/lib/theme/accent";
import { formatDayLong, formatTime, formatTimeRange } from "@/lib/format/datetime";
import { TicketQrPanel } from "@/components/ticket/TicketQrPanel";
import { Callout, Chip, type ChipTone } from "@/components/ui/display";
import { WalletPassButtons } from "@/components/ticket/WalletPassButtons";
import { getWalletAvailability } from "@/lib/wallet/settings";
import { groupPassWalletContent } from "@/lib/wallet/source";

type Props = {
  params: Promise<{ viewToken: string }>;
  searchParams: Promise<{ welcome?: string }>;
};

export const dynamic = "force-dynamic";

/** The token is a capability: never index, cache or leak it through the referrer. */
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { viewToken } = await params;
  const pass = await getPassView(viewToken);
  return {
    title: pass ? `Pass · ${pass.group.title}` : "Your pass",
    robots: { index: false, follow: false },
    referrer: "no-referrer",
  };
}

function statusOf(event: PassEventView): { label: string; tone: ChipTone } {
  if (event.checkedInAt) return { label: `Checked in at ${formatTime(event.checkedInAt, event.timezone)}`, tone: "success" };
  if (event.status === "CONFIRMED") return { label: "Confirmed", tone: "success" };
  if (event.status === "WAITLISTED") return { label: "Waitlisted", tone: "warning" };
  if (event.status === "PENDING_APPROVAL") return { label: "Waiting for approval", tone: "neutral" };
  return { label: "Not confirmed", tone: "danger" };
}

/**
 * One person's event-group pass (docs/EVENT_GROUPS.md): name, one QR for
 * every event in the group, and each event with its own status. Read-only:
 * no manage link, no email address. The QR stays visible after check-in,
 * because the same code is used at the group's other events.
 */
export default async function PassPage({ params, searchParams }: Props) {
  const { viewToken } = await params;
  const { welcome } = await searchParams;
  const pass = await getPassView(viewToken);
  if (!pass) notFound();
  const waitlisted = pass.events.filter((event) => event.status === "WAITLISTED" && !event.checkedInAt);
  // Wallet passes (docs/WALLET_PASSES.md): only with a confirmed place at an event that isn't cancelled.
  const availability = await getWalletAvailability();
  const walletReady = (availability.apple || availability.google) && (await groupPassWalletContent(viewToken)) !== null;

  return (
    <div style={accentStyle(pass.group.accentColor)} className="yy-accent-scope mx-auto flex w-full max-w-[440px] flex-col gap-4 py-2 sm:py-6">
      <Link href={groupPagePath(pass.group.organisationSlug, pass.group.slug)} className="inline-flex min-h-10 items-center gap-1.5 self-start text-[15px] font-semibold text-ink-secondary hover:text-ink">
        <ArrowLeft aria-hidden className="size-4" />
        {pass.group.title}
      </Link>

      {welcome === "1" ? (
        <Callout tone="success" role="status" title="You're registered">
          We&apos;ve emailed this pass and a link to change your booking. Save this page or the email: you&apos;ll show this QR code at each event.
          {waitlisted.length > 0 ? ` You're on the waitlist for ${waitlisted.map((event) => `“${event.title}”`).join(", ")}; we'll email you if a place opens.` : ""}
        </Callout>
      ) : null}

      <article className="overflow-hidden rounded-xl border border-line bg-canvas shadow-raised">
        <div className="flex flex-col gap-1 border-b border-line px-6 pb-4 pt-6">
          <p className="text-label text-ink-muted">{pass.group.organisationName}</p>
          <h1 className="text-display-m wrap-anywhere text-ink">{pass.name}</h1>
          <p className="text-body-ui text-ink-secondary">{pass.group.title}</p>
        </div>
        <TicketQrPanel token={pass.scanCode} caption="Show this code at each of your events. It checks you in to that event only." />
      </article>

      {walletReady ? <WalletPassButtons basePath={`/api/pass/${encodeURIComponent(viewToken)}`} availability={availability} label={`${pass.name}'s pass`} /> : null}

      <section aria-labelledby="pass-events-title" className="flex flex-col gap-2.5">
        <h2 id="pass-events-title" className="text-h4 text-ink">Your events</h2>
        {pass.events.length === 0 ? (
          <p className="text-body-ui text-ink-muted">This pass isn&apos;t registered for any events.</p>
        ) : (
          <ul className="flex flex-col gap-2.5">
            {pass.events.map((event) => {
              const status = statusOf(event);
              return (
                <li key={event.eventId} className="flex flex-col gap-1 rounded-lg border border-line bg-canvas p-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <Chip size="sm" tone={event.role === "MAIN_ENTRY" ? "accent" : "neutral"}>{event.role === "MAIN_ENTRY" ? "Main entry" : "Activity"}</Chip>
                    <Chip size="sm" tone={status.tone} icon={event.checkedInAt ? <Check /> : undefined}>{status.label}</Chip>
                  </div>
                  <p className="font-semibold text-ink">{event.title}</p>
                  <p className="text-caption text-ink-muted">
                    {formatDayLong(event.startDateTime, event.timezone)}, {formatTimeRange(event.startDateTime, event.endDateTime, event.timezone, { withZone: true })}
                    {event.location ? ` · ${event.location}` : ""}
                  </p>
                </li>
              );
            })}
          </ul>
        )}
      </section>
      <p className="text-caption text-ink-muted">Keep this page private: anyone with its link can see your pass and QR code.</p>
    </div>
  );
}
