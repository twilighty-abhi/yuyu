"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { generateWebPushKeysAction, removeWebPushKeysAction, setWebPushEnabledAction, setWebPushSubjectAction } from "@/app/actions/push-settings";
import { Button } from "@/components/ui/button";
import { SwitchRow } from "@/components/ui/choice";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Callout, Card, CardHeader } from "@/components/ui/display";
import { Field, Input } from "@/components/ui/field";

/*
 * Super admin → Settings → Push notifications (docs/PUSH_NOTIFICATIONS.md).
 * Yuyu generates the VAPID key pair itself; only the public key is shown.
 * The private key never reaches the browser.
 */

export type WebPushSettingsInitial = {
  enabled: boolean;
  publicKey: string | null;
  keyUnreadable: boolean;
  subject: string;
  defaultSubject: string | null;
};

export function WebPushSettingsForm({ initial }: { initial: WebPushSettingsInitial }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [subject, setSubject] = useState(initial.subject);
  const [confirm, setConfirm] = useState<"generate" | "remove" | null>(null);
  const [pending, startTransition] = useTransition();
  const hasKeys = Boolean(initial.publicKey);

  const run = (task: () => Promise<{ ok: boolean; error?: string }>, done?: string) =>
    startTransition(async () => {
      setError(null);
      setNotice(null);
      const result = await task().catch(() => ({ ok: false, error: "The setting could not be saved. Refresh the page and try again." }));
      if (!result.ok) {
        setError(result.error ?? "The setting could not be saved.");
        return;
      }
      if (done) setNotice(done);
      setConfirm(null);
      router.refresh();
    });

  return (
    <Card as="section" className="rounded-2xl" aria-labelledby="web-push-settings">
      <CardHeader
        title={<span id="web-push-settings">Push notifications</span>}
        description="Let people turn on notifications in their browser or the installed web app: you're in, an event cancelled or moved, a starred session moved, messages organisers send with Send push, new events from organisations they follow, and new sign-ups for organisers to approve. Off by default. Browsers deliver through their own push services (Google, Mozilla, Apple, Microsoft); messages are encrypted to each browser and hold short text and a link to this site."
      />
      <div className="flex flex-col gap-4">
        {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
        {notice ? <Callout tone="success" role="status">{notice}</Callout> : null}
        {initial.keyUnreadable ? (
          <Callout tone="warning">The saved key can&apos;t be read with this instance&apos;s MFA_ENCRYPTION_KEY, so nothing is sent. Restore the key, or generate a new key pair (browsers then turn notifications on again).</Callout>
        ) : null}
        {initial.enabled && !initial.subject && !initial.defaultSubject ? (
          <Callout tone="warning">Nothing is sent until push services have a contact: this instance&apos;s public address isn&apos;t an https:// address, so save a mailto: address or an https:// link below.</Callout>
        ) : null}
        {hasKeys ? (
          <Field label="Public key" helperText="Browsers subscribe with this key. It is not a secret.">
            <Input readOnly value={initial.publicKey ?? ""} className="font-mono text-caption" />
          </Field>
        ) : (
          <p className="text-body-ui text-ink-secondary">No key pair yet. Generate one to turn push notifications on.</p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button variant={hasKeys ? "secondary" : "primary"} size="sm" disabled={pending} onClick={() => (hasKeys ? setConfirm("generate") : run(generateWebPushKeysAction, "Key pair generated. Turn push notifications on when you're ready."))}>
            {hasKeys ? "Replace key pair" : "Generate key pair"}
          </Button>
          {hasKeys ? (
            <Button variant="dangerQuiet" size="sm" disabled={pending} onClick={() => setConfirm("remove")}>
              Remove key pair
            </Button>
          ) : null}
        </div>
        <SwitchRow
          label={initial.enabled ? "Push notifications are on" : "Push notifications are off"}
          description={initial.enabled ? "Pages offer notifications and the worker sends them." : "No page offers notifications and nothing is sent. Devices already turned on are kept."}
          checked={initial.enabled}
          disabled={pending || !hasKeys}
          onCheckedChange={(checked) => run(() => setWebPushEnabledAction({ enabled: checked }))}
        />
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            run(() => setWebPushSubjectAction({ subject }), "Contact saved.");
          }}
        >
          <Field
            label="Contact for push services"
            optional
            helperText={`A mailto: address or an https:// link push services can use to reach you about problems. ${initial.defaultSubject ? `Blank uses ${initial.defaultSubject}.` : "Blank uses the instance's public address when it is an https:// address, which it isn't here, so set one."}`}
          >
            <Input value={subject} maxLength={254} onChange={(event) => setSubject(event.target.value)} placeholder="mailto:ops@example.org" />
          </Field>
          <Button type="submit" variant="secondary" size="sm" disabled={pending} className="self-start">
            Save contact
          </Button>
        </form>
      </div>
      <ConfirmDialog
        open={confirm !== null}
        title={confirm === "remove" ? "Remove the key pair?" : "Replace the key pair?"}
        message={
          confirm === "remove"
            ? "Push notifications turn off, and every browser that turned them on is forgotten. People turn them on again after you set up a new key pair."
            : "Browsers subscribed with the old key can't receive notifications any more, so every browser that turned them on is forgotten. People turn them on again."
        }
        confirmLabel={confirm === "remove" ? "Remove" : "Replace"}
        loading={pending}
        onCancel={() => setConfirm(null)}
        onConfirm={() => (confirm === "remove" ? run(removeWebPushKeysAction, "Key pair removed.") : run(generateWebPushKeysAction, "New key pair generated."))}
      />
    </Card>
  );
}
