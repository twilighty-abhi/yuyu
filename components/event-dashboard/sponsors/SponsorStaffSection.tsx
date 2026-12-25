"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Save, Trash2 } from "lucide-react";
import { removeSponsorStaff, setSponsorStaffLimit } from "@/app/actions/sponsor-portal";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button, IconButton } from "@/components/ui/button";
import { Chip } from "@/components/ui/display";
import { Field, Input } from "@/components/ui/field";
import type { SponsorPortalRow } from "@/lib/eventDashboard/sponsorPortal";
import { SPONSOR_STAFF_PASSES_MAX, staffPassUsage } from "@/lib/sponsorStaff";

function shortDate(iso: string) {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

/**
 * Event page · Sponsors → one sponsor's staff passes (docs/SPONSOR_PORTAL.md,
 * "Staff passes"): the number the sponsor may name, and the people it named.
 * Passes are confirmed tickets outside capacity; removing one cancels its
 * ticket. Every control calls a Server Action that re-checks MANAGE_SPONSORS.
 */
export function SponsorStaffSection({ organisationSlug, eventId, sponsor }: { organisationSlug: string; eventId: string; sponsor: SponsorPortalRow }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [limit, setLimit] = useState(String(sponsor.staffPassLimit));
  const [confirm, setConfirm] = useState<{ id: string; name: string; checkedIn: boolean } | null>(null);
  const base = { organisationSlug, eventId };
  const limitId = `sponsor-${sponsor.id}-staff-limit`;

  function saveLimit() {
    startTransition(async () => {
      const result = await setSponsorStaffLimit({ ...base, sponsorId: sponsor.id, limit: limit.trim() === "" ? 0 : Number(limit) });
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      showToast(Number(limit) === 0 ? "Staff passes turned off for this sponsor" : "Staff pass limit saved", "success");
      router.refresh();
    });
  }

  function remove(target: { id: string; name: string }) {
    startTransition(async () => {
      const result = await removeSponsorStaff({ ...base, staffId: target.id });
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      setConfirm(null);
      showToast("Staff pass removed", "success");
      router.refresh();
    });
  }

  return (
    <section aria-label="Staff passes" className="flex flex-col gap-3">
      <h4 className="text-label text-ink">Staff passes</h4>
      <p className="text-body-ui text-ink-muted">
        {sponsor.staffPassLimit === 0 && sponsor.staff.length === 0
          ? "Let this sponsor name booth staff in the portal. Each gets a confirmed ticket that does not take a guest place."
          : `${staffPassUsage(sponsor.staff.length, sponsor.staffPassLimit)}. Staff passes do not take guest places.`}
      </p>
      <form
        className="flex flex-col gap-2 sm:flex-row sm:items-end"
        onSubmit={(event) => {
          event.preventDefault();
          saveLimit();
        }}
      >
        <Field label="Staff passes for this sponsor" id={limitId} helperText={`0 turns them off. Up to ${SPONSOR_STAFF_PASSES_MAX}.`} className="sm:max-w-[260px]">
          <Input type="number" inputMode="numeric" min={0} max={SPONSOR_STAFF_PASSES_MAX} step={1} value={limit} onChange={(event) => setLimit(event.target.value)} />
        </Field>
        <Button type="submit" size="md" variant="secondary" startIcon={<Save />} loading={pending} disabled={String(sponsor.staffPassLimit) === limit.trim()}>
          Save limit
        </Button>
      </form>
      {sponsor.staff.length > 0 ? (
        <ul className="flex flex-col divide-y divide-line" aria-label={`${sponsor.name} staff passes`}>
          {sponsor.staff.map((pass) => (
            <li key={pass.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
              <div className="flex min-w-0 flex-col">
                <span className="wrap-anywhere text-body-ui text-ink">{pass.name}</span>
                <span className="wrap-anywhere text-caption text-ink-muted">{pass.email}</span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Chip size="sm" tone={pass.checkedInAt ? "success" : "neutral"}>
                  {pass.checkedInAt ? `Checked in · ${shortDate(pass.checkedInAt)}` : `Named ${shortDate(pass.createdAt)}`}
                </Chip>
                <IconButton label={`Remove ${pass.name}'s staff pass`} onClick={() => setConfirm({ id: pass.id, name: pass.name, checkedIn: pass.checkedInAt !== null })} disabled={pending}>
                  <Trash2 />
                </IconButton>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      <ConfirmationDialog
        open={confirm !== null}
        title={`Remove ${confirm?.name ?? "this person"}'s staff pass?`}
        message={confirm?.checkedIn ? "Their ticket stops working and their check-in is removed with it." : "Their ticket stops working straight away. The sponsor can name someone else."}
        confirmLabel="Remove"
        destructive
        loading={pending}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          if (confirm) remove(confirm);
        }}
      />
    </section>
  );
}
