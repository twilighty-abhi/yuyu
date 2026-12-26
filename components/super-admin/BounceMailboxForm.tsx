"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/choice";
import { Callout, Card, SettingsRow } from "@/components/ui/display";
import { Field, Input, PasswordInput } from "@/components/ui/field";
import { checkBounceMailboxNow, saveBounceMailboxSettings } from "@/app/actions/email-bounce-mailbox";
import { sendInstanceTestEmail } from "@/app/actions/instance-settings";

/*
 * Super admin → Email → Bounce mailbox (docs/EMAIL_BOUNCES.md, source 2).
 * The IMAP password is write-only: the form only knows whether one is saved,
 * and like the server keeps it only while the host, port, TLS setting and
 * username stay the same.
 */

export type BounceMailboxFormValues = {
  enabled: boolean;
  address: string;
  host: string;
  port: string;
  secure: boolean;
  user: string;
  folder: string;
  deleteReports: boolean;
  hasPassword: boolean;
  passwordUnreadable: boolean;
  keysConfigured: boolean;
};

type TextKey = "address" | "host" | "port" | "user" | "folder";
type Status = { tone: "success" | "danger"; text: string } | null;

function destination(values: BounceMailboxFormValues) {
  const host = values.host.trim().toLowerCase();
  return [host, host ? values.port.trim() || (values.secure ? "993" : "143") : "", host ? String(values.secure) : "", values.user.trim()].join("\n");
}

export function BounceMailboxForm({ initial }: { initial: BounceMailboxFormValues }) {
  const [values, setValues] = useState(initial);
  const [savedDestination, setSavedDestination] = useState(() => destination(initial));
  const [password, setPassword] = useState("");
  const [status, setStatus] = useState<Status>(null);
  const [pending, startTransition] = useTransition();
  const [checking, startCheck] = useTransition();
  const [testing, startTest] = useTransition();
  const set = <K extends keyof BounceMailboxFormValues>(key: K, value: BounceMailboxFormValues[K]) => setValues((current) => ({ ...current, [key]: value }));

  const keepsPassword = values.hasPassword && destination(values) === savedDestination;
  const passwordNeeded = values.hasPassword && !keepsPassword && Boolean(values.host.trim() && values.user.trim());

  function save() {
    startTransition(async () => {
      setStatus(null);
      const result = await saveBounceMailboxSettings({
        enabled: values.enabled,
        address: values.address,
        host: values.host,
        port: values.port || undefined,
        secure: values.secure,
        user: values.user,
        password: password || undefined,
        folder: values.folder,
        deleteReports: values.deleteReports,
      });
      if (result.ok) {
        const kept = Boolean(values.host.trim() && values.user.trim());
        setValues((current) => ({ ...current, hasPassword: kept && (current.hasPassword || Boolean(password)), passwordUnreadable: current.passwordUnreadable && !password }));
        setSavedDestination(destination(values));
        setPassword("");
      }
      setStatus(result.ok ? { tone: "success", text: values.enabled ? "Bounce mailbox saved. Email now goes out with a VERP envelope sender." : "Bounce mailbox settings saved. It is off." } : { tone: "danger", text: result.error });
    });
  }

  function check() {
    startCheck(async () => {
      setStatus(null);
      const result = await checkBounceMailboxNow();
      if (!result.ok) {
        setStatus({ tone: "danger", text: result.error });
        return;
      }
      const read = result.data?.read ?? 0;
      const recorded = result.data?.recorded ?? 0;
      setStatus({ tone: "success", text: `Connected. Read ${read} new message${read === 1 ? "" : "s"}; recorded ${recorded} bounce${recorded === 1 ? "" : "s"} or complaint${recorded === 1 ? "" : "s"}.` });
    });
  }

  function sendTest() {
    startTest(async () => {
      setStatus(null);
      const result = await sendInstanceTestEmail();
      setStatus(result.ok
        ? { tone: "success", text: result.data?.bounceEnvelope ? "Test email sent to your super-admin address. The mail server accepted the bounce mailbox's envelope sender." : "Test email sent to your super-admin address. Turn the bounce mailbox on and save to test its envelope sender." }
        : { tone: "danger", text: result.error ?? "The test email could not be sent." });
    });
  }

  const field = (key: TextKey, label: string, helperText?: string, props: { type?: string; placeholder?: string; inputMode?: "numeric" } = {}) => (
    <Field label={label} helperText={helperText}>
      <Input type={props.type ?? "text"} inputMode={props.inputMode} value={values[key]} placeholder={props.placeholder} onChange={(event) => set(key, event.target.value)} autoComplete="off" />
    </Field>
  );

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
      className="flex flex-col gap-4"
      aria-label="Bounce mailbox settings"
    >
      {status ? <Callout tone={status.tone} role={status.tone === "success" ? "status" : "alert"}>{status.text}</Callout> : null}
      {!values.keysConfigured ? <Callout tone="warning">The bounce mailbox needs MFA_ENCRYPTION_KEY on this server.</Callout> : null}
      <Card padding="none" className="rounded-2xl px-5">
        <SettingsRow title="Bounce address" description="Mail servers send bounces to this address, with each email's own tag added after a +. It needs a mailbox that accepts plus-addressing or a catch-all, and its domain should pass SPF for your mail server.">
          <div className="flex flex-col gap-4">
            {field("address", "Bounce address", "For example bounces@mail.example.org. At most 24 characters before the @, no +.", { placeholder: "bounces@mail.example.org" })}
            <CheckboxField label="Read bounces from this mailbox" checked={values.enabled} onCheckedChange={(checked) => set("enabled", checked === true)} />
          </div>
        </SettingsRow>
        <SettingsRow title="IMAP mailbox" description="Where Yuyu reads the bounce and complaint reports, once a minute. Messages that aren't reports about Yuyu's own email are left alone.">
          <div className="flex flex-col gap-4">
            {field("host", "IMAP host", undefined, { placeholder: "imap.example.org" })}
            <div className="grid gap-4 sm:grid-cols-2">
              {field("port", "Port", `Empty for ${values.secure ? "993" : "143"}.`, { inputMode: "numeric" })}
              {field("user", "Username")}
            </div>
            <Field
              label={keepsPassword ? "Password (leave blank to keep current)" : "Password"}
              helperText={passwordNeeded ? "The host, port, TLS setting or username changed. Enter the password again." : undefined}
              error={values.hasPassword && values.passwordUnreadable ? "Saved but unreadable with this instance's MFA_ENCRYPTION_KEY. Re-enter the password." : undefined}
            >
              <PasswordInput value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="new-password" />
            </Field>
            {field("folder", "Folder", "Empty for INBOX.", { placeholder: "INBOX" })}
            <CheckboxField label="Use implicit TLS" checked={values.secure} onCheckedChange={(checked) => set("secure", checked === true)} />
            <CheckboxField label="Delete reports once recorded" checked={values.deleteReports} onCheckedChange={(checked) => set("deleteReports", checked === true)} />
          </div>
        </SettingsRow>
      </Card>
      <div className="flex flex-wrap gap-3">
        <Button type="submit" variant="primary" loading={pending}>Save bounce mailbox</Button>
        <Button type="button" onClick={sendTest} loading={testing} disabled={pending}>Send test email</Button>
        <Button type="button" onClick={check} loading={checking} disabled={pending}>Check now</Button>
      </div>
      <p className="text-caption text-ink-muted">Send test email sends to your super-admin address with the bounce mailbox&apos;s envelope sender, so you see straight away whether your mail server accepts it. Check now reads the saved mailbox straight away. Save changes first.</p>
    </form>
  );
}
