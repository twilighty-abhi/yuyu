"use client";

import { useId, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Callout, Card, CardHeader } from "@/components/ui/display";
import { Dropdown, Field } from "@/components/ui/field";
import { updateInstanceRetentionAction } from "@/app/actions/retention";
import { AUDIT_RETENTION_MONTHS, INSTANCE_RETENTION_MONTHS, monthsLabel } from "@/lib/retention/policy";

/**
 * Super admin → Settings → Retention (docs/RETENTION.md): the longest any
 * organisation may keep guests' personal details after an event ends, and
 * how long the audit log is kept. Both off by default.
 */
export function RetentionSettingsForm({ initial }: { initial: { retentionMaxGuestMonths: number | null; auditLogRetentionMonths: number | null } }) {
  const [values, setValues] = useState(initial);
  const [message, setMessage] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const titleId = useId();

  const save = () => {
    setMessage(null);
    startTransition(async () => {
      const result = await updateInstanceRetentionAction(values).catch(() => ({ ok: false as const, error: "The retention settings could not be saved. Refresh the page and try again." }));
      setMessage(result.ok ? { tone: "success", text: "Retention settings saved." } : { tone: "danger", text: result.error });
    });
  };

  return (
    <Card as="section" className="rounded-2xl" aria-labelledby={titleId}>
      <CardHeader
        title={<span id={titleId}>Retention</span>}
        description="A limit on how long every organisation keeps guests' personal details after an event ends, and how long the audit log is kept. The daily retention job removes what is due; organisation owners are emailed 14 days before anything of theirs is removed, and counts and analytics stay."
      />
      <div className="flex flex-col gap-4">
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="Longest any organisation may keep guests' details" helperText="Applies to organisations whose own policy is off or longer. Changing it starts a new 14-day notice everywhere.">
            <Dropdown
              value={values.retentionMaxGuestMonths == null ? "" : String(values.retentionMaxGuestMonths)}
              disabled={pending}
              onChange={(event) => setValues((current) => ({ ...current, retentionMaxGuestMonths: event.target.value === "" ? null : Number(event.target.value) }))}
            >
              <option value="">No limit</option>
              {INSTANCE_RETENTION_MONTHS.map((months) => <option key={months} value={String(months)}>{`${monthsLabel(months)} after the event`}</option>)}
            </Dropdown>
          </Field>
          <Field label="Audit log" helperText="Older entries are deleted daily. At least a year.">
            <Dropdown
              value={values.auditLogRetentionMonths == null ? "" : String(values.auditLogRetentionMonths)}
              disabled={pending}
              onChange={(event) => setValues((current) => ({ ...current, auditLogRetentionMonths: event.target.value === "" ? null : Number(event.target.value) }))}
            >
              <option value="">Keep every entry</option>
              {AUDIT_RETENTION_MONTHS.map((months) => <option key={months} value={String(months)}>{`Keep ${monthsLabel(months)}`}</option>)}
            </Dropdown>
          </Field>
        </div>
        {message ? <Callout tone={message.tone} role={message.tone === "danger" ? "alert" : "status"}>{message.text}</Callout> : null}
        <div>
          <Button type="button" variant="primary" onClick={save} disabled={pending}>{pending ? "Saving…" : "Save retention settings"}</Button>
        </div>
      </div>
    </Card>
  );
}
