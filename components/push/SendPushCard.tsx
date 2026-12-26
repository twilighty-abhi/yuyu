"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { BellRing } from "lucide-react";
import { countEventPushReach, sendEventPush } from "@/app/actions/push";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/choice";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Field, Textarea } from "@/components/ui/field";
import { EVENT_PUSH_MESSAGE_MAX } from "@/lib/push/kinds";

/*
 * "Send push" on the event Emails tab, next to broadcasts
 * (docs/PUSH_NOTIFICATIONS.md): a short message to the devices of guests who
 * turned push notifications on. Only rendered when web push is on and for
 * people who may email guests (`guests.email`); the server checks both again.
 * Nothing is sent until the organiser confirms.
 */

const STATUSES = [
  { value: "CONFIRMED", label: "Confirmed" },
  { value: "WAITLISTED", label: "Waitlisted" },
  { value: "PENDING_APPROVAL", label: "Waiting for approval" },
] as const;
type Status = (typeof STATUSES)[number]["value"];

const devicesLabel = (count: number) => `${count} ${count === 1 ? "device" : "devices"}`;

function newKey() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID().replace(/-/g, "") : `${Date.now()}${Math.random().toString(36).slice(2)}`;
}

export function SendPushCard({ organisationSlug, eventId, eventTitle, initialDevices }: { organisationSlug: string; eventId: string; eventTitle: string; initialDevices: number }) {
  const { showToast } = useToast();
  const [statuses, setStatuses] = useState<Status[]>(["CONFIRMED"]);
  const [devices, setDevices] = useState<number | null>(initialDevices);
  const [message, setMessage] = useState("");
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const key = useRef(newKey());
  const first = useRef(true);

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    let current = true;
    setDevices(null);
    if (statuses.length === 0) return;
    void countEventPushReach({ organisationSlug, eventId, statuses, attendance: "ANY" }).then((result) => {
      if (current && result.ok) setDevices(result.data?.devices ?? 0);
    });
    return () => {
      current = false;
    };
  }, [organisationSlug, eventId, statuses]);

  const trimmed = message.trim();
  const canSend = trimmed.length > 0 && statuses.length > 0 && (devices ?? 0) > 0;

  return (
    <section aria-labelledby="send-push-title" className="flex flex-col gap-4 rounded-xl border border-line bg-canvas p-5" data-testid="send-push">
      <div className="flex min-w-0 items-start gap-3">
        <BellRing aria-hidden className="mt-0.5 size-5 shrink-0 text-ink-muted" />
        <div className="min-w-0">
          <h2 id="send-push-title" className="text-h4 text-ink">Send push</h2>
          <p className="text-body-ui text-ink-secondary">
            A short notification to guests who turned on notifications, titled with the event and opening its page. It doesn&apos;t replace an email: most guests only read email.
          </p>
        </div>
      </div>
      <fieldset className="flex flex-wrap gap-x-6 gap-y-2">
        <legend className="mb-2 text-label text-ink">Guests</legend>
        {STATUSES.map((status) => (
          <CheckboxField
            key={status.value}
            id={`send-push-${status.value}`}
            label={status.label}
            checked={statuses.includes(status.value)}
            disabled={pending}
            onCheckedChange={(checked) => setStatuses((current) => (checked === true ? [...current, status.value] : current.filter((value) => value !== status.value)))}
          />
        ))}
      </fieldset>
      <Field label="Message" helperText={`${Array.from(trimmed).length}/${EVENT_PUSH_MESSAGE_MAX}. Plain text; the event's title is the notification's title.`}>
        <Textarea rows={3} maxLength={EVENT_PUSH_MESSAGE_MAX} value={message} disabled={pending} onChange={(event) => setMessage(event.target.value)} placeholder="Doors open in 15 minutes at the main entrance." />
      </Field>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-caption text-ink-muted" data-testid="send-push-reach" aria-live="polite">
          {statuses.length === 0 ? "Choose at least one group of guests." : devices === null ? "Counting devices…" : devices === 0 ? "None of these guests has notifications on yet." : `Reaches ${devicesLabel(devices)}.`}
        </p>
        <Button variant="primary" size="sm" disabled={!canSend || pending} onClick={() => setOpen(true)}>
          Send push
        </Button>
      </div>
      <ConfirmDialog
        open={open}
        destructive={false}
        title={`Send this to ${devicesLabel(devices ?? 0)}?`}
        message={`“${eventTitle}”: ${trimmed}`}
        confirmLabel="Send push"
        loading={pending}
        onCancel={() => setOpen(false)}
        onConfirm={() =>
          startTransition(async () => {
            const result = await sendEventPush({ organisationSlug, eventId, statuses, attendance: "ANY", message: trimmed, idempotencyKey: key.current });
            if (!result.ok) {
              showToast(result.error, "error");
              return;
            }
            setOpen(false);
            setMessage("");
            key.current = newKey();
            showToast(`Sending to ${devicesLabel(result.data?.devices ?? 0)}`, "success");
          })
        }
      />
    </section>
  );
}
