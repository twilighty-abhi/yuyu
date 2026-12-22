"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Callout, Card, Chip, type ChipTone } from "@/components/ui/display";
import { CheckboxCard } from "@/components/ui/choice";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { useToast } from "@/components/feedback/ToastProvider";
import { manageAddEventsAction, manageCancelEventAction } from "@/app/actions/group-passes";
import { OverlapWarning } from "@/components/group-passes/OverlapWarning";

export type ManageEvent = {
  eventId: string;
  title: string;
  role: "MAIN_ENTRY" | "ACTIVITY";
  /** Pre-formatted on the server in the event's time zone. */
  when: string;
  /** ISO instants, for the overlap warning. */
  startDateTime: string;
  endDateTime: string;
  status: "CONFIRMED" | "WAITLISTED" | "PENDING_APPROVAL" | "REJECTED";
  checkedInLabel: string | null;
};

export type ManagePassItem = { id: string; name: string; passHref: string; events: ManageEvent[] };
export type ManageOpenEvent = { id: string; title: string; role: "MAIN_ENTRY" | "ACTIVITY"; when: string; startDateTime: string; endDateTime: string; full: boolean };

function statusOf(event: ManageEvent): { label: string; tone: ChipTone } {
  if (event.checkedInLabel) return { label: event.checkedInLabel, tone: "success" };
  if (event.status === "CONFIRMED") return { label: "Confirmed", tone: "success" };
  if (event.status === "WAITLISTED") return { label: "Waitlisted", tone: "warning" };
  if (event.status === "PENDING_APPROVAL") return { label: "Waiting for approval", tone: "neutral" };
  return { label: "Not confirmed", tone: "danger" };
}

/**
 * The booking manage page's controls (docs/EVENT_GROUPS.md): cancel one
 * person's place at one event, or add events for one person. The manage
 * token in the URL is the capability; the server re-checks every change.
 */
export function ManageBooking({ token, passes, openEvents }: { token: string; passes: ManagePassItem[]; openEvents: ManageOpenEvent[] }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [cancelTarget, setCancelTarget] = useState<{ passId: string; passName: string; event: ManageEvent } | null>(null);
  const [addingFor, setAddingFor] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);

  function add(pass: ManagePassItem) {
    setError(null);
    const eventIds = [...picked];
    if (eventIds.length === 0) {
      setError("Choose at least one event to add.");
      return;
    }
    startTransition(async () => {
      const res = await manageAddEventsAction({ token, passId: pass.id, eventIds });
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setAddingFor(null);
      setPicked(new Set());
      showToast(res.data.waitlisted.length ? `Added. Waitlisted for ${res.data.waitlisted.join(", ")}.` : "Events added", "success");
      router.refresh();
    });
  }

  return (
    <div className="flex flex-col gap-4">
      {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
      {passes.map((pass) => {
        const held = new Set(pass.events.map((event) => event.eventId));
        const addable = openEvents.filter((event) => !held.has(event.id));
        const adding = addingFor === pass.id;
        return (
          <Card key={pass.id} as="section" padding="lg" aria-labelledby={`pass-${pass.id}-title`} className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id={`pass-${pass.id}-title`} className="text-h4 text-ink">{pass.name}</h2>
              <Link href={pass.passHref} className="text-sm font-semibold underline underline-offset-4">Open pass and QR code</Link>
            </div>
            {pass.events.length === 0 ? (
              <p className="text-body-ui text-ink-muted">Not registered for any events.</p>
            ) : (
              <ul className="flex flex-col divide-y divide-line" aria-label={`Events for ${pass.name}`}>
                {pass.events.map((event) => {
                  const status = statusOf(event);
                  return (
                    <li key={event.eventId} className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:gap-3">
                      <div className="min-w-0 flex-1">
                        <p className="font-semibold text-ink">{event.title}</p>
                        <p className="flex flex-wrap items-center gap-2 text-caption text-ink-muted">
                          <span>{event.when}</span>
                          <Chip size="sm" tone={status.tone} icon={event.checkedInLabel ? <Check /> : undefined}>{status.label}</Chip>
                        </p>
                      </div>
                      {event.checkedInLabel ? null : (
                        <Button variant="quiet" size="sm" startIcon={<X />} disabled={pending} aria-label={`Cancel ${pass.name}'s place at ${event.title}`} onClick={() => setCancelTarget({ passId: pass.id, passName: pass.name, event })}>
                          Cancel
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {addable.length > 0 ? (
              adding ? (
                <div className="flex flex-col gap-2 rounded-lg border border-line bg-subtle p-3">
                  <p className="text-label text-ink">Add events for {pass.name}</p>
                  {addable.map((event) => (
                    <CheckboxCard
                      key={event.id}
                      checked={picked.has(event.id)}
                      onCheckedChange={(value) =>
                        setPicked((current) => {
                          const next = new Set(current);
                          if (value === true) next.add(event.id);
                          else next.delete(event.id);
                          return next;
                        })
                      }
                      label={event.title}
                      description={event.full ? `${event.when} · Full — you'll join the waitlist` : event.when}
                    />
                  ))}
                  <OverlapWarning
                    activities={[
                      ...pass.events.filter((event) => event.role === "ACTIVITY" && event.status !== "REJECTED").map((event) => ({ ...event, id: event.eventId })),
                      ...addable.filter((event) => event.role === "ACTIVITY" && picked.has(event.id)),
                    ]}
                    involving={picked}
                  />
                  <div className="flex gap-2">
                    <Button variant="primary" size="sm" loading={pending} onClick={() => add(pass)}>Add selected</Button>
                    <Button variant="secondary" size="sm" disabled={pending} onClick={() => { setAddingFor(null); setPicked(new Set()); }}>Close</Button>
                  </div>
                </div>
              ) : (
                <Button variant="secondary" size="sm" startIcon={<Plus />} className="self-start" onClick={() => { setAddingFor(pass.id); setPicked(new Set()); setError(null); }}>
                  Add events
                </Button>
              )
            ) : null}
          </Card>
        );
      })}

      <ConfirmationDialog
        open={Boolean(cancelTarget)}
        title="Cancel this place?"
        message={cancelTarget ? `Cancel ${cancelTarget.passName}'s place at “${cancelTarget.event.title}”? The place goes to the next person waiting.` : ""}
        confirmLabel="Cancel place"
        cancelLabel="Keep it"
        loading={pending}
        onCancel={() => setCancelTarget(null)}
        onConfirm={() => {
          const target = cancelTarget;
          setCancelTarget(null);
          if (!target) return;
          startTransition(async () => {
            const res = await manageCancelEventAction({ token, passId: target.passId, eventId: target.event.eventId });
            if (!res.ok) {
              showToast(res.error, "error");
              return;
            }
            showToast(`Cancelled ${target.passName}'s place at “${target.event.title}”`, "success");
            router.refresh();
          });
        }}
      />
    </div>
  );
}
