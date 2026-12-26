import { StatTile } from "@/components/ui/display";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { formatReportDay, type SponsorReport } from "@/lib/sponsorReport";

const number = (value: number) => value.toLocaleString("en");
const plural = (value: number, one: string, many: string) => `${number(value)} ${value === 1 ? one : many}`;

/**
 * The sponsor report's figures (docs/SPONSOR_PORTAL.md, "Report"), shown to
 * organisers in Event page → Sponsors and to the sponsor in its portal once
 * shared. Counts only. `audience` words the notes for who is reading.
 */
export function SponsorReportFigures({ report, sponsorName, audience, countingOff = false }: { report: SponsorReport; sponsorName: string; audience: "organiser" | "sponsor"; countingOff?: boolean }) {
  const you = audience === "sponsor";
  const tableLabel = `${sponsorName}: counts by day`;
  return (
    <div className="flex flex-col gap-4">
      {countingOff ? (
        <p className="text-caption text-ink-muted">Counting page visits is turned off on this Yuyu instance, so section views, website clicks and booth scans aren&apos;t being added.</p>
      ) : null}
      <ul className="grid grid-cols-1 gap-3 sm:grid-cols-3" aria-label="Totals">
        <ReportTile label="Partners section views" value={report.sectionViews} hint="Times the event page's Partners section was seen. Shared by every partner listed there." />
        <ReportTile label="Website clicks" value={report.websiteClicks} hint={you ? "Visits to your website from the event page." : `Visits to ${sponsorName}'s website from the event page.`} />
        <ReportTile label="Booth scans" value={report.boothScans} hint={you ? "Times your booth QR code was opened." : "Times the booth QR code was opened."} />
        <ReportTile
          label="Leads"
          value={report.leads.total}
          hint={`Guests who chose to share: ${plural(report.leads.withName, "name", "names")}, ${plural(report.leads.withEmail, "email address", "email addresses")}.`}
        />
        <ReportTile label="Share link visits" value={report.shareLink.visits} hint={you ? "Visits to the event page through your share kit link." : "Visits to the event page through the sponsor's share kit link."} />
        <ReportTile label="Share link sign-ups" value={report.shareLink.registrations} hint="Registrations made in those visits." />
      </ul>
      {report.days.length > 0 ? (
        <Table label={tableLabel}>
          <caption className="sr-only">{tableLabel}</caption>
          <THead>
            <TR>
              <TH scope="col">Day (UTC)</TH>
              <TH scope="col" className="text-right">Section views</TH>
              <TH scope="col" className="text-right">Website clicks</TH>
              <TH scope="col" className="text-right">Booth scans</TH>
            </TR>
          </THead>
          <TBody>
            {report.days.map((day) => (
              <TR key={day.day}>
                <TD>{formatReportDay(day.day)}</TD>
                <TD className="text-right tabular-nums">{number(day.sectionViews)}</TD>
                <TD className="text-right tabular-nums">{number(day.websiteClicks)}</TD>
                <TD className="text-right tabular-nums">{number(day.boothScans)}</TD>
              </TR>
            ))}
          </TBody>
        </Table>
      ) : (
        <p className="text-body-ui text-ink-secondary">Nothing has been counted by day yet.</p>
      )}
      {report.truncatedDays ? <p className="text-caption text-ink-muted">Only the most recent days are listed; the totals above include every day.</p> : null}
      <p className="text-caption text-ink-muted">
        Counts only: nothing here identifies a visitor or a guest. A click or scan from the same browser counts once in 30 minutes, and visitors who ask not to be tracked aren&apos;t counted.
      </p>
    </div>
  );
}

function ReportTile({ label, value, hint }: { label: string; value: number; hint: string }) {
  return (
    <li>
      <StatTile label={label} value={number(value)} hint={hint} className="h-full" />
    </li>
  );
}
