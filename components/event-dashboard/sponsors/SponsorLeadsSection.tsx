"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { RefreshCw } from "lucide-react";
import { replaceSponsorBoothCode, setSponsorLeadCapture } from "@/app/actions/sponsor-leads";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button } from "@/components/ui/button";
import { SwitchRow } from "@/components/ui/choice";
import type { SponsorPortalRow } from "@/lib/eventDashboard/sponsorPortal";
import { BoothQrCode } from "@/components/sponsor-leads/BoothQrCode";

/**
 * Event page · Sponsors → one sponsor's lead capture (docs/SPONSOR_PORTAL.md,
 * "Leads"). Off by default. On, the sponsor gets a booth QR code that guests
 * scan to choose whether to share their name and email; the sponsor sees and
 * downloads those in its portal. Organisers see the count only. Every control
 * calls a Server Action that re-checks MANAGE_SPONSORS.
 */
export function SponsorLeadsSection({ organisationSlug, eventId, sponsor }: { organisationSlug: string; eventId: string; sponsor: SponsorPortalRow }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [confirm, setConfirm] = useState<"off" | "replace" | null>(null);
  const enabled = sponsor.boothUrl !== null;
  const base = { organisationSlug, eventId, sponsorId: sponsor.id };

  function toggle(next: boolean) {
    startTransition(async () => {
      const result = await setSponsorLeadCapture({ ...base, enabled: next });
      setConfirm(null);
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      showToast(next ? "Lead capture turned on" : "Lead capture turned off", "success");
      router.refresh();
    });
  }

  function replace() {
    startTransition(async () => {
      const result = await replaceSponsorBoothCode(base);
      setConfirm(null);
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      showToast("New booth code made. Print the new QR code.", "success");
      router.refresh();
    });
  }

  return (
    <section aria-label="Lead capture" className="flex flex-col gap-3">
      <h4 className="text-label text-ink">Lead capture</h4>
      <SwitchRow
        label="Let guests share their details with this sponsor"
        description={`Guests scan the sponsor's booth QR code, or pick the sponsor on their ticket, and choose what to share. ${sponsor.leadCount.toLocaleString("en")} ${sponsor.leadCount === 1 ? "guest has" : "guests have"} shared so far.`}
        checked={enabled}
        disabled={pending}
        onCheckedChange={(next) => (next ? toggle(true) : setConfirm("off"))}
      />
      {sponsor.boothUrl ? (
        <div className="flex flex-col gap-2">
          <BoothQrCode url={sponsor.boothUrl} sponsorName={sponsor.name} />
          <div>
            <Button type="button" size="sm" variant="quiet" startIcon={<RefreshCw />} onClick={() => setConfirm("replace")} disabled={pending}>
              Replace booth code
            </Button>
          </div>
        </div>
      ) : null}
      <ConfirmationDialog
        open={confirm !== null}
        title={confirm === "replace" ? `Replace ${sponsor.name}'s booth code?` : `Turn off lead capture for ${sponsor.name}?`}
        message={
          confirm === "replace"
            ? "The printed QR code stops working at once and a new one replaces it. Guests who already shared stay listed."
            : "The booth QR code stops working and guests can no longer share with this sponsor. Guests who already shared stay listed for the sponsor until they withdraw."
        }
        confirmLabel={confirm === "replace" ? "Replace" : "Turn off"}
        destructive
        loading={pending}
        onCancel={() => setConfirm(null)}
        onConfirm={() => (confirm === "replace" ? replace() : toggle(false))}
      />
    </section>
  );
}
