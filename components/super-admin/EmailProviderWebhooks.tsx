"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Callout, Card, Chip, SettingsRow } from "@/components/ui/display";
import { Field, Input, PasswordInput, ReadOnlyValue, Textarea } from "@/components/ui/field";
import { removeEmailProviderWebhook, saveEmailProviderWebhook } from "@/app/actions/email-provider-webhooks";

/*
 * Super admin → Email → Provider webhooks (docs/EMAIL_BOUNCES.md). One row
 * per provider: the URL to give the provider, whether the webhook is on, and
 * the value it is checked with. Secrets are write-only: the field is always
 * empty, and only "saved" is ever shown.
 */

export type ProviderWebhookRow = {
  provider: "SES" | "POSTMARK" | "SENDGRID" | "MAILGUN" | "BREVO";
  path: string;
  enabled: boolean;
  publicValue: string | null;
  secretUnreadable: boolean;
};

type Status = { tone: "success" | "danger"; text: string } | null;

const PROVIDERS: Record<ProviderWebhookRow["provider"], { name: string; field: string; kind: "secret" | "text" | "key"; help: string }> = {
  SES: {
    name: "Amazon SES (through SNS)",
    field: "SNS topic ARN",
    kind: "text",
    help: "Subscribe this URL (HTTPS) to the SNS topic your SES bounce and complaint notifications go to, with “Include original headers” on, or publish a configuration set's events to it. Yuyu confirms the subscription itself.",
  },
  POSTMARK: {
    name: "Postmark",
    field: "Webhook password",
    kind: "secret",
    help: "Choose a long random password, save it here, and add the URL to the Bounce and Spam complaint webhooks with HTTP basic authentication (any user name, this password).",
  },
  SENDGRID: {
    name: "SendGrid",
    field: "Verification key",
    kind: "key",
    help: "Add the URL as the Event Webhook with Bounced, Deferred and Spam reports selected, turn on Signed Event Webhook, and paste the verification key it shows.",
  },
  MAILGUN: {
    name: "Mailgun",
    field: "Webhook signing key",
    kind: "secret",
    help: "Add the URL to the Permanent failure, Temporary failure and Spam complaints webhooks, and paste the HTTP webhook signing key from Mailgun.",
  },
  BREVO: {
    name: "Brevo",
    field: "Webhook token",
    kind: "secret",
    help: "Choose a long random token, save it here, and add a transactional webhook for Hard bounce, Soft bounce and Spam with bearer-token authentication using this token.",
  },
};

function webhookUrl(baseUrl: string | null, path: string) {
  return `${baseUrl ?? ""}/api/email-events/${path}`;
}

function ProviderRow({ row, baseUrl }: { row: ProviderWebhookRow; baseUrl: string | null }) {
  const meta = PROVIDERS[row.provider];
  const [value, setValue] = useState(meta.kind === "secret" ? "" : (row.publicValue ?? ""));
  const [status, setStatus] = useState<Status>(null);
  const [pending, startTransition] = useTransition();
  const [removing, startRemoving] = useTransition();
  const fieldHelp = meta.kind === "secret" && row.enabled ? "Saved. Enter a new value to replace it; it is never shown again." : undefined;

  function save() {
    startTransition(async () => {
      setStatus(null);
      const response = await saveEmailProviderWebhook({ provider: row.provider, value });
      if (response.ok && meta.kind === "secret") setValue("");
      setStatus(response.ok ? { tone: "success", text: `${meta.name} webhook saved.` } : { tone: "danger", text: response.error });
    });
  }

  function remove() {
    startRemoving(async () => {
      setStatus(null);
      const response = await removeEmailProviderWebhook({ provider: row.provider });
      if (response.ok) setValue("");
      setStatus(response.ok ? { tone: "success", text: `${meta.name} webhook turned off.` } : { tone: "danger", text: response.error });
    });
  }

  return (
    <SettingsRow
      title={
        <span className="flex flex-wrap items-center gap-2">
          {meta.name}
          {row.secretUnreadable ? <Chip size="sm" tone="danger">Secret unreadable</Chip> : row.enabled ? <Chip size="sm" tone="success">On</Chip> : <Chip size="sm">Off</Chip>}
        </span>
      }
      description={meta.help}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
        className="flex flex-col gap-3"
        aria-label={`${meta.name} webhook`}
      >
        {status ? <Callout tone={status.tone} role={status.tone === "danger" ? "alert" : "status"}>{status.text}</Callout> : null}
        {row.secretUnreadable ? <Callout tone="danger">The saved secret cannot be decrypted with this server&apos;s MFA_ENCRYPTION_KEY, so the webhook answers 404. Save it again.</Callout> : null}
        <Field label="Webhook URL">
          <ReadOnlyValue value={<code className="break-all text-sm">{webhookUrl(baseUrl, row.path)}</code>} />
        </Field>
        <Field label={meta.field} helperText={fieldHelp}>
          {meta.kind === "secret" ? (
            <PasswordInput value={value} onChange={(event) => setValue(event.target.value)} autoComplete="new-password" spellCheck={false} />
          ) : meta.kind === "key" ? (
            <Textarea rows={3} value={value} onChange={(event) => setValue(event.target.value)} spellCheck={false} className="font-mono text-sm" />
          ) : (
            <Input value={value} onChange={(event) => setValue(event.target.value)} spellCheck={false} autoComplete="off" placeholder="arn:aws:sns:region:account:topic" />
          )}
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="primary" loading={pending} disabled={!value.trim() || removing}>{row.enabled ? "Save" : "Turn on"}</Button>
          {row.enabled ? <Button type="button" variant="secondary" loading={removing} disabled={pending} onClick={remove}>Turn off</Button> : null}
        </div>
      </form>
    </SettingsRow>
  );
}

export function EmailProviderWebhooks({ rows, baseUrl }: { rows: ProviderWebhookRow[]; baseUrl: string | null }) {
  return (
    <div className="flex flex-col gap-4">
      {baseUrl ? null : <Callout tone="warning">NEXT_PUBLIC_BASE_URL is not set, so the URLs below are relative. Give each provider the full HTTPS address of this instance.</Callout>}
      <Card padding="none" className="rounded-2xl px-5">
        {rows.map((row) => <ProviderRow key={row.provider} row={row} baseUrl={baseUrl} />)}
      </Card>
    </div>
  );
}
