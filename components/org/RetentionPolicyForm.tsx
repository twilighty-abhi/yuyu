"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";
import { Dropdown, Field } from "@/components/ui/field";
import { updateOrganisationRetentionAction } from "@/app/actions/retention";
import { useActionErrorToast } from "@/components/auth/useActionErrorToast";
import { EARLY_RETENTION_MONTHS, earlyOptions, guestOptions, monthsLabel, RETENTION_NOTICE_DAYS } from "@/lib/retention/policy";

/**
 * Organisation → Settings → Retention (docs/RETENTION.md). Owners choose how
 * long guests' personal details are kept after events end; admins see it
 * read-only. The server re-checks every value and the owner role, and asks
 * for a recent sign-in.
 */

type Values = { guestMonths: number | null; answerMonths: number | null; feedbackTextMonths: number | null };

const toValue = (months: number | null) => (months == null ? "" : String(months));
const fromValue = (value: string) => (value === "" ? null : Number(value));

/** A saved value above a lower limit set later shows as the limit, which is what applies. */
function clamp(months: number | null, options: number[]) {
  if (months == null || options.includes(months)) return months;
  return options.length > 0 ? options[options.length - 1]! : null;
}

export function RetentionPolicyForm({
  organisationSlug,
  initial,
  instanceMaxGuestMonths,
  canEdit,
}: {
  organisationSlug: string;
  initial: Values;
  instanceMaxGuestMonths: number | null;
  canEdit: boolean;
}) {
  const guestChoices = guestOptions(instanceMaxGuestMonths);
  const [values, setValues] = useState<Values>(() => ({
    guestMonths: clamp(initial.guestMonths, guestChoices),
    answerMonths: initial.answerMonths,
    feedbackTextMonths: initial.feedbackTextMonths,
  }));
  const [message, setMessage] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const showActionError = useActionErrorToast();
  const guestLimit = values.guestMonths ?? instanceMaxGuestMonths;
  const answerChoices = earlyOptions(guestLimit);
  const answerValue = clamp(values.answerMonths, answerChoices);
  const disabled = !canEdit || pending;

  const save = () => {
    setMessage(null);
    startTransition(async () => {
      const result = await updateOrganisationRetentionAction({ organisationSlug, ...values, answerMonths: answerValue }).catch(() => ({
        ok: false as const,
        error: "The retention policy could not be saved. Refresh the page and try again.",
      }));
      // A stale sign-in: the toast offers "Sign in again" and comes back here.
      if (!result.ok && "reauthRequired" in result && result.reauthRequired) showActionError(result);
      setMessage(result.ok
        ? { tone: "success", text: "Retention policy saved. Owners are emailed 14 days before anything is removed." }
        : { tone: "danger", text: result.error });
    });
  };

  return (
    <div className="flex flex-col gap-4">
      {instanceMaxGuestMonths != null ? (
        <Callout tone="info">
          This instance keeps guests&apos; personal details for at most {monthsLabel(instanceMaxGuestMonths)} after an event ends,
          even when your policy is off.
        </Callout>
      ) : null}
      <div className="grid gap-4 md:grid-cols-3">
        <Field
          label="Guests' personal details"
          helperText="Names, email addresses, answers and the guest lists of private events. Counts and check-ins stay."
        >
          <Dropdown
            value={toValue(values.guestMonths)}
            disabled={disabled}
            onChange={(event) => setValues((current) => ({ ...current, guestMonths: fromValue(event.target.value) }))}
          >
            <option value="">{instanceMaxGuestMonths != null ? `Instance limit (${monthsLabel(instanceMaxGuestMonths)})` : "Keep (off)"}</option>
            {guestChoices.map((months) => <option key={months} value={String(months)}>{`${monthsLabel(months)} after the event`}</option>)}
          </Dropdown>
        </Field>
        <Field label="Registration answers" helperText="May go sooner than the rest, never later.">
          <Dropdown
            value={toValue(answerValue)}
            disabled={disabled}
            onChange={(event) => setValues((current) => ({ ...current, answerMonths: fromValue(event.target.value) }))}
          >
            <option value="">With the other personal details</option>
            {answerChoices.map((months) => <option key={months} value={String(months)}>{`${monthsLabel(months)} after the event`}</option>)}
          </Dropdown>
        </Field>
        <Field label="Feedback free text" helperText="Written, email and phone answers to feedback. Ratings and choices stay.">
          <Dropdown
            value={toValue(values.feedbackTextMonths)}
            disabled={disabled}
            onChange={(event) => setValues((current) => ({ ...current, feedbackTextMonths: fromValue(event.target.value) }))}
          >
            <option value="">Keep</option>
            {EARLY_RETENTION_MONTHS.map((months) => <option key={months} value={String(months)}>{`${monthsLabel(months)} after the event`}</option>)}
          </Dropdown>
        </Field>
      </div>
      <p className="text-caption text-ink-muted">
        Certificates stop working once a guest&apos;s name is removed. Owners get one email {RETENTION_NOTICE_DAYS} days before an event&apos;s first
        removal, and nothing is removed sooner. Each event&apos;s dashboard shows the date. An event can set a shorter period in its Settings tab.
      </p>
      {message ? <Callout tone={message.tone} role={message.tone === "danger" ? "alert" : "status"}>{message.text}</Callout> : null}
      {canEdit ? (
        <div>
          <Button type="button" variant="primary" onClick={save} disabled={pending}>
            {pending ? "Saving…" : "Save retention policy"}
          </Button>
        </div>
      ) : (
        <p className="text-caption text-ink-muted">Only the organisation&apos;s owner can change the retention policy.</p>
      )}
    </div>
  );
}
