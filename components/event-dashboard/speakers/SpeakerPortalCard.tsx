"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Check, CheckCircle2, Circle, Download, Eye, EyeOff, Link2Off, Mail, Save, Send, Ticket, Trash2 } from "lucide-react";
import {
  emailSpeakerShareKit,
  giveSpeakerTicket,
  inviteSpeaker,
  removeSpeakerTicket,
  reviewSpeakerRevision,
  revokeSpeakerAccess,
  setSlidesVisibility,
  setSpeakerEmail,
} from "@/app/actions/speaker-portal";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button, IconButton } from "@/components/ui/button";
import { Avatar, Card, CardHeader, Chip, type ChipTone } from "@/components/ui/display";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/field";
import type { SpeakerPortalRow } from "@/lib/eventDashboard/speakerPortal";
import { formatDayShort, formatTimeRange } from "@/lib/format/datetime";
import { SPEAKER_NOTE_MAX, speakerProgressSteps, type SpeakerAccessStatus } from "@/lib/speakerPortal";
import { formatFileSize } from "@/lib/sponsorPortal";

const ACCESS: Record<SpeakerAccessStatus, { label: string; tone: ChipTone }> = {
  no_email: { label: "No email address", tone: "neutral" },
  not_invited: { label: "Not invited", tone: "neutral" },
  invited: { label: "Invited", tone: "accent" },
  opened: { label: "Opened the portal", tone: "success" },
  access_off: { label: "Link turned off", tone: "warning" },
};

function shortDate(iso: string) {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

/** Rich text shown as plain text in the comparison (never rendered as HTML here). */
function plain(html: string) {
  return html.replace(/<\/(p|li|h2|h3|blockquote)>/gi, "\n").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
}

type ProfileShape = { name: string; headline: string; organisation: string; bioHtml: string; photoUrl: string | null; websiteUrl: string | null; linkedinUrl: string | null; xUrl: string | null };

function ProfileColumn({ label, profile, photoNote }: { label: string; profile: ProfileShape; photoNote?: string }) {
  return (
    <div className="flex flex-col gap-1">
      <dt className="text-overline text-ink-muted">{label}</dt>
      <dd className="flex flex-col gap-1.5">
        {profile.photoUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={profile.photoUrl} alt={`${profile.name}: ${label.toLowerCase()} photo`} className="size-14 rounded-full object-cover" />
        ) : photoNote ? (
          <span className="text-caption text-ink-muted">{photoNote}</span>
        ) : null}
        <p className="wrap-anywhere text-label text-ink">{profile.name}</p>
        <p className="wrap-anywhere text-caption text-ink-secondary">{[profile.headline, profile.organisation].filter(Boolean).join(" · ") || "No headline"}</p>
        <p className="whitespace-pre-line wrap-anywhere text-body-ui text-ink-secondary">{plain(profile.bioHtml) || "No bio"}</p>
        <p className="wrap-anywhere text-caption text-ink-muted">{[profile.websiteUrl, profile.linkedinUrl, profile.xUrl].filter(Boolean).join(" · ") || "No links"}</p>
      </dd>
    </div>
  );
}

/**
 * One speaker in Event page · Speakers (docs/SPEAKER_PORTAL.md): their
 * private address and portal link, progress, a profile change waiting for
 * approval, sessions with confirmation and slides, private answers, ticket
 * and share kit. Every control calls a Server Action that re-checks
 * MANAGE_SPEAKERS; the panel never sees a portal link or ticket token.
 */
export function SpeakerPortalCard({ organisationSlug, eventId, timeZone, speaker, shareKitUnavailable }: { organisationSlug: string; eventId: string; timeZone: string; speaker: SpeakerPortalRow; shareKitUnavailable: string | null }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [email, setEmail] = useState(speaker.email ?? "");
  const [confirm, setConfirm] = useState<"revoke" | "ticket" | null>(null);
  const [declining, setDeclining] = useState(false);
  const [note, setNote] = useState("");
  const base = { organisationSlug, eventId, speakerId: speaker.id };
  const titleId = `speaker-${speaker.id}-title`;
  const steps = speakerProgressSteps(speaker.progress);
  const access = ACCESS[speaker.access];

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

  const emailChanged = (email.trim().toLowerCase() || null) !== (speaker.email ?? null);

  return (
    <Card as="article" aria-labelledby={titleId} aria-busy={pending || undefined} className="min-w-0" data-testid="speaker-portal-card">
      <CardHeader
        title={
          <span id={titleId} className="flex items-center gap-2.5">
            <Avatar name={speaker.name} src={speaker.photoUrl} size="sm" tone="accent" />
            {speaker.name}
          </span>
        }
        titleAs="h3"
        description={speaker.visibility === "PUBLISHED" ? "Shown on the event page" : "Not shown on the event page"}
        action={
          <Button
            size="sm"
            variant="secondary"
            startIcon={<Mail />}
            disabled={pending || Boolean(shareKitUnavailable) || !speaker.email}
            title={!speaker.email ? "Add the speaker's email address first." : shareKitUnavailable ?? undefined}
            onClick={() => run(() => emailSpeakerShareKit(base), "Share kit email queued")}
          >
            Email share kit
          </Button>
        }
      />

      <div className="flex flex-col gap-5">
        <ol aria-label="Progress" className="flex flex-wrap gap-1.5">
          {steps.map((step) => (
            <li key={step.key}>
              <Chip size="sm" tone={step.done ? "success" : "neutral"} icon={step.done ? <CheckCircle2 /> : <Circle />}>
                <span className="sr-only">{step.done ? "Done: " : "Not yet: "}</span>
                {step.label}
                {step.detail ? ` (${step.detail})` : ""}
              </Chip>
            </li>
          ))}
        </ol>

        <section aria-label="Portal access" className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-label text-ink">Portal access</h4>
            <Chip size="sm" tone={access.tone}>
              {access.label}
              {speaker.access === "opened" && speaker.lastOpenedAt ? ` · ${shortDate(speaker.lastOpenedAt)}` : speaker.access === "invited" && speaker.invitedAt ? ` · ${shortDate(speaker.invitedAt)}` : ""}
            </Chip>
          </div>
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              run(() => setSpeakerEmail({ ...base, email: email.trim() }), email.trim() ? "Email address saved" : "Email address removed");
            }}
          >
            <Field label="Private email address" helperText="Never shown publicly. The portal link, ticket and share kit go here." className="min-w-[240px] flex-1">
              <Input type="email" value={email} onChange={(event) => setEmail(event.target.value)} autoComplete="off" />
            </Field>
            <Button type="submit" size="sm" variant="secondary" startIcon={<Save />} disabled={pending || !emailChanged}>
              Save
            </Button>
          </form>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              startIcon={<Send />}
              disabled={pending || !speaker.email || emailChanged}
              onClick={() => run(() => inviteSpeaker(base), speaker.access === "not_invited" ? "Portal invitation queued" : "New portal link queued; the old link no longer works")}
            >
              {speaker.access === "not_invited" || speaker.access === "no_email" ? "Invite to portal" : "Send new link"}
            </Button>
            {speaker.access === "invited" || speaker.access === "opened" ? (
              <Button size="sm" variant="secondary" startIcon={<Link2Off />} disabled={pending} onClick={() => setConfirm("revoke")}>
                Turn off link
              </Button>
            ) : null}
          </div>
        </section>

        {speaker.pending ? (
          <section aria-label="Profile change waiting for approval" className="flex flex-col gap-3 rounded-lg border border-line bg-subtle p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-label text-ink">Profile change waiting for approval</h4>
              <span className="text-caption text-ink-muted">{shortDate(speaker.pending.submittedAt)}</span>
            </div>
            <dl className="grid gap-3 sm:grid-cols-2">
              <ProfileColumn label="Now" profile={speaker} />
              <ProfileColumn label="Proposed" profile={{ ...speaker.pending, photoUrl: speaker.pending.photoUrl }} photoNote="Photo unchanged" />
            </dl>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" startIcon={<Check />} disabled={pending} onClick={() => run(() => reviewSpeakerRevision({ organisationSlug, eventId, revisionId: speaker.pending!.id, decision: "approve" }), "Change approved and published")}>
                Approve
              </Button>
              <Button size="sm" variant="secondary" disabled={pending} onClick={() => { setNote(""); setDeclining(true); }}>
                Decline
              </Button>
            </div>
          </section>
        ) : null}

        <section aria-label="Sessions" className="flex flex-col gap-2">
          <h4 className="text-label text-ink">Sessions</h4>
          {speaker.sessions.length === 0 ? <p className="text-body-ui text-ink-muted">Not in any session yet. Add the speaker to a session in the schedule.</p> : null}
          <ul className="flex flex-col divide-y divide-line">
            {speaker.sessions.map((session) => (
              <li key={session.id} className="flex flex-col gap-2 py-2.5">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex min-w-0 flex-col">
                    <span className="wrap-anywhere text-body-ui text-ink">{session.title}</span>
                    <span className="text-caption text-ink-muted">
                      {formatDayShort(new Date(session.start), timeZone)} · {formatTimeRange(new Date(session.start), new Date(session.end), timeZone)} · {session.track}
                      {session.published ? "" : " · Draft"}
                    </span>
                  </div>
                  <Chip size="sm" tone={session.confirmedAt ? "success" : "warning"}>{session.confirmedAt ? `Confirmed · ${shortDate(session.confirmedAt)}` : "Not confirmed"}</Chip>
                </div>
                {session.slides ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <a
                      href={`/api/events/${encodeURIComponent(eventId)}/speaker-slides/${encodeURIComponent(session.slides.resourceId)}`}
                      className="inline-flex min-h-9 items-center gap-1.5 text-body-ui font-semibold text-ink underline underline-offset-4"
                      download
                    >
                      <Download aria-hidden className="size-4" />
                      {session.slides.name} ({formatFileSize(session.slides.size)})
                    </a>
                    <Button
                      size="sm"
                      variant="secondary"
                      startIcon={session.slides.visible ? <EyeOff /> : <Eye />}
                      disabled={pending}
                      onClick={() => run(() => setSlidesVisibility({ organisationSlug, eventId, resourceId: session.slides!.resourceId, visible: !session.slides!.visible }), session.slides!.visible ? "Slides hidden from the session page" : "Slides shown on the session page")}
                    >
                      {session.slides.visible ? "Hide from session page" : "Show on session page"}
                    </Button>
                  </div>
                ) : (
                  <span className="text-caption text-ink-muted">No slides yet</span>
                )}
              </li>
            ))}
          </ul>
        </section>

        {speaker.answers.length > 0 ? (
          <section aria-label="Answers to your questions" className="flex flex-col gap-2">
            <h4 className="text-label text-ink">Answers to your questions</h4>
            <dl className="grid gap-2 sm:grid-cols-2">
              {speaker.answers.map((answer) => (
                <div key={answer.question} className="flex flex-col">
                  <dt className="text-caption text-ink-muted">{answer.question}</dt>
                  <dd className="whitespace-pre-line wrap-anywhere text-body-ui text-ink">{answer.answer}</dd>
                </div>
              ))}
            </dl>
          </section>
        ) : null}

        <section aria-label="Speaker ticket" className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-col">
            <h4 className="text-label text-ink">Speaker ticket</h4>
            <span className="text-caption text-ink-muted">
              {speaker.ticket
                ? `Sent ${shortDate(speaker.ticket.createdAt)}${speaker.ticket.checkedInAt ? ` · Checked in ${shortDate(speaker.ticket.checkedInAt)}` : ""}. Does not take a guest place.`
                : "None yet. Sent when the speaker confirms a session, or now."}
            </span>
          </div>
          {speaker.ticket ? (
            <IconButton label={`Remove ${speaker.name}'s ticket`} onClick={() => setConfirm("ticket")} disabled={pending}>
              <Trash2 />
            </IconButton>
          ) : (
            <Button size="sm" variant="secondary" startIcon={<Ticket />} disabled={pending || !speaker.email} title={!speaker.email ? "Add the speaker's email address first." : undefined} onClick={() => run(() => giveSpeakerTicket(base), "Speaker ticket queued")}>
              Send ticket
            </Button>
          )}
        </section>
      </div>

      <ConfirmationDialog
        open={confirm !== null}
        title={confirm === "ticket" ? `Remove ${speaker.name}'s ticket?` : `Turn off ${speaker.name}'s portal link?`}
        message={confirm === "ticket" ? "The ticket stops working at once, check-in included. You can send a new one later." : "The link stops working at once, and so does Account → Speaking. Send a new link to let them back in."}
        confirmLabel={confirm === "ticket" ? "Remove ticket" : "Turn off link"}
        loading={pending}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          const kind = confirm;
          if (kind === "ticket") run(() => removeSpeakerTicket(base), "Ticket removed", () => setConfirm(null));
          else run(() => revokeSpeakerAccess(base), "Portal link turned off", () => setConfirm(null));
        }}
      />

      <Dialog open={declining} onOpenChange={(open) => (open ? undefined : setDeclining(false))}>
        <DialogContent size="sm">
          <DialogHeader title="Decline this change?" description="The speaker sees your note in the portal and can send a new change." />
          <DialogBody>
            <Field label="Note to the speaker" optional helperText={`${note.length} / ${SPEAKER_NOTE_MAX}`}>
              <Textarea rows={3} maxLength={SPEAKER_NOTE_MAX} value={note} onChange={(event) => setNote(event.target.value)} />
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setDeclining(false)} disabled={pending}>
              Cancel
            </Button>
            <Button
              onClick={() => run(() => reviewSpeakerRevision({ organisationSlug, eventId, revisionId: speaker.pending!.id, decision: "decline", note }), "Change declined", () => setDeclining(false))}
              loading={pending}
            >
              Decline change
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
