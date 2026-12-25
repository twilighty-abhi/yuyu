"use client";

import { useState, useTransition } from "react";
import { Check, Share2 } from "lucide-react";
import { shareAtSponsorBooth, shareWithSponsorOnTicket, withdrawSponsorShare } from "@/app/actions/sponsor-leads";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/choice";
import { Callout, Chip } from "@/components/ui/display";
import { SPONSOR_LEAD_CONSENT_VERSION, sharedFieldsLabel, sharedFieldsPhrase, sponsorLeadConsentText, type SharedLead } from "@/lib/sponsorLeads";

export type ShareLead = SharedLead;

export type ShareTarget = { kind: "booth"; boothCode: string } | { kind: "sponsor"; sponsorId: string };

function sharedOn(iso: string) {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

/**
 * One sponsor's share form and state (docs/SPONSOR_PORTAL.md, "Leads"): the
 * guest ticks what to share, reads the consent wording and confirms; once
 * shared they can change it or withdraw. Used by the booth page and the
 * ticket page. Every button calls a Server Action that re-checks the rules.
 */
export function SponsorShareControls(props: {
  sponsorName: string;
  organiserName: string;
  target: ShareTarget;
  /** The guest's ticket, when acting with it; otherwise the signed-in person's own registration. */
  ticketToken?: string;
  holder: { name: string | null; email: string | null };
  lead: ShareLead | null;
  /** False after the sharing window: only withdrawing is offered. */
  open: boolean;
  /** Start with the form open (the booth page) rather than behind a button (the ticket page). */
  expanded?: boolean;
  onChange?: (lead: ShareLead | null) => void;
}) {
  const { sponsorName, organiserName, target, ticketToken, holder, open } = props;
  const [lead, setLead] = useState<ShareLead | null>(props.lead);
  const [editing, setEditing] = useState(Boolean(props.expanded) && !props.lead);
  // Nothing is ticked until the guest ticks it: sharing with a sponsor needs
  // an active choice, never a pre-ticked box (docs/SPONSOR_PORTAL.md, "Leads").
  const [shareName, setShareName] = useState(props.lead?.shareName ?? false);
  const [shareEmail, setShareEmail] = useState(props.lead?.shareEmail ?? false);
  const [error, setError] = useState<string | null>(null);
  const [confirmWithdraw, setConfirmWithdraw] = useState(false);
  const [pending, startTransition] = useTransition();
  const credentials = ticketToken ? { ticketToken } : {};
  const nothing = !shareName && !shareEmail;

  function update(next: ShareLead | null) {
    setLead(next);
    props.onChange?.(next);
  }

  function submit() {
    setError(null);
    startTransition(async () => {
      const fields = { shareName, shareEmail, consentVersion: SPONSOR_LEAD_CONSENT_VERSION };
      const result =
        target.kind === "booth"
          ? await shareAtSponsorBooth({ ...credentials, boothCode: target.boothCode, ...fields })
          : await shareWithSponsorOnTicket({ ...credentials, sponsorId: target.sponsorId, ...fields });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      if (result.data) update(result.data);
      setEditing(false);
    });
  }

  function withdraw() {
    if (!lead) return;
    setError(null);
    startTransition(async () => {
      const result = await withdrawSponsorShare({ ...credentials, leadId: lead.leadId });
      setConfirmWithdraw(false);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      update(null);
      setShareName(false);
      setShareEmail(false);
      setEditing(false);
    });
  }

  return (
    <div className="flex flex-col gap-3" aria-busy={pending || undefined}>
      {lead && !editing ? (
        <div className="flex flex-col gap-3">
          <p className="text-body-ui text-ink" role="status">
            <Chip size="sm" tone="success" icon={<Check />} className="mr-2 align-middle">
              Shared
            </Chip>
            {sharedFieldsLabel(lead)} shared with {sponsorName} on {sharedOn(lead.sharedAt)}.
          </p>
          <div className="flex flex-wrap gap-2">
            {open ? (
              <Button size="md" variant="secondary" onClick={() => setEditing(true)} disabled={pending}>
                Change what I share
              </Button>
            ) : null}
            <Button size="md" variant="dangerQuiet" onClick={() => setConfirmWithdraw(true)} disabled={pending}>
              Withdraw
            </Button>
          </div>
        </div>
      ) : null}

      {!lead && !editing && open ? (
        <Button size="md" variant="secondary" startIcon={<Share2 />} onClick={() => setEditing(true)}>
          Share with {sponsorName}
        </Button>
      ) : null}

      {editing && open ? (
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <fieldset className="flex flex-col gap-3">
            <legend className="mb-2 text-label text-ink">Share with {sponsorName}</legend>
            <CheckboxField
              label="My name"
              description={holder.name ?? "You didn't give a name when you registered."}
              checked={shareName}
              disabled={!holder.name}
              onCheckedChange={(value) => setShareName(value === true)}
            />
            <CheckboxField label="My email address" description={holder.email ?? undefined} checked={shareEmail} onCheckedChange={(value) => setShareEmail(value === true)} />
          </fieldset>
          <div className="flex flex-col gap-2 text-caption text-ink-muted">
            {sponsorLeadConsentText(sponsorName, organiserName).map((paragraph) => (
              <p key={paragraph}>{paragraph}</p>
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="md" variant="primary" loading={pending} disabled={nothing}>
              {nothing ? "Choose what to share" : `Share ${sharedFieldsPhrase({ shareName, shareEmail })}`}
            </Button>
            {lead || !props.expanded ? (
              <Button type="button" size="md" variant="quiet" onClick={() => setEditing(false)} disabled={pending}>
                Cancel
              </Button>
            ) : null}
          </div>
        </form>
      ) : null}

      {error ? (
        <Callout tone="danger" role="alert">
          {error}
        </Callout>
      ) : null}

      <ConfirmationDialog
        open={confirmWithdraw}
        title={`Stop sharing with ${sponsorName}?`}
        message={`${sponsorName} will no longer see your details here. A copy they already downloaded stays with them; ask them directly to delete it.`}
        confirmLabel="Withdraw"
        destructive
        loading={pending}
        onCancel={() => setConfirmWithdraw(false)}
        onConfirm={withdraw}
      />
    </div>
  );
}
