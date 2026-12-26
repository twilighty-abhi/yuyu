"use client";

import { useTransition } from "react";
import { FileDown } from "lucide-react";
import { exportSponsorLeads } from "@/app/actions/sponsor-leads";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";
import { BoothQrCode } from "./BoothQrCode";

type Lead = { id: string; name: string | null; email: string | null; sharedAt: string };

function sharedOn(iso: string) {
  return new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/**
 * Portal → Leads (docs/SPONSOR_PORTAL.md, "Leads"): the booth QR to print,
 * and the guests who chose to share with this sponsor, with only the fields
 * each chose. The download is a Server Action that re-checks the portal link.
 */
export function SponsorPortalLeads({ token, sponsorName, boothUrl, open, total, leads }: { token: string; sponsorName: string; boothUrl: string | null; open: boolean; total: number; leads: Lead[] }) {
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();

  function download() {
    startTransition(async () => {
      const result = await exportSponsorLeads({ token });
      if (!result.ok || !result.data) {
        showToast(result.ok ? "Could not download your leads." : result.error, "error");
        return;
      }
      const href = URL.createObjectURL(new Blob(["﻿", result.data.csv], { type: "text/csv;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = href;
      link.download = result.data.filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(href);
    });
  }

  return (
    <div className="flex flex-col gap-4">
      {boothUrl ? (
        <div className="flex flex-col gap-2">
          <p className="text-body-ui text-ink-secondary">
            Print this code at your stand. Guests who scan it choose whether to share their name, their email or both with {sponsorName}. Nobody is added unless
            they confirm, and staff never scan guests&apos; tickets.
          </p>
          <BoothQrCode url={boothUrl} sponsorName={sponsorName} />
        </div>
      ) : (
        <Callout tone="info">The organisers have turned lead capture off. Guests who already shared stay listed until they withdraw.</Callout>
      )}
      {boothUrl && !open ? <Callout tone="info">Sharing has closed for this event. Your list stays here while this portal link works.</Callout> : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-label text-ink" role="status">
          {total === 0 ? "Nobody has shared their details yet." : `${total.toLocaleString("en")} ${total === 1 ? "guest has" : "guests have"} shared their details.`}
        </p>
        {total > 0 ? (
          <Button type="button" size="sm" variant="secondary" startIcon={<FileDown />} loading={pending} onClick={download}>
            Download CSV
          </Button>
        ) : null}
      </div>
      {leads.length > 0 ? (
        <ul className="flex flex-col divide-y divide-line" aria-label="Guests who shared their details">
          {leads.map((lead) => (
            <li key={lead.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
              <div className="flex min-w-0 flex-col">
                <span className="wrap-anywhere text-body-ui text-ink">{lead.name ?? "Name not shared"}</span>
                <span className="wrap-anywhere text-caption text-ink-muted">{lead.email ?? "Email not shared"}</span>
              </div>
              <span className="text-caption text-ink-muted">{sharedOn(lead.sharedAt)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {total > leads.length ? <p className="text-caption text-ink-muted">Showing the newest {leads.length.toLocaleString("en")}. The download has everyone.</p> : null}
      <p className="text-caption text-ink-muted">
        Use these details only as each guest expects: to follow up on your conversation at this event. Guests can withdraw at any time, and then disappear
        from this list; delete any copy you downloaded when they ask.
      </p>
    </div>
  );
}
