"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { SwitchRow } from "@/components/ui/choice";
import { Field } from "@/components/ui/field";
import { Dropdown } from "@/components/ui/select";
import { useToast } from "@/components/feedback/ToastProvider";
import { setDailyCheckIn } from "@/app/actions/checkin-days";
import { dayStartOptions } from "@/lib/checkInDayPicker";

/**
 * "Separate check-in for each day" (docs/DAILY_CHECK_IN.md), on the Check-in
 * tab. Shown to people who can edit the event; the server re-checks that,
 * eligibility, and whether turning it off would lose later days' check-ins.
 */
export function DailyCheckInSettings({ organisationSlug, eventId, enabled, dayStartMinute, ineligibleReason }: {
  organisationSlug: string;
  eventId: string;
  enabled: boolean;
  dayStartMinute: number;
  /** Why the event can't use it (one day, or too many); null when it can. */
  ineligibleReason: string | null;
}) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [on, setOn] = useState(enabled);
  const [startMinute, setStartMinute] = useState(dayStartMinute);
  const [status, setStatus] = useState("");

  const save = (nextOn: boolean, nextStart: number) => {
    startTransition(async () => {
      const res = await setDailyCheckIn({ organisationSlug, eventId, enabled: nextOn, dayStartMinute: nextStart });
      if (!res.ok) {
        setOn(enabled);
        setStartMinute(dayStartMinute);
        setStatus(res.error);
        showToast(res.error, "error");
        return;
      }
      setOn(res.data!.dailyCheckIn);
      setStartMinute(res.data!.checkInDayStartMinute);
      const message = res.data!.dailyCheckIn
        ? res.data!.backfilled > 0
          ? `Separate check-in for each day is on. ${res.data!.backfilled} earlier check-in${res.data!.backfilled === 1 ? " was" : "s were"} kept on the day ${res.data!.backfilled === 1 ? "it" : "they"} happened.`
          : "Separate check-in for each day is on."
        : "Check-in is once for the whole event.";
      setStatus(message);
      showToast(message, "success");
      router.refresh();
    });
  };

  const disabled = pending || (Boolean(ineligibleReason) && !on);
  return (
    <div className="flex flex-col gap-3">
      <p role="status" aria-live="polite" className="sr-only">{status}</p>
      <SwitchRow
        label="Separate check-in for each day"
        description={ineligibleReason && !on ? `Not available: ${ineligibleReason}` : "Guests are checked in again on every day of the event. Each day has its own count, list and undo."}
        checked={on}
        onCheckedChange={(next) => {
          setOn(next);
          save(next, startMinute);
        }}
        disabled={disabled}
      />
      {on ? (
        <Field label="New day starts at" helperText="Check-ins before this time count for the previous day, so a late evening stays on its own day.">
          <Dropdown
            value={String(startMinute)}
            disabled={pending}
            onChange={(event) => {
              const next = Number(event.target.value);
              setStartMinute(next);
              save(true, next);
            }}
          >
            {dayStartOptions().map((option) => (
              <option key={option.minute} value={String(option.minute)}>
                {option.label}
              </option>
            ))}
          </Dropdown>
        </Field>
      ) : null}
    </div>
  );
}
