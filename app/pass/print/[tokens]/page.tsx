import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getPrintPasses } from "@/lib/core/groupPasses";
import { parsePassPrintTokens } from "@/lib/passPaths";
import { formatDayTime } from "@/lib/format/datetime";
import { TicketQrPanel } from "@/components/ticket/TicketQrPanel";
import { PrintPassesButton } from "@/components/group-passes/PrintPassesButton";

type Props = { params: Promise<{ tokens: string }> };

export const dynamic = "force-dynamic";

/** The link carries pass view tokens: never index, cache or leak it through the referrer. */
export const metadata: Metadata = {
  title: "Print passes",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/**
 * Every pass of one booking on one printable page (docs/EVENT_GROUPS.md,
 * "Print all passes"), one pass per printed page. The link is built from the
 * passes' read-only view tokens, so it shows only what the printed passes
 * show and can't change the booking.
 */
export default async function PrintPassesPage({ params }: Props) {
  const { tokens } = await params;
  const passes = await getPrintPasses(parsePassPrintTokens(tokens));
  if (!passes) notFound();
  const group = passes[0]!.group;

  return (
    <main id="main-content" tabIndex={-1} className="mx-auto flex w-full max-w-[640px] flex-col gap-6 px-4 py-8 wrap-anywhere focus:outline-none print:p-0">
      <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
        <div>
          <h1 className="text-display-m text-ink">Print passes</h1>
          <p className="text-body-ui text-ink-muted">
            {passes.length === 1 ? "1 pass" : `${passes.length} passes`} for {group.title}. Each prints on its own page.
          </p>
        </div>
        <PrintPassesButton />
      </div>
      {passes.map((pass, index) => (
        <article
          key={index}
          aria-label={`Pass for ${pass.name}`}
          className={`break-inside-avoid overflow-hidden rounded-xl border border-line bg-canvas print:rounded-none print:border-0${index > 0 ? " print:break-before-page" : ""}`}
        >
          <div className="flex flex-col gap-1 border-b border-line px-6 pb-4 pt-6">
            <p className="text-label text-ink-muted">{pass.group.organisationName}</p>
            <h2 className="text-display-m wrap-anywhere text-ink">{pass.name}</h2>
            <p className="text-body-ui text-ink-secondary">{pass.group.title}</p>
          </div>
          <TicketQrPanel token={pass.scanCode} caption="Show this code at each event. It checks this person in to that event only." />
          {pass.events.length > 0 ? (
            <ul className="flex flex-col gap-1 px-6 pb-6 text-body-ui text-ink">
              {pass.events.map((event) => (
                <li key={event.eventId}>
                  <span className="font-semibold">{event.title}</span>
                  <span className="text-ink-muted"> · {formatDayTime(event.startDateTime, event.timezone)}{event.status === "WAITLISTED" ? " · Waitlisted" : ""}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="px-6 pb-6 text-body-ui text-ink-muted">Not registered for any events.</p>
          )}
        </article>
      ))}
    </main>
  );
}
