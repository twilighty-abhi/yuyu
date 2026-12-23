"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, Plus, Printer, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Callout, Card, Chip, type ChipTone } from "@/components/ui/display";
import { CheckboxCard } from "@/components/ui/choice";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { useToast } from "@/components/feedback/ToastProvider";
import { manageAddEventsAction, manageCancelEventAction, manageCancelManyAction } from "@/app/actions/group-passes";
import { OverlapWarning } from "@/components/group-passes/OverlapWarning";
import { namesList } from "@/components/attendees/familyText";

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

/** `isChild`: a child the contact registered; `isContact`: the contact's own pass (docs/EVENT_GROUPS.md, "Registering children"). */
export type ManagePassItem = { id: string; name: string; isChild?: boolean; isContact?: boolean; passHref: string; events: ManageEvent[] };
export type ManageOpenEvent = { id: string; title: string; role: "MAIN_ENTRY" | "ACTIVITY"; when: string; startDateTime: string; endDateTime: string; full: boolean };

function statusOf(event: ManageEvent): { label: string; tone: ChipTone } {
  if (event.checkedInLabel) return { label: event.checkedInLabel, tone: "success" };
  if (event.status === "CONFIRMED") return { label: "Confirmed", tone: "success" };
  if (event.status === "WAITLISTED") return { label: "Waitlisted", tone: "warning" };
  if (event.status === "PENDING_APPROVAL") return { label: "Waiting for approval", tone: "neutral" };
  return { label: "Not confirmed", tone: "danger" };
}

/** What "cancel many" applies to: one person's events, or the whole booking. */
type CancelManyTarget = { passId?: string; title: string; message: string; label: string };

/**
 * The booking manage page's controls (docs/EVENT_GROUPS.md): cancel one
 * person's place at one event, all of one person's events, or the whole
 * booking; add events for one person; print every pass. The manage token in
 * the URL is the capability; the server re-checks every change.
 */
export function ManageBooking({ token, passes, openEvents, printHref }: { token: string; passes: ManagePassItem[]; openEvents: ManageOpenEvent[]; printHref: string | null }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  // `children`: the contact's children holding the same event, cancelled with the contact's place.
  const [cancelTarget, setCancelTarget] = useState<{ passId: string; passName: string; event: ManageEvent; children: string[]; notice?: string } | null>(null);
  const family = passes.some((pass) => pass.isChild);
  /** Children still holding (and not checked in to) this event, for a cancellation of the contact's place. */
  const childrenAt = (pass: ManagePassItem, eventId: string) =>
    pass.isContact && family
      ? passes.filter((other) => other.isChild && other.events.some((event) => event.eventId === eventId && !event.checkedInLabel && event.status !== "REJECTED")).map((other) => other.name)
      : [];
  const [cancelMany, setCancelMany] = useState<CancelManyTarget | null>(null);
  const cancellable = (pass: ManagePassItem) => pass.events.some((event) => !event.checkedInLabel);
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
      {printHref ? (
        <Link href={printHref} className="inline-flex items-center gap-2 self-start text-sm font-semibold underline underline-offset-4">
          <Printer aria-hidden className="size-4" />
          Print all passes
        </Link>
      ) : null}
      {passes.map((pass) => {
        const held = new Set(pass.events.map((event) => event.eventId));
        const addable = openEvents.filter((event) => !held.has(event.id));
        const adding = addingFor === pass.id;
        return (
          <Card key={pass.id} as="section" padding="lg" aria-labelledby={`pass-${pass.id}-title`} className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id={`pass-${pass.id}-title`} className="flex flex-wrap items-center gap-2 text-h4 text-ink">
                <span className="min-w-0 break-words">{pass.name}</span>
                {pass.isChild ? <Chip size="sm">Child</Chip> : null}
              </h2>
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
                        <Button variant="quiet" size="sm" startIcon={<X />} disabled={pending} aria-label={`Cancel ${pass.name}'s place at ${event.title}`} onClick={() => setCancelTarget({ passId: pass.id, passName: pass.name, event, children: childrenAt(pass, event.eventId) })}>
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
            {passes.length > 1 && cancellable(pass) ? (
              <Button
                variant="dangerQuiet"
                size="sm"
                className="self-start"
                disabled={pending}
                onClick={() =>
                  setCancelMany(
                    pass.isContact && family
                      ? {
                          // The parent's places take the children's along: the whole family is cancelled.
                          passId: pass.id,
                          title: "Cancel the whole family?",
                          message: `${pass.name} registered ${namesList(passes.filter((other) => other.isChild).map((other) => other.name))}, so cancelling ${pass.name}'s places cancels every place in this registration, the children's too. Each place goes to the next person waiting. Places already checked in to stay.`,
                          label: "Cancel everyone's places",
                        }
                      : {
                          passId: pass.id,
                          title: `Cancel all of ${pass.name}'s events?`,
                          message: `Cancel every place ${pass.name} holds? Each place goes to the next person waiting. Events ${pass.name} has already checked in to stay. Everyone else in the booking keeps their places.`,
                          label: `Cancel ${pass.name}'s places`,
                        },
                  )
                }
              >
                {pass.isContact && family ? "Cancel the whole family" : <>Cancel all of {pass.name}&apos;s events</>}
              </Button>
            ) : null}
          </Card>
        );
      })}

      {passes.some(cancellable) ? (
        <div className="flex flex-col gap-2 rounded-lg border border-line p-4">
          <h2 className="text-label text-ink">Cancel the whole booking</h2>
          <p className="text-caption text-ink-muted">Cancels every place for everyone in this booking. Places already checked in to stay.</p>
          <Button
            variant="danger"
            size="sm"
            className="self-start"
            disabled={pending}
            onClick={() =>
              setCancelMany({
                title: "Cancel the whole booking?",
                message: `Cancel every place for ${passes.length === 1 ? passes[0]!.name : `all ${passes.length} people`} in this booking? Each place goes to the next person waiting. This can't be undone, but you can register again for events that still have places.`,
                label: "Cancel booking",
              })
            }
          >
            Cancel the whole booking
          </Button>
        </div>
      ) : null}

      <ConfirmationDialog
        open={Boolean(cancelMany)}
        title={cancelMany?.title ?? ""}
        message={cancelMany?.message ?? ""}
        confirmLabel={cancelMany?.label ?? "Cancel"}
        cancelLabel="Keep them"
        loading={pending}
        onCancel={() => setCancelMany(null)}
        onConfirm={() => {
          const target = cancelMany;
          setCancelMany(null);
          if (!target) return;
          startTransition(async () => {
            const res = await manageCancelManyAction({ token, ...(target.passId ? { passId: target.passId } : {}) });
            if (!res.ok) {
              showToast(res.error, "error");
              return;
            }
            const { cancelled, kept } = res.data;
            const done = cancelled === 1 ? "Cancelled 1 place." : `Cancelled ${cancelled} places.`;
            showToast(kept.length ? `${done} Kept: ${kept.join(", ")}.` : done, kept.length ? "info" : "success");
            router.refresh();
          });
        }}
      />

      <ConfirmationDialog
        open={Boolean(cancelTarget)}
        title={cancelTarget?.children.length || cancelTarget?.notice ? "Cancel these places?" : "Cancel this place?"}
        message={
          cancelTarget
            ? cancelTarget.notice
              ? cancelTarget.notice
              : cancelTarget.children.length > 0
                ? `Cancel ${cancelTarget.passName}'s place at “${cancelTarget.event.title}”? ${namesList(cancelTarget.children)} ${cancelTarget.children.length === 1 ? "was" : "were"} registered with ${cancelTarget.passName}, so ${cancelTarget.children.length === 1 ? "their place there is" : "their places there are"} cancelled too. Each place goes to the next person waiting.`
                : `Cancel ${cancelTarget.passName}'s place at “${cancelTarget.event.title}”? The place goes to the next person waiting.`
            : ""
        }
        confirmLabel={cancelTarget?.children.length || cancelTarget?.notice ? "Cancel places" : "Cancel place"}
        cancelLabel="Keep it"
        loading={pending}
        onCancel={() => setCancelTarget(null)}
        onConfirm={() => {
          const target = cancelTarget;
          setCancelTarget(null);
          if (!target) return;
          startTransition(async () => {
            const withChildren = target.children.length > 0 || Boolean(target.notice);
            const res = await manageCancelEventAction({ token, passId: target.passId, eventId: target.event.eventId, ...(withChildren ? { withChildren: true } : {}) });
            if (!res.ok) {
              // Children joined this event since the page loaded: show the server's list and ask again.
              if (res.code === "HAS_CHILDREN" && !withChildren) {
                setCancelTarget({ ...target, notice: res.error });
                return;
              }
              showToast(res.error, "error");
              return;
            }
            showToast(withChildren ? `Cancelled the family's places at “${target.event.title}”` : `Cancelled ${target.passName}'s place at “${target.event.title}”`, "success");
            router.refresh();
          });
        }}
      />
    </div>
  );
}
