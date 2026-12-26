"use client";

import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/display";

/**
 * One email preference switch (docs/EMAIL_PREFERENCES.md), shared by the
 * preferences page and Account → Email preferences.
 *
 * - `subscribed`: the emails arrive; offers Unsubscribe.
 * - `stopped`: offers Subscribe again.
 * - `partial`: some of an organisation's emails are stopped; offers both.
 * - `covered`: this event's emails are stopped by an organisation-wide
 *   choice, which has to be changed instead.
 */
export type PreferenceRowState = "subscribed" | "stopped" | "partial" | "covered";

const STATUS: Record<PreferenceRowState, { label: string; tone: "success" | "neutral" | "warning" }> = {
  subscribed: { label: "Subscribed", tone: "success" },
  stopped: { label: "Unsubscribed", tone: "neutral" },
  partial: { label: "Partly unsubscribed", tone: "warning" },
  covered: { label: "Unsubscribed", tone: "neutral" },
};

export function PreferenceRow({
  title,
  description,
  state,
  pending,
  onChange,
  stopName,
  startName,
  stopLabel = "Unsubscribe",
  startLabel = "Subscribe again",
}: {
  title: ReactNode;
  description?: ReactNode;
  state: PreferenceRowState;
  pending: boolean;
  onChange: (subscribed: boolean) => void;
  /** Each button's accessible name: its visible label and what it changes ("Unsubscribe from Launch Night emails"). */
  stopName: string;
  startName: string;
  stopLabel?: string;
  startLabel?: string;
}) {
  const status = STATUS[state];
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0">
        <p className="wrap-anywhere text-label text-ink">{title}</p>
        {description ? <p className="mt-0.5 text-caption text-ink-muted">{description}</p> : null}
        <div className="mt-1.5">
          <Chip size="sm" tone={status.tone}>{status.label}</Chip>
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap gap-2">
        {state === "subscribed" || state === "partial" ? (
          <Button size="sm" variant="secondary" disabled={pending} aria-label={stopName} onClick={() => onChange(false)}>
            {stopLabel}
          </Button>
        ) : null}
        {state === "stopped" || state === "partial" ? (
          <Button size="sm" variant="secondary" disabled={pending} aria-label={startName} onClick={() => onChange(true)}>
            {startLabel}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
