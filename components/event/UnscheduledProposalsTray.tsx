"use client";

import { useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { CalendarPlus, Inbox } from "lucide-react";
import { scheduleProposalAction } from "@/app/actions/proposal-decisions";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button } from "@/components/ui/button";
import { Callout, Chip } from "@/components/ui/display";
import { Dropdown, Field, Input } from "@/components/ui/field";
import { defaultSessionMinutes } from "@/lib/proposalDecisions";
import { zonedDatetimeLocalValue, zonedInputToIso } from "@/lib/timeZone";

export type TrayProposal = {
  id: string;
  title: string;
  status: "ACCEPTED" | "CONFIRMED";
  formatName: string | null;
  durationMinutes: number | null;
  speakerNames: string[];
};

type Props = {
  organisationSlug: string;
  eventId: string;
  timeZone: string;
  /** ISO start of the event: the default start for a placed session. */
  eventStart: string;
  tracks: Array<{ id: string; name: string }>;
  proposals: TrayProposal[];
};

/**
 * The schedule editor's **Unscheduled** tray (docs/SPEAKER_CALL.md,
 * "Placing accepted talks"): accepted and confirmed proposals without a
 * session. Placing one creates a draft session in the chosen track and time,
 * with the confirmed speaker attached; organisers publish it when ready.
 */
export function UnscheduledProposalsTray({ organisationSlug, eventId, timeZone, eventStart, tracks, proposals }: Props) {
  const router = useRouter();
  const { showToast } = useToast();
  const [busy, startTransition] = useTransition();
  const [placing, setPlacing] = useState<string | null>(null);
  const [error, setError] = useState("");

  const place = (event: FormEvent<HTMLFormElement>, proposal: TrayProposal) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const startDateTime = zonedInputToIso(String(form.get("start") ?? ""), timeZone);
    const endDateTime = zonedInputToIso(String(form.get("end") ?? ""), timeZone);
    if (!startDateTime || !endDateTime) {
      setError("Choose a valid local time. This time does not exist in the event time zone.");
      return;
    }
    startTransition(async () => {
      const result = await scheduleProposalAction({ organisationSlug, eventId, proposalId: proposal.id, trackId: String(form.get("trackId") ?? ""), startDateTime, endDateTime });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setError("");
      setPlacing(null);
      const conflicts = result.data?.conflictingSessions ?? [];
      showToast(conflicts.length ? `Placed as a draft. It overlaps ${conflicts.map((conflict) => conflict.title).join(", ")}.` : "Placed in the schedule as a draft session", conflicts.length ? "info" : "success");
      router.refresh();
    });
  };

  const defaultStart = zonedDatetimeLocalValue(new Date(eventStart), timeZone);
  const defaultEnd = (minutes: number) => zonedDatetimeLocalValue(new Date(new Date(eventStart).getTime() + minutes * 60_000), timeZone);

  return (
    <section aria-labelledby="unscheduled-tray" className="flex flex-col gap-3 rounded-lg border border-line bg-canvas p-4 sm:p-6">
      <div className="flex flex-wrap items-start gap-2">
        <Inbox aria-hidden className="mt-1 size-5 text-ink-muted" />
        <div className="min-w-0 flex-1">
          <h2 id="unscheduled-tray" className="text-title text-ink">Unscheduled</h2>
          <p className="mt-1 text-body-ui text-ink-muted">Accepted proposals from your call for speakers. Placing one adds it to a track as a draft session.</p>
        </div>
      </div>
      {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
      {proposals.length === 0 ? (
        <p className="text-body-ui text-ink-muted">Nothing waiting: every accepted proposal is in the schedule.</p>
      ) : (
        <ul className="divide-y divide-line">
          {proposals.map((proposal) => {
            const minutes = defaultSessionMinutes(proposal.durationMinutes);
            return (
              <li key={proposal.id} className="flex flex-col gap-3 py-3">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p className="min-w-0 text-[16px] font-bold text-ink wrap-anywhere">{proposal.title}</p>
                      <Chip size="sm" tone={proposal.status === "CONFIRMED" ? "success" : "warning"}>{proposal.status === "CONFIRMED" ? "Speaker confirmed" : "Waiting for the speaker"}</Chip>
                    </div>
                    <p className="text-sm text-ink-muted wrap-anywhere">
                      {[proposal.speakerNames.join(", "), proposal.formatName ? `${proposal.formatName}${proposal.durationMinutes ? ` · ${proposal.durationMinutes} min` : ""}` : null].filter(Boolean).join(" · ")}
                    </p>
                  </div>
                  {placing !== proposal.id ? (
                    <Button size="sm" variant="secondary" startIcon={<CalendarPlus />} disabled={busy || tracks.length === 0} onClick={() => { setError(""); setPlacing(proposal.id); }}>
                      Place in schedule
                    </Button>
                  ) : null}
                </div>
                {placing === proposal.id ? (
                  <form className="flex flex-col gap-3 rounded-lg bg-subtle p-4" aria-label={`Place ${proposal.title}`} onSubmit={(event) => place(event, proposal)}>
                    <div className="grid gap-3 sm:grid-cols-3">
                      <Field label="Track" required>
                        <Dropdown name="trackId" defaultValue={tracks[0]?.id}>
                          {tracks.map((track) => <option key={track.id} value={track.id}>{track.name}</option>)}
                        </Dropdown>
                      </Field>
                      <Field label="Start" required>
                        <Input name="start" type="datetime-local" defaultValue={defaultStart} />
                      </Field>
                      <Field label="End" required helperText={proposal.durationMinutes ? `The format is ${proposal.durationMinutes} min.` : undefined}>
                        <Input name="end" type="datetime-local" defaultValue={defaultEnd(minutes)} />
                      </Field>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button type="submit" size="sm" loading={busy}>Place as draft session</Button>
                      <Button size="sm" variant="secondary" disabled={busy} onClick={() => setPlacing(null)}>Cancel</Button>
                    </div>
                  </form>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {tracks.length === 0 && proposals.length > 0 ? <Callout tone="info">Add a track below before placing proposals.</Callout> : null}
    </section>
  );
}
