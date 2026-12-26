"use client";

import { useState } from "react";
import { MailX, Send, TriangleAlert, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/choice";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/components/ui/dialog";

/**
 * Review step before a broadcast is queued: who it goes to and what they get.
 * Sending stays disabled until the organiser ticks that they checked it, so a
 * stray click or Enter can't send to everyone.
 *
 * The organiser can mark the email as an essential notice (the event is
 * cancelled, or its date, time or venue changed): it then also reaches guests
 * who unsubscribed from event emails, without an unsubscribe link
 * (docs/EMAIL_PREFERENCES.md). The mark is off every time the step opens.
 *
 * `unsubscribedCount` is how many of the recipients unsubscribed from this
 * event's emails: the step says they will be skipped (or, for an essential
 * notice, that they get it too).
 */
/** "2 of them unsubscribed from this event's emails and will be skipped." */
export function unsubscribedText(count: number, essentialNotice: boolean): string {
  const who = `${count} ${count === 1 ? "of them has" : "of them have"} unsubscribed from this event's emails`;
  return essentialNotice ? `${who}. As an essential notice, it reaches them too.` : `${who} and will be skipped.`;
}

export function SendConfirmDialog({
  open,
  recipientCount,
  unsubscribedCount = 0,
  audienceText,
  subject,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  recipientCount: number;
  unsubscribedCount?: number;
  audienceText: string;
  subject: string;
  onCancel: () => void;
  onConfirm: (options: { essentialNotice: boolean }) => void;
}) {
  const [checked, setChecked] = useState(false);
  const [essentialNotice, setEssentialNotice] = useState(false);
  const reset = () => {
    setChecked(false);
    setEssentialNotice(false);
  };
  const people = `${recipientCount} ${recipientCount === 1 ? "person" : "people"}`;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          reset();
          onCancel();
        }
      }}
    >
      <DialogContent size="sm">
        <DialogHeader title={`Send to ${people}?`} description="Emails can't be recalled once delivery starts." />
        <DialogBody className="flex flex-col gap-4">
          <dl className="flex flex-col divide-y divide-line rounded-xl border border-line text-body-ui">
            <div className="flex items-start gap-3 px-4 py-3">
              <Users aria-hidden className="mt-0.5 size-4 shrink-0 text-ink-muted" />
              <div className="min-w-0">
                <dt className="text-caption text-ink-muted">To</dt>
                <dd className="text-ink">
                  <span className="font-bold">{people}</span> · {audienceText}
                </dd>
              </div>
            </div>
            <div className="flex items-start gap-3 px-4 py-3">
              <Send aria-hidden className="mt-0.5 size-4 shrink-0 text-ink-muted" />
              <div className="min-w-0">
                <dt className="text-caption text-ink-muted">Subject</dt>
                <dd className="text-ink wrap-anywhere">{subject || "(no subject)"}</dd>
              </div>
            </div>
            {unsubscribedCount > 0 ? (
              <div className="flex items-start gap-3 px-4 py-3" data-testid="broadcast-unsubscribed">
                <MailX aria-hidden className="mt-0.5 size-4 shrink-0 text-ink-muted" />
                <div className="min-w-0">
                  <dt className="text-caption text-ink-muted">Unsubscribed</dt>
                  <dd className="text-ink">{unsubscribedText(unsubscribedCount, essentialNotice)}</dd>
                </div>
              </div>
            ) : null}
            {essentialNotice ? (
              <div className="flex items-start gap-3 px-4 py-3">
                <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-ink-muted" />
                <div className="min-w-0">
                  <dt className="text-caption text-ink-muted">Sent as</dt>
                  <dd className="text-ink">Essential notice: also reaches guests who unsubscribed, with no unsubscribe link</dd>
                </div>
              </div>
            ) : null}
          </dl>
          <CheckboxField
            checked={essentialNotice}
            onCheckedChange={(value) => setEssentialNotice(value === true)}
            label="This is an essential notice"
            description="Only for a cancellation or a change of date, time or venue. Guests who unsubscribed from this event's emails get it too, and it is recorded in the audit log."
          />
          <p className="text-caption text-ink-muted">
            Links to the event page and programme get <code>utm</code> tags for this email, so Analytics can show the visits and sign-ups it brings. Ticket and feedback links are left as they are, and opens are not tracked.
          </p>
          <CheckboxField
            checked={checked}
            onCheckedChange={(value) => setChecked(value === true)}
            label={`I've checked the preview and want to email ${people}`}
            description="You'll have 5 seconds to undo after this."
          />
        </DialogBody>
        <DialogFooter>
          <Button
            variant="quiet"
            onClick={() => {
              reset();
              onCancel();
            }}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            startIcon={<Send />}
            disabled={!checked}
            onClick={() => {
              const options = { essentialNotice };
              reset();
              onConfirm(options);
            }}
          >
            Send to {people}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
