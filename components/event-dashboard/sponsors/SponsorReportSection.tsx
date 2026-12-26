"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ChevronDown, ChevronUp } from "lucide-react";
import { setSponsorReportShared } from "@/app/actions/sponsor-report";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button } from "@/components/ui/button";
import { SwitchRow } from "@/components/ui/choice";
import { SponsorReportFigures } from "@/components/sponsor-report/SponsorReportFigures";
import type { SponsorPortalRow } from "@/lib/eventDashboard/sponsorPortal";

/**
 * Event page · Sponsors → one sponsor's report (docs/SPONSOR_PORTAL.md,
 * "Report"): section views, website clicks, booth scans, leads and share link
 * visits, counts only. Organisers always see it here; **Show this report in
 * the sponsor's portal** (off by default) shares the same figures with the
 * sponsor. The switch calls a Server Action that re-checks MANAGE_SPONSORS.
 */
export function SponsorReportSection({ organisationSlug, eventId, sponsor, countingOff }: { organisationSlug: string; eventId: string; sponsor: SponsorPortalRow; countingOff: boolean }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [open, setOpen] = useState(false);
  const panelId = `sponsor-${sponsor.id}-report`;
  const { report } = sponsor;

  function toggle(shared: boolean) {
    startTransition(async () => {
      const result = await setSponsorReportShared({ organisationSlug, eventId, sponsorId: sponsor.id, shared });
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      showToast(shared ? "Report shown in the sponsor's portal" : "Report hidden from the sponsor's portal", "success");
      router.refresh();
    });
  }

  return (
    <section aria-label="Report" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-label text-ink">Report</h4>
        <Button
          type="button"
          size="sm"
          variant="quiet"
          aria-expanded={open}
          aria-controls={panelId}
          endIcon={open ? <ChevronUp /> : <ChevronDown />}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? "Hide report" : "Show report"}
        </Button>
      </div>
      <p className="text-body-ui text-ink-secondary">
        {report.websiteClicks.toLocaleString("en")} website {report.websiteClicks === 1 ? "click" : "clicks"} · {report.boothScans.toLocaleString("en")} booth {report.boothScans === 1 ? "scan" : "scans"} ·{" "}
        {report.leads.total.toLocaleString("en")} {report.leads.total === 1 ? "lead" : "leads"}
      </p>
      {open ? (
        <div id={panelId}>
          <SponsorReportFigures report={report} sponsorName={sponsor.name} audience="organiser" countingOff={countingOff} />
        </div>
      ) : null}
      <SwitchRow
        label="Show this report in the sponsor's portal"
        description="The sponsor's contacts see these counts on their portal page. Nothing in the report identifies a guest."
        checked={sponsor.reportShared}
        disabled={pending}
        onCheckedChange={toggle}
      />
    </section>
  );
}
