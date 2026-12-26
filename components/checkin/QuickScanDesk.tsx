"use client";

import { useCallback, useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Info, RotateCcw, X } from "lucide-react";
import { checkInToRoom, undoListCheckIn } from "@/app/actions/checkin-lists";
import { Button, IconButton } from "@/components/ui/button";
import { Switch } from "@/components/ui/choice";
import { Callout } from "@/components/ui/display";
import { Textarea } from "@/components/ui/field";
import { Tooltip } from "@/components/ui/menu";
import { CheckInQrScanner } from "@/components/checkin/CheckInQrScanner";
import { playRefusedFeedback, playSuccessFeedback } from "@/components/checkin/checkInFeedback";
import { cn } from "@/lib/cn";
import { formatTime, formatTimeRange } from "@/lib/format/datetime";
import { ROOM_LEAD_MINUTES, ROOM_REFRESH_MS, nextRoomSession, pickRoomSession, type RoomSessionWindow } from "@/lib/sessionCheckIn";

/*
 * A scan-only desk for session check-in (docs/SESSION_CHECK_IN.md):
 * - room mode at the signed-in desk or the PIN door station: each scan goes
 *   to the session running in the room now, worked out again on the server;
 * - one of the organiser's own lists the door station is allowed to use.
 * Undo is one tap away. Entry check-in is never changed from here.
 */

export type QuickScanTransport =
  | { kind: "desk"; organisationSlug: string; eventId: string }
  | { kind: "station"; organisationSlug: string; eventSlug: string };

export type QuickScanTarget =
  | { kind: "room"; room: { id: string; name: string }; windows: Array<RoomSessionWindow & { listId: string }> }
  | { kind: "list"; list: { id: string; name: string } };

type Result =
  | { kind: "success" | "already"; listId: string; listName: string; rsvpId: string; displayName: string; message: string; checkedInAt: string }
  | { kind: "refused"; message: string; needsForce: boolean; retry?: string };

type ScanData = { listId: string; listName: string; rsvpId: string; displayName: string; alreadyCheckedIn: boolean; checkedInAt: string; message: string };
type Answer = { ok: true; data: ScanData } | { ok: false; error: string; needsForce?: boolean };
type StationAnswer = { ok: boolean; error?: string; needsForce?: boolean; data?: ScanData };

async function stationPost(transport: Extract<QuickScanTransport, { kind: "station" }>, body: Record<string, unknown>): Promise<StationAnswer> {
  try {
    const response = await fetch("/api/check-in/station/lists", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ organisationSlug: transport.organisationSlug, eventSlug: transport.eventSlug, ...body }),
    });
    const json = (await response.json().catch(() => null)) as StationAnswer | null;
    if (!json) return { ok: false, error: response.status === 401 ? "Station access has expired. Reload and enter the PIN again." : "Check-in could not be completed." };
    return { ok: Boolean(json.ok), error: json.error, needsForce: json.needsForce, data: json.data };
  } catch {
    return { ok: false, error: "No connection. Session check-in needs a connection." };
  }
}

export function QuickScanDesk({ transport, target, timeZone, canOverride, serverNow }: {
  transport: QuickScanTransport;
  target: QuickScanTarget;
  timeZone: string;
  /** The server's clock when the page was rendered, so the first render matches (milliseconds; unused for a list). */
  serverNow: number;
  /** Whether the waitlist Override is offered (the desk always; the station only with its override switch). */
  canOverride: boolean;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [manual, setManual] = useState("");
  const [override, setOverride] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [now, setNow] = useState(serverNow);

  // Room mode moves on to the next session by itself, and picks up new delays.
  useEffect(() => {
    if (target.kind !== "room") return;
    // Catch up with the device clock straight after hydration, then every 15 seconds.
    const first = window.setTimeout(() => setNow(Date.now()), 0);
    const tick = window.setInterval(() => setNow(Date.now()), 15_000);
    const refresh = window.setInterval(() => router.refresh(), ROOM_REFRESH_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(tick);
      window.clearInterval(refresh);
    };
  }, [router, target.kind]);

  const running = target.kind === "room" ? pickRoomSession(target.windows, now) : null;
  const next = target.kind === "room" ? nextRoomSession(target.windows, now) : null;
  const heading = target.kind === "room" ? target.room.name : target.list.name;

  const submit = useCallback((rawInput: string, force: boolean) => {
    startTransition(async () => {
      let answer: Answer;
      if (transport.kind === "desk") {
        if (target.kind !== "room") return;
        const res = await checkInToRoom({ organisationSlug: transport.organisationSlug, eventId: transport.eventId, trackId: target.room.id, rawInput, force });
        answer = res.ok ? { ok: true, data: res.data! } : { ok: false, error: res.error, needsForce: res.needsForce };
      } else {
        const res = await stationPost(transport, { action: "checkIn", ...(target.kind === "room" ? { trackId: target.room.id } : { listId: target.list.id }), rawInput, force });
        answer = res.ok && res.data ? { ok: true, data: res.data } : { ok: false, error: res.error ?? "Check-in could not be completed.", needsForce: res.needsForce };
      }
      if (!answer.ok) {
        setResult({ kind: "refused", message: answer.error, needsForce: Boolean(answer.needsForce) && canOverride, retry: rawInput });
        playRefusedFeedback();
        return;
      }
      const data = answer.data;
      setResult({ kind: data.alreadyCheckedIn ? "already" : "success", listId: data.listId, listName: data.listName, rsvpId: data.rsvpId, displayName: data.displayName, message: data.message, checkedInAt: data.checkedInAt });
      setManual("");
      if (!data.alreadyCheckedIn) playSuccessFeedback();
    });
  }, [canOverride, target, transport]);

  const undo = useCallback((current: Extract<Result, { kind: "success" | "already" }>) => {
    startTransition(async () => {
      const res = transport.kind === "desk"
        ? await undoListCheckIn({ organisationSlug: transport.organisationSlug, eventId: transport.eventId, listId: current.listId, rsvpId: current.rsvpId })
        : await stationPost(transport, { action: "undo", listId: current.listId, rsvpId: current.rsvpId });
      if (!res.ok) {
        setResult({ kind: "refused", message: res.error ?? "Could not undo.", needsForce: false });
        return;
      }
      setResult(null);
    });
  }, [transport]);

  const onScan = useCallback((text: string) => {
    if (pending) return;
    submit(text, canOverride && override);
  }, [canOverride, override, pending, submit]);

  return (
    <div className="flex flex-col gap-5" data-testid="quick-scan-desk">
      <header className="flex flex-col gap-2 border-b border-line pb-5">
        <p className="text-sm font-semibold text-ink-muted">{target.kind === "room" ? "Room mode" : "Check-in list"}</p>
        <h2 className="break-words text-h4 text-ink">{heading}</h2>
        {target.kind === "room" ? (
          <div aria-live="polite" className="flex flex-col gap-1">
            {running ? (
              <p className="text-body-ui text-ink" data-testid="room-current">
                Now: <strong className="font-semibold">{running.title}</strong>{" "}
                <span className="text-ink-muted">({formatTimeRange(running.start, running.end, timeZone, { withZone: false })})</span>
              </p>
            ) : (
              <p className="text-body-ui text-ink-secondary" data-testid="room-current">Nothing is open for check-in here right now.</p>
            )}
            {next ? (
              <p className="text-caption text-ink-muted">
                Next: {next.title} at {formatTime(next.start, timeZone)} (scans open {ROOM_LEAD_MINUTES} minutes before)
              </p>
            ) : null}
          </div>
        ) : null}
      </header>

      <Callout tone="info">
        {target.kind === "room"
          ? "Each scan checks the guest in to the session running in this room now, from 15 minutes before it starts until it ends."
          : `Each scan checks the guest in to ${target.list.name}.`}
      </Callout>

      {canOverride ? (
        <div className="flex items-center gap-2.5 rounded-lg border border-line bg-canvas p-4">
          <Switch id="quick-scan-override" checked={override} onCheckedChange={setOverride} />
          <label htmlFor="quick-scan-override" className="text-label text-ink">Override waitlist</label>
          <Tooltip content="The same rule as entry: allows waitlisted guests only. Pending approval and declined registrations stay blocked.">
            <IconButton label="About override" size="sm"><Info /></IconButton>
          </Tooltip>
        </div>
      ) : null}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
        <div className="flex flex-col gap-5">
          <section aria-labelledby="quick-scan-title" className="flex flex-col gap-3">
            <h3 id="quick-scan-title" className="text-title text-ink">Scan QR</h3>
            <CheckInQrScanner onScan={onScan} disabled={pending} />
          </section>
          <section aria-labelledby="quick-manual-title" className="flex flex-col gap-3 rounded-lg border border-line bg-canvas p-4">
            <h3 id="quick-manual-title" className="text-title text-ink">Manual code</h3>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                if (manual.trim()) submit(manual, canOverride && override);
              }}
              className="flex flex-col gap-2.5"
            >
              <label htmlFor="quick-scan-manual" className="sr-only">Ticket URL or code</label>
              <Textarea id="quick-scan-manual" rows={2} placeholder="Ticket URL or code" value={manual} onChange={(event) => setManual(event.target.value)} disabled={pending} />
              <Button type="submit" variant="primary" disabled={pending || !manual.trim()} className="self-start">Check in</Button>
            </form>
          </section>
        </div>
        <div aria-live="polite" aria-atomic="true">
          {result ? <QuickResult result={result} timeZone={timeZone} pending={pending} onNext={() => setResult(null)} onUndo={undo} onForce={(retry) => submit(retry, true)} /> : null}
        </div>
      </div>
    </div>
  );
}

function QuickResult({ result, timeZone, pending, onNext, onUndo, onForce }: {
  result: Result;
  timeZone: string;
  pending: boolean;
  onNext: () => void;
  onUndo: (result: Extract<Result, { kind: "success" | "already" }>) => void;
  onForce: (retry: string) => void;
}) {
  if (result.kind === "refused") {
    return (
      <section data-testid="quick-result" className={cn("flex flex-col gap-3 rounded-xl p-6", result.needsForce ? "border-2 border-warning-solid bg-warning-bg text-warning-fg" : "bg-danger-bg text-danger-fg")}>
        <p className="text-[15px] font-semibold">{result.needsForce ? "On the waitlist" : "Not checked in"}</p>
        <p className="text-body-ui">{result.message}</p>
        <div className="flex flex-wrap gap-2">
          {result.needsForce && result.retry ? <Button size="sm" variant="primary" onClick={() => onForce(result.retry!)} disabled={pending}>Admit anyway</Button> : null}
          <Button size="sm" variant="secondary" startIcon={<X />} onClick={onNext}>Scan again</Button>
        </div>
      </section>
    );
  }
  const success = result.kind === "success";
  return (
    <section data-testid="quick-result" className={cn("flex flex-col gap-3 rounded-xl p-6", success ? "bg-success-solid text-white" : "bg-emphasis text-ink")}>
      <p className="text-[15px] font-semibold">{success ? `Checked in to ${result.listName} at ${formatTime(result.checkedInAt, timeZone)}` : result.message}</p>
      <p className="break-words font-display text-[30px] font-extrabold leading-none tracking-[-0.03em]">{result.displayName}</p>
      <div className="mt-1 flex flex-wrap gap-2">
        <Button size="sm" variant={success ? "inverse" : "secondary"} startIcon={<X />} onClick={onNext}>Next guest</Button>
        <Button size="sm" variant={success ? "inverse" : "quiet"} startIcon={<RotateCcw />} onClick={() => onUndo(result)} disabled={pending}>Undo</Button>
      </div>
    </section>
  );
}
