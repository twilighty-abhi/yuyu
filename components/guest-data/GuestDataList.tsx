"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { cancelGuestBookingAction, cancelGuestRegistrationAction, removeGuestDetailsAction } from "@/app/actions/guest-data";
import { Button } from "@/components/ui/button";
import { Callout, Card, Chip, EmptyState, SectionHeading } from "@/components/ui/display";
import { ConfirmDialog } from "@/components/ui/dialog";

/*
 * The list on /my-data/:token (docs/ACCOUNT_DELETION.md#guests-without-an-account).
 * Every change asks for confirmation first, then refreshes the list from the
 * server; the server decides what each row allows.
 */

export type GuestDataRegistrationRow = {
  id: string;
  title: string;
  organisationName: string;
  when: string;
  statusLabel: string | null;
  children: string[];
  action: "cancel" | "remove" | "crew" | "staff_pass" | "speaker_ticket" | "declined" | "checked_in";
};

export type GuestDataBookingRow = {
  id: string;
  title: string;
  organisationName: string;
  when: string;
  people: number;
  registrations: number;
  action: "cancel" | "remove";
};

type Pending =
  | { kind: "cancel-registration"; row: GuestDataRegistrationRow }
  | { kind: "cancel-booking"; row: GuestDataBookingRow }
  | { kind: "remove"; rsvpIds: string[]; bookingIds: string[]; label: string };

const NOTES: Record<"crew" | "staff_pass" | "speaker_ticket" | "declined" | "checked_in", string> = {
  crew: "You're on this event's crew. Ask the organisers to remove you.",
  staff_pass: "A sponsor's staff pass. Ask the sponsor or the organisers to remove it. You can remove your details after the event ends.",
  speaker_ticket: "Your speaker ticket. Ask the organisers if you can no longer speak. You can remove your details after the event ends.",
  declined: "Declined by the organisers. Ask them if you want it removed.",
  checked_in: "You've checked in. You can remove your details after the event ends.",
};

function namesList(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

export function GuestDataList({ token, registrations, bookings }: { token: string; registrations: GuestDataRegistrationRow[]; bookings: GuestDataBookingRow[] }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [confirming, setConfirming] = useState<Pending | null>(null);
  const [message, setMessage] = useState<{ tone: "success" | "danger"; text: string } | null>(null);

  const upcoming = registrations.filter((row) => row.action !== "remove");
  const past = registrations.filter((row) => row.action === "remove");
  const upcomingBookings = bookings.filter((row) => row.action === "cancel");
  const pastBookings = bookings.filter((row) => row.action === "remove");
  const removable = past.length + pastBookings.length;

  function run(item: Pending) {
    setMessage(null);
    startTransition(async () => {
      try {
        if (item.kind === "cancel-registration") {
          const result = await cancelGuestRegistrationAction({ token, rsvpId: item.row.id });
          setMessage(result.ok ? { tone: "success", text: `Your registration for ${item.row.title} was cancelled.` } : { tone: "danger", text: result.error });
        } else if (item.kind === "cancel-booking") {
          const result = await cancelGuestBookingAction({ token, bookingId: item.row.id });
          if (!result.ok) setMessage({ tone: "danger", text: result.error });
          else {
            const { cancelled = 0, kept = [] } = result.data ?? {};
            setMessage({ tone: "success", text: kept.length > 0 ? `Cancelled ${cancelled} registration${cancelled === 1 ? "" : "s"}. Kept because of check-ins: ${kept.join(", ")}.` : `Your booking for ${item.row.title} was cancelled.` });
          }
        } else {
          const result = await removeGuestDetailsAction({ token, rsvpIds: item.rsvpIds, bookingIds: item.bookingIds });
          const count = result.ok ? (result.data?.registrations ?? 0) + (result.data?.bookings ?? 0) : 0;
          setMessage(result.ok ? { tone: "success", text: `Your details were removed from ${count} registration${count === 1 ? "" : "s"}.` } : { tone: "danger", text: result.error });
        }
      } catch {
        setMessage({ tone: "danger", text: "This is temporarily unavailable. Please try again." });
      }
      setConfirming(null);
      router.refresh();
    });
  }

  if (registrations.length === 0 && bookings.length === 0) {
    return (
      <div className="flex flex-col gap-4">
        {message ? <Callout tone={message.tone} role={message.tone === "danger" ? "alert" : "status"}>{message.text}</Callout> : null}
        <EmptyState title="Nothing left to show" mood="waiting">
          There are no registrations made with this address without an account. Registrations made while signed in are in your account settings.
        </EmptyState>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      {message ? <Callout tone={message.tone} role={message.tone === "danger" ? "alert" : "status"}>{message.text}</Callout> : null}

      {upcoming.length + upcomingBookings.length > 0 ? (
        <section className="flex flex-col gap-3" aria-labelledby="guest-data-upcoming">
          <SectionHeading title={<span id="guest-data-upcoming">Upcoming</span>} description="Cancelling gives your place to the next person waiting. It can't be undone." />
          <ul className="flex flex-col gap-2.5">
            {upcoming.map((row) => (
              <li key={row.id}>
                <Card padding="sm" className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <p className="text-body font-semibold wrap-anywhere text-ink">{row.title}</p>
                    <p className="text-caption text-ink-muted">{row.organisationName} · {row.when}</p>
                    {row.children.length > 0 ? <p className="text-caption text-ink-muted">With {namesList(row.children)}</p> : null}
                    {row.statusLabel ? <Chip size="sm" className="self-start">{row.statusLabel}</Chip> : null}
                    {row.action === "crew" || row.action === "staff_pass" || row.action === "speaker_ticket" || row.action === "declined" || row.action === "checked_in" ? <p className="text-caption text-ink-secondary">{NOTES[row.action]}</p> : null}
                  </div>
                  {row.action === "cancel" ? (
                    <Button variant="secondary" size="sm" className="shrink-0" disabled={pending} onClick={() => setConfirming({ kind: "cancel-registration", row })}>
                      Cancel registration
                    </Button>
                  ) : null}
                </Card>
              </li>
            ))}
            {upcomingBookings.map((row) => (
              <li key={row.id}>
                <Card padding="sm" className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <p className="text-body font-semibold wrap-anywhere text-ink">{row.title}</p>
                    <p className="text-caption text-ink-muted">{row.organisationName} · {row.when}</p>
                    <p className="text-caption text-ink-muted">Booking for {row.people} {row.people === 1 ? "person" : "people"} · {row.registrations} registration{row.registrations === 1 ? "" : "s"}</p>
                  </div>
                  <Button variant="secondary" size="sm" className="shrink-0" disabled={pending || row.registrations === 0} onClick={() => setConfirming({ kind: "cancel-booking", row })}>
                    Cancel booking
                  </Button>
                </Card>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {removable > 0 ? (
        <section className="flex flex-col gap-3" aria-labelledby="guest-data-past">
          <SectionHeading
            title={<span id="guest-data-past">Past</span>}
            description="Removing your details keeps the registration in the event's numbers but replaces your name and email address and deletes your answers. It can't be undone."
            action={
              removable > 1 ? (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={pending}
                  onClick={() => setConfirming({ kind: "remove", rsvpIds: past.map((row) => row.id), bookingIds: pastBookings.map((row) => row.id), label: `all ${removable} past registrations` })}
                >
                  Remove all my details
                </Button>
              ) : undefined
            }
          />
          <ul className="flex flex-col gap-2.5">
            {past.map((row) => (
              <li key={row.id}>
                <Card padding="sm" className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <p className="text-body font-semibold wrap-anywhere text-ink">{row.title}</p>
                    <p className="text-caption text-ink-muted">{row.organisationName} · {row.when}</p>
                    {row.children.length > 0 ? <p className="text-caption text-ink-muted">With {namesList(row.children)}</p> : null}
                  </div>
                  <Button variant="secondary" size="sm" className="shrink-0" disabled={pending} onClick={() => setConfirming({ kind: "remove", rsvpIds: [row.id], bookingIds: [], label: row.title })}>
                    Remove my details
                  </Button>
                </Card>
              </li>
            ))}
            {pastBookings.map((row) => (
              <li key={row.id}>
                <Card padding="sm" className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <p className="text-body font-semibold wrap-anywhere text-ink">{row.title}</p>
                    <p className="text-caption text-ink-muted">{row.organisationName} · {row.when}</p>
                    <p className="text-caption text-ink-muted">Booking for {row.people} {row.people === 1 ? "person" : "people"}</p>
                  </div>
                  <Button variant="secondary" size="sm" className="shrink-0" disabled={pending} onClick={() => setConfirming({ kind: "remove", rsvpIds: [], bookingIds: [row.id], label: row.title })}>
                    Remove my details
                  </Button>
                </Card>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <ConfirmDialog
        open={confirming !== null}
        loading={pending}
        title={
          confirming?.kind === "remove"
            ? "Remove your details?"
            : confirming?.kind === "cancel-booking"
              ? "Cancel this booking?"
              : "Cancel this registration?"
        }
        message={
          confirming?.kind === "remove"
            ? `Your name, email address and answers will be removed from ${confirming.label}. This can't be undone.`
            : confirming?.kind === "cancel-booking"
              ? `Every registration in your booking for ${confirming.row.title} that hasn't checked in will be cancelled, for everyone in the booking.`
              : confirming?.kind === "cancel-registration"
                ? `Your registration for ${confirming.row.title} will be cancelled${confirming.row.children.length > 0 ? `, with ${namesList(confirming.row.children)}'s` : ""}.`
                : undefined
        }
        confirmLabel={confirming?.kind === "remove" ? "Remove my details" : "Cancel it"}
        cancelLabel="Keep it"
        onConfirm={() => confirming && run(confirming)}
        onCancel={() => setConfirming(null)}
      />
    </div>
  );
}
