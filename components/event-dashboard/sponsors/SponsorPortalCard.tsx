"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Check, Download, Link2Off, Mail, RotateCcw, Send, Trash2, UserPlus } from "lucide-react";
import {
  addSponsorContact,
  emailSponsorShareKit,
  inviteSponsorContact,
  removeSponsorContact,
  reviewSponsorDeliverable,
  reviewSponsorRevision,
  revokeSponsorContactAccess,
} from "@/app/actions/sponsor-portal";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button, IconButton } from "@/components/ui/button";
import { Callout, Card, CardHeader, Chip, type ChipTone } from "@/components/ui/display";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/field";
import {
  DELIVERABLE_STATE_LABELS,
  SPONSOR_CONTACTS_MAX,
  SPONSOR_NOTE_MAX,
  SPONSOR_TIER_LABELS,
  deliverableOverdue,
  formatDueOn,
  formatFileSize,
  type DeliverableState,
  type SponsorContactStatus,
  type SponsorTierValue,
} from "@/lib/sponsorPortal";
import type { SponsorDeliverableRow, SponsorPortalRow } from "@/lib/eventDashboard/sponsorPortal";
import { SponsorStaffSection } from "./SponsorStaffSection";
import { SponsorLeadsSection } from "./SponsorLeadsSection";
import { SponsorReportSection } from "./SponsorReportSection";

const CONTACT_STATUS: Record<SponsorContactStatus, { label: string; tone: ChipTone }> = {
  not_invited: { label: "Not invited", tone: "neutral" },
  invited: { label: "Invited", tone: "accent" },
  opened: { label: "Opened the portal", tone: "success" },
  access_off: { label: "Link turned off", tone: "warning" },
};

const STATE_TONES: Record<DeliverableState, ChipTone> = { not_started: "neutral", submitted: "accent", changes_requested: "warning", accepted: "success" };

function shortDate(iso: string) {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

type Note = { kind: "revision"; decision: "decline"; id: string } | { kind: "deliverable"; decision: "request_changes"; deliverableId: string; title: string; seenSubmittedAt: string | null };

/**
 * One sponsor in Event page · Sponsors (docs/SPONSOR_PORTAL.md): its portal
 * contacts, a profile change waiting for approval, its progress on each
 * deliverable, and emailing its share kit. Every control calls a Server
 * Action that re-checks MANAGE_SPONSORS; the panel never sees a portal link.
 */
export function SponsorPortalCard({
  organisationSlug,
  eventId,
  sponsor,
  deliverables,
  todayKey,
  shareKitUnavailable,
  countingOff = false,
}: {
  organisationSlug: string;
  eventId: string;
  sponsor: SponsorPortalRow;
  deliverables: SponsorDeliverableRow[];
  todayKey: string;
  /** Why the share kit can't be emailed, or null when it can. */
  shareKitUnavailable: string | null;
  /** Page visit counting is off on this instance (the report then adds no views, clicks or scans). */
  countingOff?: boolean;
}) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [confirm, setConfirm] = useState<{ kind: "remove" | "revoke"; contactId: string; name: string } | null>(null);
  const [note, setNote] = useState<Note | null>(null);
  const [noteText, setNoteText] = useState("");
  const base = { organisationSlug, eventId };
  const titleId = `sponsor-${sponsor.id}-title`;
  const byDeliverable = new Map(deliverables.map((row) => [row.id, row]));

  function run(action: () => Promise<{ ok: true } | { ok: false; error: string }>, success: string, after?: () => void) {
    startTransition(async () => {
      const result = await action();
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      after?.();
      showToast(success, "success");
      router.refresh();
    });
  }

  const addContact = () =>
    run(() => addSponsorContact({ ...base, sponsorId: sponsor.id, name, email }), "Contact added", () => {
      setName("");
      setEmail("");
    });

  const submitNote = () => {
    if (!note) return;
    const text = noteText;
    if (note.kind === "revision") run(() => reviewSponsorRevision({ ...base, revisionId: note.id, decision: "decline", note: text }), "Change declined", () => setNote(null));
    else run(() => reviewSponsorDeliverable({ ...base, deliverableId: note.deliverableId, sponsorId: sponsor.id, decision: "request_changes", note: text, seenSubmittedAt: note.seenSubmittedAt }), "Changes requested", () => setNote(null));
  };

  return (
    <Card as="article" aria-labelledby={titleId} aria-busy={pending || undefined} className="min-w-0">
      <CardHeader
        title={<span id={titleId}>{sponsor.name}</span>}
        titleAs="h3"
        description={`${SPONSOR_TIER_LABELS[sponsor.tier as SponsorTierValue]} · ${sponsor.visibility === "PUBLISHED" ? "Shown on the event page" : "Not shown on the event page"}`}
        action={
          <Button
            size="sm"
            variant="secondary"
            startIcon={<Mail />}
            disabled={pending || Boolean(shareKitUnavailable) || sponsor.contacts.length === 0}
            title={shareKitUnavailable ?? (sponsor.contacts.length === 0 ? "Add a contact first." : undefined)}
            onClick={() => run(() => emailSponsorShareKit({ ...base, sponsorId: sponsor.id }), "Share kit email queued for every contact")}
          >
            Email share kit
          </Button>
        }
      />

      <div className="flex flex-col gap-5">
        {sponsor.pending ? (
          <section aria-label="Profile change waiting for approval" className="flex flex-col gap-3 rounded-lg border border-line bg-subtle p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-label text-ink">Profile change waiting for approval</h4>
              <span className="text-caption text-ink-muted">
                {sponsor.pending.submittedBy ? `${sponsor.pending.submittedBy} · ` : ""}
                {shortDate(sponsor.pending.submittedAt)}
              </span>
            </div>
            <dl className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <dt className="text-overline text-ink-muted">Now</dt>
                <dd className="flex flex-col gap-2">
                  {sponsor.logoUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={sponsor.logoUrl} alt={`${sponsor.name} logo now`} className="h-14 w-auto max-w-[160px] object-contain" />
                  ) : null}
                  <p className="whitespace-pre-line wrap-anywhere text-body-ui text-ink-secondary">{sponsor.description || "No description"}</p>
                  <p className="wrap-anywhere text-caption text-ink-muted">{sponsor.websiteUrl || "No website"}</p>
                </dd>
              </div>
              <div className="flex flex-col gap-1">
                <dt className="text-overline text-ink-muted">Proposed</dt>
                <dd className="flex flex-col gap-2">
                  {sponsor.pending.logoUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={sponsor.pending.logoUrl} alt={`${sponsor.name} proposed logo`} className="h-14 w-auto max-w-[160px] object-contain" />
                  ) : (
                    <span className="text-caption text-ink-muted">Logo unchanged</span>
                  )}
                  <p className="whitespace-pre-line wrap-anywhere text-body-ui text-ink">{sponsor.pending.description || "No description"}</p>
                  <p className="wrap-anywhere text-caption text-ink-muted">{sponsor.pending.websiteUrl || "No website"}</p>
                </dd>
              </div>
            </dl>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" startIcon={<Check />} disabled={pending} onClick={() => run(() => reviewSponsorRevision({ ...base, revisionId: sponsor.pending!.id, decision: "approve" }), "Change approved and published")}>
                Approve
              </Button>
              <Button size="sm" variant="secondary" disabled={pending} onClick={() => { setNoteText(""); setNote({ kind: "revision", decision: "decline", id: sponsor.pending!.id }); }}>
                Decline
              </Button>
            </div>
          </section>
        ) : null}

        <section aria-label="Portal contacts" className="flex flex-col gap-3">
          <h4 className="text-label text-ink">Portal contacts</h4>
          {sponsor.contacts.length === 0 ? <p className="text-body-ui text-ink-muted">No contacts yet. Add someone at the sponsor, then invite them to the portal.</p> : null}
          <ul className="flex flex-col divide-y divide-line">
            {sponsor.contacts.map((contact) => (
              <li key={contact.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                <div className="flex min-w-0 flex-col">
                  <span className="wrap-anywhere text-body-ui text-ink">{contact.name}</span>
                  <span className="wrap-anywhere text-caption text-ink-muted">{contact.email}</span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Chip size="sm" tone={CONTACT_STATUS[contact.status].tone}>
                    {CONTACT_STATUS[contact.status].label}
                    {contact.status === "opened" && contact.lastOpenedAt ? ` · ${shortDate(contact.lastOpenedAt)}` : contact.status === "invited" && contact.invitedAt ? ` · ${shortDate(contact.invitedAt)}` : ""}
                  </Chip>
                  <Button size="sm" variant="secondary" startIcon={<Send />} disabled={pending} onClick={() => run(() => inviteSponsorContact({ ...base, contactId: contact.id }), contact.status === "not_invited" ? "Portal invitation queued" : "New portal link queued; the old link no longer works")}>
                    {contact.status === "not_invited" ? "Invite to portal" : "Send new link"}
                  </Button>
                  {contact.status === "invited" || contact.status === "opened" ? (
                    <IconButton label={`Turn off ${contact.name}'s portal link`} onClick={() => setConfirm({ kind: "revoke", contactId: contact.id, name: contact.name })} disabled={pending}>
                      <Link2Off />
                    </IconButton>
                  ) : null}
                  <IconButton label={`Remove ${contact.name}`} onClick={() => setConfirm({ kind: "remove", contactId: contact.id, name: contact.name })} disabled={pending}>
                    <Trash2 />
                  </IconButton>
                </div>
              </li>
            ))}
          </ul>
          {sponsor.contacts.length < SPONSOR_CONTACTS_MAX ? (
            <form
              className="flex flex-col gap-2 sm:flex-row sm:items-end"
              onSubmit={(event) => {
                event.preventDefault();
                addContact();
              }}
            >
              <Field label="Name" className="sm:flex-1">
                <Input value={name} maxLength={120} autoComplete="off" onChange={(event) => setName(event.target.value)} />
              </Field>
              <Field label="Email" className="sm:flex-1">
                <Input type="email" value={email} maxLength={254} autoComplete="off" onChange={(event) => setEmail(event.target.value)} />
              </Field>
              <Button type="submit" size="md" variant="secondary" startIcon={<UserPlus />} loading={pending} disabled={!name.trim() || !email.trim()}>
                Add contact
              </Button>
            </form>
          ) : null}
        </section>

        <SponsorStaffSection organisationSlug={organisationSlug} eventId={eventId} sponsor={sponsor} />

        <SponsorLeadsSection organisationSlug={organisationSlug} eventId={eventId} sponsor={sponsor} />

        <section aria-label="Deliverables" className="flex flex-col gap-3">
          <h4 className="text-label text-ink">Deliverables</h4>
          {sponsor.progress.length === 0 ? <p className="text-body-ui text-ink-muted">No deliverables apply to this sponsor.</p> : null}
          <ul className="flex flex-col divide-y divide-line">
            {sponsor.progress.map((row) => {
              const deliverable = byDeliverable.get(row.deliverableId);
              if (!deliverable) return null;
              const overdue = deliverableOverdue(deliverable.dueOn, row.state, todayKey);
              return (
                <li key={row.deliverableId} className="flex flex-col gap-2 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="flex min-w-0 flex-col">
                      <span className="wrap-anywhere text-body-ui text-ink">{deliverable.title}</span>
                      {deliverable.dueOn ? <span className={overdue ? "text-caption font-semibold text-danger-fg" : "text-caption text-ink-muted"}>{overdue ? "Overdue: due" : "Due"} {formatDueOn(deliverable.dueOn)}</span> : null}
                    </span>
                    <Chip size="sm" tone={STATE_TONES[row.state]}>{DELIVERABLE_STATE_LABELS[row.state]}</Chip>
                  </div>
                  {row.note ? <p className="whitespace-pre-line wrap-anywhere text-caption text-ink-secondary">“{row.note}”</p> : null}
                  {row.state === "changes_requested" && row.reviewNote ? <Callout tone="warning">You asked: {row.reviewNote}</Callout> : null}
                  <div className="flex flex-wrap items-center gap-2">
                    {row.file && row.submissionId ? (
                      <Button asChild size="sm" variant="quiet">
                        <a href={`/api/events/${encodeURIComponent(eventId)}/sponsor-files/${encodeURIComponent(row.submissionId)}`} download>
                          <Download aria-hidden className="size-4" />
                          {row.file.name} ({formatFileSize(row.file.size)})
                        </a>
                      </Button>
                    ) : null}
                    {row.state !== "accepted" ? (
                      <Button size="sm" variant="secondary" startIcon={<Check />} disabled={pending} onClick={() => run(() => reviewSponsorDeliverable({ ...base, deliverableId: row.deliverableId, sponsorId: sponsor.id, decision: "accept", seenSubmittedAt: row.submittedAt }), "Marked done")}>
                        Mark done
                      </Button>
                    ) : (
                      <Button size="sm" variant="quiet" startIcon={<RotateCcw />} disabled={pending} onClick={() => run(() => reviewSponsorDeliverable({ ...base, deliverableId: row.deliverableId, sponsorId: sponsor.id, decision: "reopen" }), "Reopened")}>
                        Reopen
                      </Button>
                    )}
                    {row.submittedAt && row.state !== "changes_requested" ? (
                      <Button size="sm" variant="quiet" disabled={pending} onClick={() => { setNoteText(""); setNote({ kind: "deliverable", decision: "request_changes", deliverableId: row.deliverableId, title: deliverable.title, seenSubmittedAt: row.submittedAt }); }}>
                        Ask for changes
                      </Button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>

        <SponsorReportSection organisationSlug={organisationSlug} eventId={eventId} sponsor={sponsor} countingOff={countingOff} />
      </div>

      <ConfirmationDialog
        open={confirm !== null}
        title={confirm?.kind === "remove" ? `Remove ${confirm?.name ?? "this contact"}?` : `Turn off ${confirm?.name ?? "this contact"}'s portal link?`}
        message={confirm?.kind === "remove" ? "Their portal link stops working and they are removed from this sponsor. What they already sent stays." : "Their link stops working straight away. Send a new link to let them back in."}
        confirmLabel={confirm?.kind === "remove" ? "Remove" : "Turn off"}
        destructive
        loading={pending}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          if (!confirm) return;
          const target = confirm;
          if (target.kind === "remove") run(() => removeSponsorContact({ ...base, contactId: target.contactId }), "Contact removed", () => setConfirm(null));
          else run(() => revokeSponsorContactAccess({ ...base, contactId: target.contactId }), "Portal link turned off", () => setConfirm(null));
        }}
      />

      <Dialog open={note !== null} onOpenChange={(open) => (!open && !pending ? setNote(null) : undefined)}>
        <DialogContent size="sm">
          <DialogHeader
            title={note?.kind === "revision" ? "Decline this change?" : `Ask for changes to ${note?.kind === "deliverable" ? note.title : "this item"}`}
            description="The sponsor sees your note in their portal."
          />
          <DialogBody>
            <Field label="Note for the sponsor" optional>
              <Textarea rows={3} maxLength={SPONSOR_NOTE_MAX} value={noteText} onChange={(event) => setNoteText(event.target.value)} />
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button variant="quiet" onClick={() => setNote(null)} disabled={pending}>
              Cancel
            </Button>
            <Button onClick={submitNote} loading={pending}>
              {note?.kind === "revision" ? "Decline" : "Ask for changes"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
