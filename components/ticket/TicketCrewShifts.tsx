"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, CalendarClock, MapPin } from "lucide-react";
import { signUpForCrewShift, withdrawFromCrewShift } from "@/app/actions/crew-shifts";
import { Button } from "@/components/ui/button";
import { Callout, Chip } from "@/components/ui/display";
import { formatTime } from "@/lib/format/datetime";
import { shiftWhen } from "@/lib/crewShifts";
import type { TicketShift, TicketShifts } from "@/lib/core/crewShifts";

/**
 * My shifts on a crew ticket (docs/VOLUNTEER_SHIFTS.md), and the open shifts
 * a crew member can sign up for when the organisers allow it. The ticket
 * token is the capability; an account-linked ticket also needs that account
 * signed in (`canAct`), exactly as the server checks.
 */
export function TicketCrewShifts({ ticketToken, shifts, canAct, now }: { ticketToken: string; shifts: TicketShifts; canAct: boolean; now: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const { timezone } = shifts;

  function act(kind: "signup" | "withdraw", shiftId: string) {
    setBusyId(shiftId);
    setMessage(null);
    startTransition(async () => {
      const res = kind === "signup" ? await signUpForCrewShift({ ticketToken, shiftId }) : await withdrawFromCrewShift({ ticketToken, shiftId });
      setBusyId(null);
      if (!res.ok) {
        setMessage({ tone: "danger", text: res.error });
        return;
      }
      const title = res.data?.shiftTitle ?? "the shift";
      setMessage({ tone: "success", text: kind === "signup" ? `You're on ${title}.` : `You've withdrawn from ${title}.` });
      router.refresh();
    });
  }

  if (shifts.myShifts.length === 0 && !shifts.openShifts) return null;
  return (
    <section aria-labelledby="ticket-shifts-title" className="flex flex-col gap-3 rounded-xl border border-line bg-canvas p-5">
      <h2 id="ticket-shifts-title" className="text-title text-ink">My shifts</h2>
      <div aria-live="polite">{message ? <Callout tone={message.tone} role={message.tone === "danger" ? "alert" : "status"}>{message.text}</Callout> : null}</div>
      {shifts.myShifts.length === 0 ? (
        <p className="text-body-ui text-ink-muted">You have no shifts yet.</p>
      ) : (
        <ul aria-label="My shifts" className="flex flex-col divide-y divide-line">
          {shifts.myShifts.map((shift) => (
            <li key={shift.id} className="flex flex-col gap-1.5 py-3">
              <ShiftSummary shift={shift} timezone={timezone} now={now} />
              <div className="flex flex-wrap items-center gap-2">
                {shift.checkedOutAt ? (
                  <Chip size="sm" tone="neutral">Checked out {formatTime(shift.checkedOutAt, timezone)}</Chip>
                ) : shift.checkedInAt ? (
                  <Chip size="sm" tone="success">Checked in {formatTime(shift.checkedInAt, timezone)}</Chip>
                ) : null}
                {shift.canWithdraw && canAct ? (
                  <Button size="sm" variant="quiet" loading={pending && busyId === shift.id} disabled={pending} onClick={() => act("withdraw", shift.id)} aria-label={`Withdraw from ${shift.title}`}>
                    Withdraw
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
      {shifts.openShifts ? (
        <div className="flex flex-col gap-2 border-t border-line pt-3">
          <h3 className="text-label text-ink">Open shifts</h3>
          {!canAct ? (
            <Callout tone="info">Sign in to the account you registered with to sign up for shifts.</Callout>
          ) : shifts.openShifts.length === 0 ? (
            <p className="text-body-ui text-ink-muted">No shifts need people right now.</p>
          ) : (
            <ul aria-label="Open shifts" className="flex flex-col divide-y divide-line">
              {shifts.openShifts.map((shift) => (
                <li key={shift.id} className="flex flex-col gap-1.5 py-3">
                  <ShiftSummary shift={shift} timezone={timezone} now={now} />
                  <div className="flex flex-wrap items-center gap-2">
                    <Chip size="sm" tone="outline">{shift.placesLeft === 1 ? "1 place left" : `${shift.placesLeft} places left`}</Chip>
                    {shift.clash ? (
                      <Chip size="sm" tone="warning" icon={<AlertTriangle />}>Overlaps one of your shifts</Chip>
                    ) : (
                      <Button size="sm" variant="secondary" loading={pending && busyId === shift.id} disabled={pending} onClick={() => act("signup", shift.id)} aria-label={`Sign up for ${shift.title}`}>
                        Sign up
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </section>
  );
}

function ShiftSummary({ shift, timezone, now }: { shift: TicketShift; timezone: string; now: string }) {
  return (
    <div className="min-w-0">
      <p className="wrap-anywhere font-semibold text-ink">{shift.title}</p>
      <p className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-caption text-ink-secondary">
        <span className="inline-flex items-center gap-1"><CalendarClock aria-hidden className="size-3.5" />{shiftWhen(shift.startsAt, shift.endsAt, timezone, now)}</span>
        {shift.place ? <span className="inline-flex min-w-0 items-center gap-1"><MapPin aria-hidden className="size-3.5 shrink-0" /><span className="wrap-anywhere">{shift.place}</span></span> : null}
        {shift.role ? <span className="wrap-anywhere">{shift.role}</span> : null}
      </p>
      {shift.description ? <p className="mt-1 whitespace-pre-line wrap-anywhere text-caption text-ink-muted">{shift.description}</p> : null}
    </div>
  );
}
