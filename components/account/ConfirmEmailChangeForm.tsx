"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { confirmEmailChangeAction } from "@/app/actions/account-email";
import { signOutAndClearDevice as signOut } from "@/lib/signOut.client";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";

/**
 * Shown only to a signed-in visitor. The server decides whether this account
 * is the one the link was issued for; a refusal leaves the link usable, so
 * "Use a different account" signs out and returns here after the next sign-in.
 */
export function ConfirmEmailChangeForm({ token, signedInAs, loginHref }: { token: string; signedInAs: string | null; loginHref: string }) {
  const [pending, startTransition] = useTransition();
  const [switching, startSwitch] = useTransition();
  const [error, setError] = useState<string | null>(null);
  // The session ended after the page rendered (expiry, or a sign-out in another tab).
  const [signedOut, setSignedOut] = useState(false);
  return (
    <form
      className="flex w-full flex-col gap-5 text-left"
      onSubmit={(event) => {
        event.preventDefault();
        setError(null);
        setSignedOut(false);
        startTransition(async () => {
          let result;
          try { result = await confirmEmailChangeAction({ token }); }
          catch { setError("Email change is temporarily unavailable. Please try again."); return; }
          if (!result.ok) { setError(result.error); setSignedOut(result.reauthRequired === true); return; }
          // The change signed the account out everywhere; clear this browser's cookie too.
          await signOut({ callbackUrl: "/login?notice=email-changed" });
        });
      }}
    >
      <p className="text-center text-body-ui text-ink-secondary">
        Confirm to make this the address you sign in with. You&apos;ll be signed out everywhere and can sign in again with the new address.
      </p>
      <p className="text-center text-caption text-ink-muted">
        {signedInAs ? <>You&apos;re signed in as <span className="text-ink wrap-anywhere">{signedInAs}</span>. </> : null}
        This works only from the account that asked for the change.
      </p>
      {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
      {signedOut ? (
        <Button asChild variant="primary" size="lg" fullWidth>
          <Link href={loginHref}>Sign in to continue</Link>
        </Button>
      ) : null}
      <Button type="submit" variant={signedOut ? "secondary" : "primary"} size="lg" fullWidth disabled={pending || switching}>
        {pending ? "Confirming…" : "Confirm new email"}
      </Button>
      <Button
        type="button"
        variant="quiet"
        size="md"
        fullWidth
        disabled={pending || switching}
        onClick={() => startSwitch(async () => { await signOut({ callbackUrl: loginHref }); })}
      >
        {switching ? "Signing out…" : "Use a different account"}
      </Button>
    </form>
  );
}
