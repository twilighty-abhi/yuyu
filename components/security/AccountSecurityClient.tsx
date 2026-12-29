"use client";

import { useState, useTransition } from "react";
import { signOutAndClearDevice as signOut } from "@/lib/signOut.client";
import QRCode from "react-qr-code";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Callout, Chip } from "@/components/ui/display";
import { Field, Input } from "@/components/ui/field";
import {
  beginMfaEnrollment,
  confirmMfaEnrollment,
  disableMfa,
  regenerateRecoveryCodes,
} from "@/app/actions/security";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { AccountCard } from "@/components/account/AccountCard";

/** Two-step verification card: authenticator enrolment, recovery codes, and disabling. */
export function AccountSecurityClient(props: { mfaEnabled: boolean; recoveryCodesRemaining: number; hasPassword: boolean }) {
  const [enabled, setEnabled] = useState(props.mfaEnabled);
  const [enrollment, setEnrollment] = useState<{
    secret: string;
    uri: string;
  } | null>(null);
  const [code, setCode] = useState("");
  // A password account confirms its current password before setup starts (lib/accountProof.ts).
  const [askingPassword, setAskingPassword] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  // Codes from a first setup end the session; a replaced set does not.
  const [codesFromSetup, setCodesFromSetup] = useState(false);
  const [codesRemaining, setCodesRemaining] = useState(props.recoveryCodesRemaining);
  const [newCodesCode, setNewCodesCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const [confirming, setConfirming] = useState(false);
  const run = (task: () => Promise<void>) =>
    startTransition(async () => {
      setError(null);
      try { await task(); }
      catch { setError("Security settings are temporarily unavailable. Please try again."); }
    });

  const startEnrollment = () =>
    run(async () => {
      const result = await beginMfaEnrollment(props.hasPassword ? { currentPassword } : {});
      if (!result.ok || !result.data)
        setError(
          result.ok ? "Could not start MFA setup." : result.error,
        );
      else {
        setEnrollment(result.data);
        setAskingPassword(false);
        setCurrentPassword("");
      }
    });

  return (
    <AccountCard
      id="mfa"
      title="Two-step verification"
      description="Ask for a six-digit authenticator code when you sign in with your password."
      action={enabled ? (
        <Chip size="sm" tone="success" icon={<ShieldCheck />}>On</Chip>
      ) : (
        <Chip size="sm" tone="warning" icon={<ShieldAlert />}>Off</Chip>
      )}
    >
      <div className="flex flex-col gap-4">
        {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}

        {!enabled ? (
          <div className="flex flex-col gap-4 rounded-xl bg-warning-bg p-4 text-warning-fg sm:flex-row sm:items-center sm:p-5">
            <ShieldAlert aria-hidden className="size-5 shrink-0" />
            <p className="min-w-0 flex-1 text-body-ui">Add an authenticator app so a stolen password isn’t enough. Google sign-in follows your Google security.</p>
            {!enrollment && !askingPassword ? (
              <Button variant="primary" className="w-full shrink-0 sm:w-auto" disabled={pending} onClick={() => (props.hasPassword ? setAskingPassword(true) : startEnrollment())}>
                Set up authenticator
              </Button>
            ) : null}
          </div>
        ) : null}

        {!enabled && !enrollment && askingPassword ? (
          <form
            className="flex flex-col gap-2 sm:flex-row sm:items-end"
            onSubmit={(event) => {
              event.preventDefault();
              startEnrollment();
            }}
          >
            <Field label="Current password" helperText="To confirm it's you before adding an authenticator." className="sm:w-72">
              <Input type="password" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} autoComplete="current-password" maxLength={128} required />
            </Field>
            <Button type="submit" variant="primary" disabled={pending || !currentPassword}>
              Continue
            </Button>
            <Button type="button" variant="quiet" disabled={pending} onClick={() => { setAskingPassword(false); setCurrentPassword(""); }}>
              Cancel
            </Button>
          </form>
        ) : null}

        {enabled ? (
          <div className="flex items-start gap-3 rounded-xl bg-success-bg p-4 text-success-fg sm:p-5">
            <ShieldCheck aria-hidden className="mt-0.5 size-5 shrink-0" />
            <p className="min-w-0 flex-1 text-body-ui">Password sign-in needs a six-digit authenticator code. Google sign-in follows your Google security.</p>
          </div>
        ) : null}

        {recoveryCodes.length > 0 ? (
          <Callout tone="warning" title="Save these one-time recovery codes now.">
            <pre className="my-2 whitespace-pre-wrap font-mono text-sm">{recoveryCodes.join("\n")}</pre>
            {codesFromSetup ? (
              <Button size="sm" variant="secondary" onClick={() => void signOut({ callbackUrl: "/login" })}>
                I saved them — sign in again
              </Button>
            ) : (
              <Button size="sm" variant="secondary" onClick={() => setRecoveryCodes([])}>
                I saved them
              </Button>
            )}
          </Callout>
        ) : null}

        {enrollment ? (
          <div className="flex flex-col gap-4 rounded-xl border border-line bg-subtle p-4 sm:flex-row sm:items-start sm:p-5">
            <div className="w-fit rounded-md bg-white p-3">
              <QRCode value={enrollment.uri} size={180} />
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-3">
              <p className="text-body-ui text-ink-secondary">Scan the code with your authenticator app, then enter the six-digit code it shows.</p>
              <p className="break-all text-sm text-ink-secondary">
                Manual key: <span className="font-mono text-ink">{enrollment.secret}</span>
              </p>
              <Field label="Six-digit code">
                <Input value={code} onChange={(event) => setCode(event.target.value)} autoComplete="one-time-code" inputMode="numeric" />
              </Field>
              <Button
                variant="primary"
                className="w-full sm:w-auto sm:self-start"
                disabled={pending}
                onClick={() =>
                  run(async () => {
                    const result = await confirmMfaEnrollment({ code });
                    if (!result.ok || !result.data)
                      setError(
                        result.ok ? "Could not enable MFA." : result.error,
                      );
                    else {
                      setEnabled(true);
                      setEnrollment(null);
                      setRecoveryCodes(result.data.recoveryCodes);
                      setCodesFromSetup(true);
                      setCodesRemaining(result.data.recoveryCodes.length);
                      setCode("");
                    }
                  })
                }
              >
                Verify and enable
              </Button>
            </div>
          </div>
        ) : null}

        {enabled && recoveryCodes.length === 0 ? (
          <div className="flex flex-col gap-3 border-t border-line pt-4">
            <div className="flex flex-col gap-1">
              <h3 className="text-label text-ink">Recovery codes</h3>
              <p className="text-body-ui text-ink-muted">
                {codesRemaining === 1 ? "1 unused code left." : `${codesRemaining} unused codes left.`} Get a new set if you are running low or think someone has seen them. The old codes stop working straight away.
              </p>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
              <Field label="Authenticator code" className="sm:w-72">
                <Input value={newCodesCode} onChange={(event) => setNewCodesCode(event.target.value)} autoComplete="one-time-code" inputMode="numeric" />
              </Field>
              <Button
                variant="secondary"
                disabled={pending || !newCodesCode.trim()}
                onClick={() =>
                  run(async () => {
                    const result = await regenerateRecoveryCodes({ code: newCodesCode });
                    if (!result.ok || !result.data) setError(result.ok ? "Could not create new recovery codes." : result.error);
                    else {
                      setRecoveryCodes(result.data.recoveryCodes);
                      setCodesFromSetup(false);
                      setCodesRemaining(result.data.recoveryCodes.length);
                      setNewCodesCode("");
                    }
                  })
                }
              >
                Get new recovery codes
              </Button>
            </div>
          </div>
        ) : null}

        {enabled && recoveryCodes.length === 0 ? (
          <div className="flex flex-col gap-2 border-t border-line pt-4 sm:flex-row sm:items-end">
            <Field label="Authenticator or recovery code" className="sm:w-72">
              <Input value={code} onChange={(event) => setCode(event.target.value)} autoComplete="one-time-code" />
            </Field>
            <Button variant="dangerQuiet" disabled={pending || !code.trim()} onClick={() => setConfirming(true)}>
              Disable MFA
            </Button>
          </div>
        ) : null}
      </div>
      <ConfirmationDialog
        open={confirming}
        title="Disable multi-factor authentication?"
        message="Password sign-in will no longer require an authenticator code. You will be signed out on success."
        confirmLabel="Disable MFA"
        loading={pending}
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false);
          run(async () => {
            const result = await disableMfa({ code });
            if (!result.ok) setError(result.error);
            else {
              setEnabled(false);
              setCode("");
              await signOut({ callbackUrl: "/login" });
            }
          });
        }}
      />
    </AccountCard>
  );
}
