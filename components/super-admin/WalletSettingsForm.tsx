"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { SwitchRow } from "@/components/ui/choice";
import { Callout, Card, SettingsRow } from "@/components/ui/display";
import { Field, Input, PasswordInput, Textarea } from "@/components/ui/field";
import { removeWalletSettingsAction, saveAppleWalletSettingsAction, saveGoogleWalletSettingsAction, setWalletLiveUpdatesAction } from "@/app/actions/wallet-settings";

/** Secret-free status from lib/wallet/settings.ts; dates as ISO strings. */
export type WalletSettingsInitial = {
  liveUpdates: boolean;
  /** Whether the instance has a public https address, which Apple's live updates need. */
  appleWebServiceReady: boolean;
  apple: { configured: boolean; passTypeId: string | null; teamId: string | null; expiresAt: string | null; expired: boolean; unreadable: boolean };
  google: { configured: boolean; issuerId: string | null; serviceAccountEmail: string | null; unreadable: boolean };
};

type Status = { tone: "success" | "danger"; text: string } | null;

const monospace = "font-mono text-[13px]";

/**
 * Super admin → Settings → Wallet passes (docs/WALLET_PASSES.md). Keys,
 * certificates and the service account file are write-only: the inputs start
 * empty, and only identifiers and the certificate's expiry are shown back.
 */
export function WalletSettingsForm({ initial }: { initial: WalletSettingsInitial }) {
  const [status, setStatus] = useState<Status>(null);
  const [pending, startTransition] = useTransition();
  const [apple, setApple] = useState({ passTypeId: initial.apple.passTypeId ?? "", teamId: initial.apple.teamId ?? "", certificatePem: "", keyPem: "", keyPassphrase: "", wwdrPem: "" });
  const [google, setGoogle] = useState({ issuerId: initial.google.issuerId ?? "", serviceAccountJson: "" });
  const [live, setLive] = useState(initial.liveUpdates);

  function run(action: () => Promise<{ ok: boolean; error?: string }>, success: string, after?: () => void, failed?: () => void) {
    startTransition(async () => {
      setStatus(null);
      const result = await action();
      if (result.ok) after?.();
      else failed?.();
      setStatus(result.ok ? { tone: "success", text: success } : { tone: "danger", text: result.error ?? "Could not save the wallet settings." });
    });
  }

  const expiry = initial.apple.expiresAt ? new Date(initial.apple.expiresAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }) : null;

  return (
    <div className="flex flex-col gap-5">
      {status ? <Callout tone={status.tone} role={status.tone === "success" ? "status" : "alert"}>{status.text}</Callout> : null}
      <Card padding="none" className="rounded-2xl px-5">
        <SettingsRow
          title="Apple Wallet"
          description="Adds an “Add to Apple Wallet” button to confirmed tickets, event-group passes and confirmation emails of organisations that turn wallet passes on in their settings. Needs a Pass Type ID certificate from an Apple developer account."
        >
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              run(() => saveAppleWalletSettingsAction(apple), "Apple Wallet saved. Organisations that turn wallet passes on now show the button.", () => setApple((value) => ({ ...value, certificatePem: "", keyPem: "", keyPassphrase: "", wwdrPem: "" })));
            }}
          >
            {initial.apple.configured ? (
              <p className="text-body-ui text-ink-secondary" data-testid="wallet-apple-status">
                Set up for <span className="font-medium text-ink">{initial.apple.passTypeId}</span> (team {initial.apple.teamId}).
                {expiry ? ` The certificate ${initial.apple.expired ? "expired on" : "expires on"} ${expiry}.` : ""}
              </p>
            ) : null}
            {initial.apple.expired ? <Callout tone="danger">The pass certificate has expired, so the Apple Wallet button is hidden. Save a new certificate.</Callout> : null}
            {initial.apple.unreadable ? <Callout tone="danger">The saved Apple Wallet credentials can&apos;t be read with this server&apos;s encryption key. Enter them again.</Callout> : null}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="Pass type ID">
                <Input value={apple.passTypeId} onChange={(event) => setApple({ ...apple, passTypeId: event.target.value })} placeholder="pass.org.example.events" autoComplete="off" />
              </Field>
              <Field label="Team ID">
                <Input value={apple.teamId} onChange={(event) => setApple({ ...apple, teamId: event.target.value })} placeholder="A1B2C3D4E5" autoComplete="off" />
              </Field>
            </div>
            <Field label={initial.apple.configured ? "Pass certificate (PEM; enter all three again to replace)" : "Pass certificate (PEM)"}>
              <Textarea className={monospace} rows={4} value={apple.certificatePem} onChange={(event) => setApple({ ...apple, certificatePem: event.target.value })} placeholder="-----BEGIN CERTIFICATE-----" autoComplete="off" spellCheck={false} />
            </Field>
            <Field label="Private key (PEM)" helperText="Never shown again after saving.">
              <Textarea className={monospace} rows={4} value={apple.keyPem} onChange={(event) => setApple({ ...apple, keyPem: event.target.value })} placeholder="-----BEGIN PRIVATE KEY-----" autoComplete="off" spellCheck={false} />
            </Field>
            <Field label="Private key passphrase" optional helperText="Only if the key is encrypted. Used once to read it, not stored.">
              <PasswordInput value={apple.keyPassphrase} onChange={(event) => setApple({ ...apple, keyPassphrase: event.target.value })} autoComplete="off" />
            </Field>
            <Field label="Apple WWDR certificate (PEM)" helperText="The Apple Worldwide Developer Relations intermediate that issued your pass certificate.">
              <Textarea className={monospace} rows={4} value={apple.wwdrPem} onChange={(event) => setApple({ ...apple, wwdrPem: event.target.value })} placeholder="-----BEGIN CERTIFICATE-----" autoComplete="off" spellCheck={false} />
            </Field>
            <div className="flex flex-wrap gap-3">
              <Button type="submit" variant="primary" loading={pending}>Save Apple Wallet</Button>
              {initial.apple.configured ? (
                <Button type="button" variant="dangerQuiet" disabled={pending} onClick={() => run(() => removeWalletSettingsAction({ provider: "apple" }), "Apple Wallet removed. The button is hidden.")}>Remove Apple Wallet</Button>
              ) : null}
            </div>
          </form>
        </SettingsRow>
        <SettingsRow
          title="Google Wallet"
          description="Adds a “Save to Google Wallet” button to confirmed tickets, event-group passes and confirmation emails of organisations that turn wallet passes on in their settings. Needs an issuer account in the Google Pay & Wallet Console and a service account key."
        >
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              run(() => saveGoogleWalletSettingsAction({ issuerId: google.issuerId, ...(google.serviceAccountJson.trim() ? { serviceAccountJson: google.serviceAccountJson } : {}) }), "Google Wallet saved. Organisations that turn wallet passes on now show the button.", () => setGoogle((value) => ({ ...value, serviceAccountJson: "" })));
            }}
          >
            {initial.google.configured ? (
              <p className="text-body-ui text-ink-secondary" data-testid="wallet-google-status">
                Set up for issuer <span className="font-medium text-ink">{initial.google.issuerId}</span> with the service account <span className="font-medium text-ink">{initial.google.serviceAccountEmail}</span>.
              </p>
            ) : null}
            {initial.google.unreadable ? <Callout tone="danger">The saved Google Wallet key can&apos;t be read with this server&apos;s encryption key. Paste the key file again.</Callout> : null}
            <Field label="Issuer ID">
              <Input value={google.issuerId} onChange={(event) => setGoogle({ ...google, issuerId: event.target.value })} inputMode="numeric" placeholder="3388000000012345678" autoComplete="off" />
            </Field>
            <Field label={initial.google.configured ? "Service account key file (JSON; leave blank to keep the current one)" : "Service account key file (JSON)"} helperText="Never shown again after saving.">
              <Textarea className={monospace} rows={5} value={google.serviceAccountJson} onChange={(event) => setGoogle({ ...google, serviceAccountJson: event.target.value })} placeholder='{ "type": "service_account", … }' autoComplete="off" spellCheck={false} />
            </Field>
            <div className="flex flex-wrap gap-3">
              <Button type="submit" variant="primary" loading={pending}>Save Google Wallet</Button>
              {initial.google.configured ? (
                <Button type="button" variant="dangerQuiet" disabled={pending} onClick={() => run(() => removeWalletSettingsAction({ provider: "google" }), "Google Wallet removed. The button is hidden.")}>Remove Google Wallet</Button>
              ) : null}
            </div>
          </form>
        </SettingsRow>
        <SettingsRow
          title="Live updates"
          description="Keeps passes already on guests' phones up to date: when an event's time or place changes, or a ticket is cancelled or used at check-in, Apple Wallet is told through Apple's push service and Google Wallet passes are updated through the Google Wallet API. Passes saved before this was turned on stay as they are."
        >
          <div className="flex flex-col gap-3">
            <SwitchRow
              label="Keep wallet passes up to date"
              description="The server connects to api.push.apple.com and the Google Wallet API, so outbound HTTPS to them must be allowed. The Google service account needs access to the issuer's passes."
              checked={live}
              disabled={pending}
              onCheckedChange={(next) => {
                setLive(next);
                run(() => setWalletLiveUpdatesAction({ enabled: next }), next ? "Live updates are on. Passes handed out from now on stay up to date." : "Live updates are off. Passes stop updating.", undefined, () => setLive(!next));
              }}
            />
            {live && !initial.appleWebServiceReady ? (
              <Callout tone="warning">Apple Wallet passes can only update themselves when this instance has a public https address (NEXT_PUBLIC_BASE_URL). Until then they stay static; Google Wallet passes still update.</Callout>
            ) : null}
          </div>
        </SettingsRow>
      </Card>
    </div>
  );
}
