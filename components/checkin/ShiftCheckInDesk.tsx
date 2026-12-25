"use client";

import { useCallback, useState, useTransition } from "react";
import { LogOut, RotateCcw, Search, X } from "lucide-react";
import { lookupCrewShiftDesk, scanCrewShift, setCrewShiftAttendance } from "@/app/actions/crew-shifts";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/display";
import { Input, Textarea } from "@/components/ui/field";
import { useToast } from "@/components/feedback/ToastProvider";
import { CheckInQrScanner } from "@/components/checkin/CheckInQrScanner";
import { playRefusedFeedback, playSuccessFeedback } from "@/components/checkin/checkInFeedback";
import { cn } from "@/lib/cn";
import { formatTime } from "@/lib/format/datetime";
import { shiftWhen } from "@/lib/crewShifts";
import type { DeskShift, ShiftDeskLookupRow, ShiftDeskResult } from "@/lib/core/crewShifts";

/*
 * The check-in desk in shift mode (docs/VOLUNTEER_SHIFTS.md). Scanning a crew
 * ticket checks the crew member in to their current shift (from an hour
 * before it starts); scanning someone already on a shift offers check-out.
 * Entry check-in is never changed from here, and guest tickets are refused.
 */

type DeskState =
  | { kind: "result"; data: ShiftDeskResult }
  | { kind: "refused"; message: string };

export function ShiftCheckInDesk({ organisationSlug, eventId, timeZone }: { organisationSlug: string; eventId: string; timeZone: string }) {
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [manual, setManual] = useState("");
  const [state, setState] = useState<DeskState | null>(null);
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<ShiftDeskLookupRow[]>([]);
  const target = { organisationSlug, eventId };

  const scan = useCallback((input: { rawInput?: string; crewMemberId?: string }) => {
    startTransition(async () => {
      const res = await scanCrewShift({ organisationSlug, eventId, ...input });
      if (!res.ok || !res.data) {
        setState({ kind: "refused", message: res.ok ? "Something went wrong." : res.error });
        playRefusedFeedback();
        return;
      }
      setState({ kind: "result", data: res.data });
      setManual("");
      if (res.data.outcome === "checked-in") playSuccessFeedback();
    });
  }, [eventId, organisationSlug]);

  const attendance = useCallback((shift: DeskShift, action: "checkOut" | "undoCheckIn", name: string) => {
    startTransition(async () => {
      const res = await setCrewShiftAttendance({ organisationSlug, eventId, assignmentId: shift.assignmentId, action, surface: "desk" });
      if (!res.ok) {
        showToast(res.error, "error");
        return;
      }
      showToast(action === "checkOut" ? `${name} checked out of ${shift.title}` : `Shift check-in undone for ${name}`, "success");
      setState(null);
      setRows([]);
    });
  }, [eventId, organisationSlug, showToast]);

  const onScan = useCallback((text: string) => {
    if (!pending) scan({ rawInput: text });
  }, [pending, scan]);

  function runLookup() {
    if (query.trim().length < 2) {
      setRows([]);
      return;
    }
    startTransition(async () => {
      const res = await lookupCrewShiftDesk({ ...target, query });
      if (!res.ok) {
        showToast(res.error, "error");
        return;
      }
      setRows(res.data?.rows ?? []);
    });
  }

  return (
    <div className="flex flex-col gap-5">
      <header className="border-b border-line pb-5">
        <p className="text-sm font-semibold text-ink-muted">Check-in</p>
        <h2 className="text-h4 text-ink">Crew shifts</h2>
        <p className="text-sm text-ink-muted">Scan a crew ticket to check them in to their shift. Scan again, or use Check out, when they finish.</p>
      </header>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
        <div className="flex flex-col gap-5">
          <section aria-labelledby="shift-scan-title" className="flex flex-col gap-3">
            <h3 id="shift-scan-title" className="text-title text-ink">Scan crew ticket</h3>
            <CheckInQrScanner onScan={onScan} disabled={pending} />
          </section>
          <section aria-labelledby="shift-manual-title" className="flex flex-col gap-3 rounded-lg border border-line bg-canvas p-4">
            <h3 id="shift-manual-title" className="text-title text-ink">Manual code</h3>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                if (manual.trim()) scan({ rawInput: manual });
              }}
              className="flex flex-col gap-2.5"
            >
              <label htmlFor="shift-check-in-manual" className="sr-only">Crew ticket URL or code</label>
              <Textarea id="shift-check-in-manual" rows={2} placeholder="Crew ticket URL or code" value={manual} onChange={(event) => setManual(event.target.value)} disabled={pending} />
              <Button type="submit" variant="primary" disabled={pending || !manual.trim()} className="self-start">Check in to shift</Button>
            </form>
          </section>
        </div>

        <div className="flex flex-col gap-5">
          <div aria-live="polite" aria-atomic="true">
            {state ? <ResultPanel state={state} timeZone={timeZone} pending={pending} onNext={() => setState(null)} onAttendance={attendance} /> : null}
          </div>

          <section aria-labelledby="shift-search-title" className="flex flex-col gap-3 rounded-lg border border-line bg-canvas p-4">
            <h3 id="shift-search-title" className="text-title text-ink">Search crew</h3>
            <div className="flex gap-2">
              <label htmlFor="shift-check-in-search" className="sr-only">Name or email</label>
              <Input
                id="shift-check-in-search"
                placeholder="Name or email"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    runLookup();
                  }
                }}
              />
              <Button variant="primary" startIcon={<Search />} onClick={runLookup} disabled={pending}>Search</Button>
            </div>
            {rows.length > 0 ? (
              <ul aria-label="Crew search results" className="flex flex-col divide-y divide-line">
                {rows.map((row) => (
                  <li key={row.crewMemberId} className="flex flex-wrap items-center gap-3 py-2.5">
                    <div className="min-w-0 flex-1">
                      <p className="wrap-anywhere text-[15px] font-semibold text-ink">{row.name}</p>
                      <p className="text-sm text-ink-muted wrap-anywhere">
                        {row.current ? `${row.state === "none" ? "Next: " : ""}${row.current.title} · ${shiftWhen(row.current.startsAt, row.current.endsAt, timeZone)}` : "No upcoming shifts"}
                      </p>
                    </div>
                    {row.state === "on-shift" ? <Chip size="sm" tone="success">On shift</Chip> : null}
                    <Button size="sm" variant={row.state === "due" ? "primary" : "secondary"} onClick={() => scan({ crewMemberId: row.crewMemberId })} disabled={pending} aria-label={`Check ${row.name} in to their shift`}>
                      {row.state === "on-shift" ? "Open" : "Check in"}
                    </Button>
                  </li>
                ))}
              </ul>
            ) : null}
          </section>
        </div>
      </div>
    </div>
  );
}

function ResultPanel({ state, timeZone, pending, onNext, onAttendance }: {
  state: DeskState;
  timeZone: string;
  pending: boolean;
  onNext: () => void;
  onAttendance: (shift: DeskShift, action: "checkOut" | "undoCheckIn", name: string) => void;
}) {
  if (state.kind === "refused") {
    return (
      <section data-testid="shift-result" className="flex flex-col gap-3 rounded-xl bg-danger-bg p-6 text-danger-fg">
        <p className="text-[15px] font-semibold">Not checked in</p>
        <p className="text-body-ui">{state.message}</p>
        <Button size="sm" variant="secondary" startIcon={<X />} onClick={onNext} className="self-start">Scan again</Button>
      </section>
    );
  }
  const { data } = state;
  const { crewMember, shift, next } = data;
  const success = data.outcome === "checked-in";
  const headline = success && shift
    ? `Checked in to ${shift.title} at ${formatTime(shift.checkedInAt ?? new Date().toISOString(), timeZone)}`
    : data.outcome === "on-shift" && shift
      ? `On ${shift.title} since ${formatTime(shift.checkedInAt ?? shift.startsAt, timeZone)}`
      : next
        ? `No shift now. Next: ${next.title}, ${shiftWhen(next.startsAt, next.endsAt, timeZone)}`
        : "No shift now, and no upcoming shifts.";
  return (
    <section data-testid="shift-result" className={cn("flex flex-col gap-3 rounded-xl p-6", success ? "bg-success-solid text-white" : "bg-emphasis text-ink")}>
      <p className="text-[15px] font-semibold">{headline}</p>
      <p className="break-words font-display text-[30px] font-extrabold leading-none tracking-[-0.03em]">{crewMember.name}</p>
      <p className="text-sm opacity-90">
        {[crewMember.role, shift?.place, crewMember.foodPreference ? `Food: ${crewMember.foodPreference}` : null].filter(Boolean).join(" · ")}
      </p>
      <div className="mt-1 flex flex-wrap gap-2">
        <Button size="sm" variant={success ? "inverse" : "secondary"} startIcon={<X />} onClick={onNext}>Next</Button>
        {data.outcome === "on-shift" && shift ? (
          <Button size="sm" variant="primary" startIcon={<LogOut />} onClick={() => onAttendance(shift, "checkOut", crewMember.name)} disabled={pending}>Check out</Button>
        ) : null}
        {success && shift ? (
          <Button size="sm" variant="inverse" startIcon={<RotateCcw />} onClick={() => onAttendance(shift, "undoCheckIn", crewMember.name)} disabled={pending}>Undo</Button>
        ) : null}
      </div>
    </section>
  );
}
