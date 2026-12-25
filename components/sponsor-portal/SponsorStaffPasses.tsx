"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Trash2, UserPlus } from "lucide-react";
import { addSponsorStaff, removeSponsorStaffFromPortal } from "@/app/actions/sponsor-portal";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button, IconButton } from "@/components/ui/button";
import { Callout, Chip } from "@/components/ui/display";
import { Field, Input } from "@/components/ui/field";
import { SPONSOR_STAFF_EMAIL_MAX, SPONSOR_STAFF_NAME_MAX, staffPassUsage } from "@/lib/sponsorStaff";

export type PortalStaff = {
  limit: number;
  open: boolean;
  passes: Array<{ id: string; name: string; email: string; checkedIn: boolean }>;
};

/**
 * Portal → Staff passes (docs/SPONSOR_PORTAL.md, "Staff passes"): the
 * sponsor names its booth staff, up to the number the organisers set. Each
 * person gets their own ticket by email. Addresses are shown masked.
 */
export function SponsorStaffPasses({ token, staff, sponsorName }: { token: string; staff: PortalStaff; sponsorName: string }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [busy, startTransition] = useTransition();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [confirm, setConfirm] = useState<{ id: string; name: string } | null>(null);
  const used = staff.passes.length;
  const full = used >= staff.limit;

  function add() {
    startTransition(async () => {
      const result = await addSponsorStaff({ token, name, email });
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      showToast(`Staff pass sent to ${name.trim()}`, "success");
      setName("");
      setEmail("");
      router.refresh();
    });
  }

  function remove(target: { id: string; name: string }) {
    startTransition(async () => {
      const result = await removeSponsorStaffFromPortal({ token, staffId: target.id });
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      setConfirm(null);
      showToast(`${target.name}'s staff pass was removed`, "success");
      router.refresh();
    });
  }

  return (
    <div className="flex flex-col gap-4" aria-busy={busy || undefined}>
      <p className="text-body-ui text-ink-secondary" role="status">
        {staffPassUsage(used, staff.limit)}.
      </p>
      {!staff.open ? <Callout tone="info">This event has ended or was cancelled, so staff passes can no longer change.</Callout> : null}
      {used > 0 ? (
        <ul className="flex flex-col divide-y divide-line" aria-label="Your staff passes">
          {staff.passes.map((pass) => (
            <li key={pass.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
              <div className="flex min-w-0 flex-col">
                <span className="wrap-anywhere text-body-ui text-ink">{pass.name}</span>
                <span className="wrap-anywhere text-caption text-ink-muted">{pass.email}</span>
              </div>
              <div className="flex items-center gap-1.5">
                {pass.checkedIn ? (
                  <Chip size="sm" tone="success">Checked in</Chip>
                ) : staff.open ? (
                  <IconButton label={`Remove ${pass.name}'s staff pass`} onClick={() => setConfirm({ id: pass.id, name: pass.name })} disabled={busy}>
                    <Trash2 />
                  </IconButton>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {staff.open && !full ? (
        <form
          className="flex flex-col gap-2 sm:flex-row sm:items-end"
          onSubmit={(event) => {
            event.preventDefault();
            add();
          }}
        >
          <Field label="Name" className="sm:flex-1">
            <Input value={name} maxLength={SPONSOR_STAFF_NAME_MAX} autoComplete="off" onChange={(event) => setName(event.target.value)} />
          </Field>
          <Field label="Email" className="sm:flex-1">
            <Input type="email" value={email} maxLength={SPONSOR_STAFF_EMAIL_MAX} autoComplete="off" onChange={(event) => setEmail(event.target.value)} />
          </Field>
          <Button type="submit" startIcon={<UserPlus />} loading={busy} disabled={!name.trim() || !email.trim()}>
            Send staff pass
          </Button>
        </form>
      ) : null}
      {staff.open && full ? <Callout tone="info">You have used all your staff passes. Remove someone to name another person, or ask the organisers for more.</Callout> : null}
      <ConfirmationDialog
        open={confirm !== null}
        title={`Remove ${confirm?.name ?? "this person"}'s staff pass?`}
        message={`Their ticket for ${sponsorName}'s staff stops working straight away.`}
        confirmLabel="Remove"
        destructive
        loading={busy}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          if (confirm) remove(confirm);
        }}
      />
    </div>
  );
}
