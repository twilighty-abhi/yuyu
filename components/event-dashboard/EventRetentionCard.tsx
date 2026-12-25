"use client";

import { useId, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Callout, Card, CardHeader } from "@/components/ui/display";
import { Dropdown, Field } from "@/components/ui/field";
import { updateEventRetentionAction } from "@/app/actions/retention";
import { earlyOptions, monthsLabel } from "@/lib/retention/policy";

/**
 * Event → Settings → Retention (docs/RETENTION.md): a shorter period for
 * this event than the organisation's, never longer. Owners and admins; the
 * server re-checks the role and the period.
 */
export function EventRetentionCard({
  organisationSlug,
  eventId,
  initialMonths,
  organisationMonths,
}: {
  organisationSlug: string;
  eventId: string;
  initialMonths: number | null;
  /** The organisation's period after the instance limit; null when it is off. */
  organisationMonths: number | null;
}) {
  const [months, setMonths] = useState<number | null>(initialMonths);
  const [message, setMessage] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const titleId = useId();
  const options = earlyOptions(organisationMonths);

  const save = () => {
    setMessage(null);
    startTransition(async () => {
      const result = await updateEventRetentionAction({ organisationSlug, eventId, months }).catch(() => ({ ok: false as const, error: "The retention period could not be saved. Refresh the page and try again." }));
      setMessage(result.ok ? { tone: "success", text: "Retention period saved. The Overview tab shows the removal date." } : { tone: "danger", text: result.error });
    });
  };

  return (
    <Card as="section" className="rounded-2xl" aria-labelledby={titleId}>
      <CardHeader
        title={<span id={titleId}>Retention</span>}
        description={organisationMonths != null
          ? `Your organisation removes guests' personal details ${monthsLabel(organisationMonths)} after an event ends. This event can go sooner.`
          : "Your organisation keeps guests' personal details. This event can still remove them a while after it ends."}
      />
      <div className="flex flex-col gap-4">
        <Field label="Remove guests' personal details" helperText="Names, email addresses, answers and the guest list. Counts and check-ins stay; certificates stop working.">
          <Dropdown value={months == null ? "" : String(months)} disabled={pending} onChange={(event) => setMonths(event.target.value === "" ? null : Number(event.target.value))}>
            <option value="">{organisationMonths != null ? `Organisation's policy (${monthsLabel(organisationMonths)})` : "Organisation's policy (keep)"}</option>
            {options.map((value) => <option key={value} value={String(value)}>{`${monthsLabel(value)} after the event`}</option>)}
          </Dropdown>
        </Field>
        {message ? <Callout tone={message.tone} role={message.tone === "danger" ? "alert" : "status"}>{message.text}</Callout> : null}
        <div>
          <Button type="button" variant="secondary" onClick={save} disabled={pending}>{pending ? "Saving…" : "Save retention period"}</Button>
        </div>
      </div>
    </Card>
  );
}
