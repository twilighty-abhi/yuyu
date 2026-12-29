"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { MailCheck, MailWarning } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Callout, Chip } from "@/components/ui/display";
import { Field, Input, ReadOnlyValue } from "@/components/ui/field";
import { resendEmailVerification } from "@/app/actions/auth";
import { cancelEmailChangeAction, requestEmailChangeAction } from "@/app/actions/account-email";
import { AccountCard } from "@/components/account/AccountCard";
import { reauthLoginHref } from "@/components/auth/useActionErrorToast";

/**
 * Address and verification status. Confirming happens from the emailed link
 * (/verify-email); here an unverified password account can ask for a new one.
 * Changing the address sends a link to the new one (/confirm-email); it takes
 * over only once that link is used (docs/ACCOUNT_DELETION.md).
 */
export function AccountEmailCard({ email, verified, canResend, pendingEmail, proof }: { email: string | null; verified: boolean; canResend: boolean; pendingEmail: string | null; proof: "totp" | "password" | "none" }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [status, setStatus] = useState<{ tone: "success" | "danger"; text: string; reauth?: boolean } | null>(null);
  const [changing, setChanging] = useState(false);
  const [newEmail, setNewEmail] = useState("");
  // The current password, or an authenticator code with two-step verification on (lib/accountProof.ts).
  const [secret, setSecret] = useState("");

  return (
    <AccountCard
      id="account-email"
      title="Email"
      description="Where Yuyu sends your tickets and account emails."
      action={verified ? (
        <Chip size="sm" tone="success" icon={<MailCheck />}>Verified</Chip>
      ) : (
        <Chip size="sm" tone="warning" icon={<MailWarning />}>Not verified</Chip>
      )}
    >
      <div className="flex flex-col gap-4">
        <ReadOnlyValue value={email ?? "No email address"} />
        {status ? (
          <Callout tone={status.tone} role={status.tone === "danger" ? "alert" : "status"}>
            {status.text}
            {status.reauth ? (
              <>
                {" "}
                <a href={reauthLoginHref("/account")} className="font-semibold underline underline-offset-4">Sign in again</a>
              </>
            ) : null}
          </Callout>
        ) : null}
        {pendingEmail ? (
          <div className="flex flex-col gap-2 rounded-xl border border-line p-3">
            <p className="text-body-ui text-ink-secondary [overflow-wrap:anywhere]">
              Waiting for you to confirm <strong className="text-ink">{pendingEmail}</strong>. Open the link we sent there within an hour.
            </p>
            <Button
              variant="quiet"
              size="sm"
              className="self-start"
              disabled={pending}
              onClick={() => {
                setStatus(null);
                startTransition(async () => {
                  let result;
                  try { result = await cancelEmailChangeAction(); }
                  catch { setStatus({ tone: "danger", text: "Email change is temporarily unavailable. Please try again." }); return; }
                  if (!result.ok) setStatus({ tone: "danger", text: result.error });
                  router.refresh();
                });
              }}
            >
              Cancel change
            </Button>
          </div>
        ) : null}
        {changing ? (
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              setStatus(null);
              startTransition(async () => {
                let result;
                const proofInput = proof === "totp" ? { code: secret } : proof === "password" ? { currentPassword: secret } : {};
                try { result = await requestEmailChangeAction({ email: newEmail, ...proofInput }); }
                catch { setStatus({ tone: "danger", text: "Email change is temporarily unavailable. Please try again." }); return; }
                if (!result.ok) { setStatus({ tone: "danger", text: result.error, reauth: result.reauthRequired }); return; }
                setStatus({ tone: "success", text: `If ${result.data?.pendingEmail ?? "that address"} can be used, a confirmation link is on its way to it. Your current address stays until you open the link.` });
                setChanging(false);
                setNewEmail("");
                setSecret("");
                router.refresh();
              });
            }}
          >
            <Field label="New email address" helperText="We send a link to the new address. You'll be signed out everywhere once you confirm it.">
              <Input type="email" value={newEmail} onChange={(event) => setNewEmail(event.target.value)} autoComplete="email" maxLength={254} required />
            </Field>
            {proof === "password" ? (
              <Field label="Current password" helperText="To confirm it's you.">
                <Input type="password" value={secret} onChange={(event) => setSecret(event.target.value)} autoComplete="current-password" maxLength={128} required />
              </Field>
            ) : proof === "totp" ? (
              <Field label="Authenticator code" helperText="Two-step verification is on, so enter the six-digit code from your authenticator app.">
                <Input value={secret} onChange={(event) => setSecret(event.target.value)} autoComplete="one-time-code" inputMode="numeric" maxLength={32} required />
              </Field>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" variant="primary" disabled={pending || newEmail.trim().length === 0 || (proof !== "none" && secret.trim().length === 0)}>{pending ? "Sending…" : "Send confirmation link"}</Button>
              <Button type="button" variant="quiet" disabled={pending} onClick={() => { setChanging(false); setSecret(""); }}>Cancel</Button>
            </div>
          </form>
        ) : (
          <Button variant="secondary" className="self-start" disabled={pending} onClick={() => { setStatus(null); setChanging(true); }}>
            Change email address
          </Button>
        )}
        {!verified && email ? (
          <div className="flex flex-col gap-3">
            {canResend ? (
              <Button
                variant="secondary"
                className="self-start"
                disabled={pending}
                onClick={() => {
                  setStatus(null);
                  startTransition(async () => {
                    let result;
                    try { result = await resendEmailVerification({ email }); }
                    catch { setStatus({ tone: "danger", text: "Email verification is temporarily unavailable. Please try again." }); return; }
                    if (!result.ok) setStatus({ tone: "danger", text: result.error });
                    else setStatus({ tone: "success", text: "If your address still needs confirming, a new verification link is on its way." });
                  });
                }}
              >
                {pending ? "Sending…" : "Resend verification email"}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </AccountCard>
  );
}
