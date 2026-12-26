"use client";

import { useId, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Callout, Card, Chip, EmptyState, SettingsRow } from "@/components/ui/display";
import { Field, Input } from "@/components/ui/field";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { lookupEmailSuppressions, removeEmailSuppression, saveEmailAlertThresholds, suppressEmailAddress, type SuppressionLookupResult } from "@/app/actions/email-suppressions";
import { formatBasisPoints, parsePercentToBasisPoints } from "@/lib/email/deliveryRates";

/*
 * Super admin → Email (docs/EMAIL_BOUNCES.md): look up one typed address and
 * remove or add a suppression, and set the daily alert thresholds. The
 * address stays in this form; it is sent to the server only in the action's
 * body, never in a URL, and no list of addresses is ever shown.
 */

type Status = { tone: "success" | "danger" | "info"; text: string } | null;

const REASON_LABELS: Record<SuppressionLookupResult["suppressions"][number]["reason"], string> = {
  HARD_BOUNCE: "Hard bounce",
  SOFT_BOUNCE: "Soft bounces",
  COMPLAINT: "Spam complaint",
  MANUAL: "Suppressed by a super-admin",
};

const SOURCE_LABELS: Record<SuppressionLookupResult["suppressions"][number]["source"], string> = {
  SMTP: "Mail server, while sending",
  BOUNCE_MAILBOX: "Bounce mailbox",
  PROVIDER_WEBHOOK: "Email provider",
  SUPER_ADMIN: "Super-admin",
};

function scopeOf(row: SuppressionLookupResult["suppressions"][number]) {
  if (row.reason === "COMPLAINT") return `Email from ${row.organisationName ?? "a deleted organisation"}`;
  return "All non-essential email";
}

function when(iso: string) {
  return new Date(iso).toLocaleString();
}

export function EmailSuppressionLookup() {
  const [address, setAddress] = useState("");
  const [lookedUp, setLookedUp] = useState<string | null>(null);
  const [result, setResult] = useState<SuppressionLookupResult | null>(null);
  const [status, setStatus] = useState<Status>(null);
  const [pending, startTransition] = useTransition();
  const [removing, setRemoving] = useState<string | null>(null);
  const resultsId = useId();

  function lookUp(value = address, keepStatus = false) {
    startTransition(async () => {
      if (!keepStatus) setStatus(null);
      const response = await lookupEmailSuppressions({ address: value });
      if (!response.ok) {
        setResult(null);
        setLookedUp(null);
        setStatus({ tone: "danger", text: response.error });
        return;
      }
      setResult(response.data ?? { suppressions: [], recentSoftBounces: 0 });
      setLookedUp(value.trim());
    });
  }

  function remove(id: string) {
    setRemoving(id);
    startTransition(async () => {
      const response = await removeEmailSuppression({ id });
      setRemoving(null);
      if (!response.ok) {
        setStatus({ tone: "danger", text: response.error });
        return;
      }
      setStatus({ tone: "success", text: "Suppression removed. Email to this address resumes." });
      if (lookedUp) lookUp(lookedUp, true);
    });
  }

  function suppress() {
    if (!lookedUp) return;
    startTransition(async () => {
      const response = await suppressEmailAddress({ address: lookedUp });
      if (!response.ok) {
        setStatus({ tone: "danger", text: response.error });
        return;
      }
      setStatus({ tone: "success", text: response.data?.created ? "Address suppressed. It gets essential email only." : "This address was already suppressed." });
      lookUp(lookedUp, true);
    });
  }

  const hasManual = result?.suppressions.some((row) => row.reason === "MANUAL") ?? false;

  return (
    <div className="flex flex-col gap-4">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          lookUp();
        }}
        className="flex flex-wrap items-end gap-3"
      >
        <Field label="Email address" className="min-w-[260px] flex-1">
          <Input type="email" value={address} onChange={(event) => setAddress(event.target.value)} autoComplete="off" spellCheck={false} placeholder="name@example.org" required maxLength={320} />
        </Field>
        <Button type="submit" variant="primary" loading={pending && !removing}>Look up</Button>
      </form>
      {status ? <Callout tone={status.tone} role={status.tone === "danger" ? "alert" : "status"}>{status.text}</Callout> : null}
      {result && lookedUp ? (
        <section aria-labelledby={resultsId} className="flex flex-col gap-3">
          <h3 id={resultsId} className="text-h4 text-ink">
            {result.suppressions.length === 0 ? "Nothing recorded for this address" : `${result.suppressions.length} suppression${result.suppressions.length === 1 ? "" : "s"} for this address`}
          </h3>
          <p className="text-caption text-ink-muted">
            {result.recentSoftBounces === 0 ? "No soft bounces in the last seven days." : `${result.recentSoftBounces} soft bounce${result.recentSoftBounces === 1 ? "" : "s"} in the last seven days (three suppress the address for seven days).`}
          </p>
          {result.suppressions.length === 0 ? (
            <EmptyState mood="sleepy">Yuyu sends all email to this address.</EmptyState>
          ) : (
            <Table label="Suppressions for the address looked up">
              <THead>
                <tr>
                  <TH>Reason</TH>
                  <TH>Stops</TH>
                  <TH>Source</TH>
                  <TH>Since</TH>
                  <TH>Until</TH>
                  <TH className="text-right">Action</TH>
                </tr>
              </THead>
              <TBody>
                {result.suppressions.map((row) => (
                  <TR key={row.id}>
                    <TD>
                      <div className="flex flex-wrap items-center gap-2">
                        {REASON_LABELS[row.reason]}
                        {!row.active ? <Chip size="sm" tone="neutral">Ended</Chip> : null}
                      </div>
                    </TD>
                    <TD className="text-ink-secondary">{scopeOf(row)}</TD>
                    <TD className="text-ink-secondary">{SOURCE_LABELS[row.source]}</TD>
                    <TD className="whitespace-nowrap text-ink-secondary">{when(row.createdAt)}</TD>
                    <TD className="whitespace-nowrap text-ink-secondary">{row.expiresAt ? when(row.expiresAt) : "Until removed"}</TD>
                    <TD className="text-right">
                      <Button type="button" size="sm" variant="dangerQuiet" onClick={() => remove(row.id)} loading={removing === row.id} disabled={pending}>
                        Remove
                      </Button>
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          )}
          {!hasManual ? (
            <div>
              <Button type="button" variant="secondary" onClick={suppress} disabled={pending}>Suppress this address</Button>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

type Thresholds = { bounceBasisPoints: number; complaintBasisPoints: number; bounceIsDefault: boolean; complaintIsDefault: boolean; defaults: { bounce: number; complaint: number }; minimumSent: number };

const asPercent = (basisPoints: number) => formatBasisPoints(basisPoints).replace(/%$/, "");

export function EmailAlertThresholdsForm({ initial }: { initial: Thresholds }) {
  const [bounce, setBounce] = useState(initial.bounceIsDefault ? "" : asPercent(initial.bounceBasisPoints));
  const [complaint, setComplaint] = useState(initial.complaintIsDefault ? "" : asPercent(initial.complaintBasisPoints));
  const [status, setStatus] = useState<Status>(null);
  const [pending, startTransition] = useTransition();

  function save() {
    const bounceBasisPoints = bounce.trim() ? parsePercentToBasisPoints(bounce) : null;
    const complaintBasisPoints = complaint.trim() ? parsePercentToBasisPoints(complaint) : null;
    if ((bounce.trim() && bounceBasisPoints === null) || (complaint.trim() && complaintBasisPoints === null)) {
      setStatus({ tone: "danger", text: "Enter each rate as a percentage from 0.01 to 100, or leave it empty for the default." });
      return;
    }
    startTransition(async () => {
      setStatus(null);
      const response = await saveEmailAlertThresholds({ bounceBasisPoints, complaintBasisPoints });
      setStatus(response.ok ? { tone: "success", text: "Alert thresholds saved." } : { tone: "danger", text: response.error });
    });
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
      className="flex flex-col gap-4"
    >
      {status ? <Callout tone={status.tone} role={status.tone === "danger" ? "alert" : "status"}>{status.text}</Callout> : null}
      <Card padding="none" className="rounded-2xl px-5">
        <SettingsRow
          title="Alert thresholds"
          description={`An operational alert goes to the alerts webhook once a day when the whole instance, or one organisation, has sent at least ${initial.minimumSent} emails that day and passes a rate. Leave a field empty for the default.`}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Bounce rate (%)" helperText={`Hard bounces per email sent. Default ${formatBasisPoints(initial.defaults.bounce)}.`}>
              <Input inputMode="decimal" value={bounce} onChange={(event) => setBounce(event.target.value)} placeholder={asPercent(initial.defaults.bounce)} autoComplete="off" />
            </Field>
            <Field label="Complaint rate (%)" helperText={`Spam complaints per email sent. Default ${formatBasisPoints(initial.defaults.complaint)}.`}>
              <Input inputMode="decimal" value={complaint} onChange={(event) => setComplaint(event.target.value)} placeholder={asPercent(initial.defaults.complaint)} autoComplete="off" />
            </Field>
          </div>
        </SettingsRow>
      </Card>
      <div>
        <Button type="submit" variant="primary" loading={pending}>Save thresholds</Button>
      </div>
    </form>
  );
}
