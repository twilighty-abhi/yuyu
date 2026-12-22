"use client";

import { AlertTriangle, Ban, Check, Info, ScanLine, Undo2, UserPlus, UserX } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { FAST_SCAN_TITLES, fastScanCountLabel, type FastScanOutcome } from "@/components/checkin/fastScan";

export type FastScanResult = {
  outcome: FastScanOutcome;
  /** The person's name, when the scan resolved to someone. */
  name: string | null;
  /** A second line: the reason, the count when full, or the day. */
  detail: string | null;
  /** Set when this scan's check-in can be undone. */
  rsvpId: string | null;
};

const STYLES: Record<FastScanOutcome, { className: string; icon: ReactNode }> = {
  "checked-in": { className: "bg-success-solid text-white", icon: <Check /> },
  added: { className: "bg-primary text-on-primary", icon: <UserPlus /> },
  already: { className: "bg-emphasis text-ink", icon: <Info /> },
  full: { className: "bg-danger-solid text-white", icon: <Ban /> },
  "not-registered": { className: "bg-brand-marigold text-ink", icon: <UserX /> },
  error: { className: "border-2 border-danger-border bg-danger-bg text-danger-fg", icon: <AlertTriangle /> },
};

/**
 * The fast scan screen: the event name and live count always on top, then a
 * large result for about a second (colour, icon and words, so it never relies
 * on colour alone), then "Ready to scan". Undo stays available for the last
 * check-in until the next scan.
 */
export function FastScanStatus({ eventTitle, checkedIn, of, showing, last, pending, onUndo, offline }: {
  eventTitle: string;
  checkedIn: number;
  /** The capacity for walk-in events, else the confirmed guests; null hides "of". */
  of: number | null;
  /** The result on screen now, or null when ready. */
  showing: FastScanResult | null;
  /** The last check-in this device made, for Undo. */
  last: FastScanResult | null;
  pending: boolean;
  onUndo: (rsvpId: string) => void;
  offline: boolean;
}) {
  const style = showing ? STYLES[showing.outcome] : null;
  return (
    <section aria-label="Fast scan" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="min-w-0 break-words text-[17px] font-bold text-ink">{eventTitle}</p>
        <p className="font-display text-[22px] font-extrabold text-ink" aria-live="polite">
          {fastScanCountLabel(checkedIn, of)}
        </p>
      </div>
      <div
        role="status"
        aria-live="assertive"
        aria-atomic="true"
        className={cn(
          "flex min-h-[176px] flex-col items-center justify-center gap-2 rounded-2xl p-6 text-center",
          style ? style.className : "border-2 border-dashed border-line bg-subtle text-ink-secondary",
          showing && "motion-safe:animate-[yy-fast-scan-in_160ms_ease-out]",
        )}
      >
        <span aria-hidden className="[&_svg]:size-12">{style ? style.icon : <ScanLine />}</span>
        <p className="font-display text-[30px] font-extrabold leading-tight">
          {showing ? FAST_SCAN_TITLES[showing.outcome] : pending ? "Checking…" : "Ready to scan"}
        </p>
        {showing?.name ? <p className="break-words text-[22px] font-bold leading-tight">{showing.name}</p> : null}
        {showing?.detail ? <p className="text-[15px] font-semibold opacity-90">{showing.detail}</p> : null}
        {!showing && offline ? <p className="text-sm">Offline: registered guests check in from the saved list. Walk-ins need a connection.</p> : null}
      </div>
      {last?.rsvpId ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-canvas px-4 py-2.5">
          <p className="min-w-0 truncate text-sm text-ink">
            Last check-in: <span className="font-semibold">{last.name}</span> · {FAST_SCAN_TITLES[last.outcome].toLowerCase()}
          </p>
          <Button size="sm" variant="secondary" startIcon={<Undo2 />} onClick={() => onUndo(last.rsvpId!)} disabled={pending || offline}>
            Undo last scan
          </Button>
        </div>
      ) : null}
    </section>
  );
}
