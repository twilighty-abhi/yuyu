"use client";

import { useState, useTransition } from "react";
import { confirmEmailChangeAction } from "@/app/actions/account-email";
import { signOutAndClearDevice as signOut } from "@/lib/signOut.client";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";

export function ConfirmEmailChangeForm({ token }: { token: string }) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="flex w-full flex-col gap-5 text-left"
      onSubmit={(event) => {
        event.preventDefault();
        setError(null);
        startTransition(async () => {
          let result;
          try { result = await confirmEmailChangeAction({ token }); }
          catch { setError("Email change is temporarily unavailable. Please try again."); return; }
          if (!result.ok) { setError(result.error); return; }
          // The change signed the account out everywhere; clear this browser's cookie too.
          await signOut({ callbackUrl: "/login?notice=email-changed" });
        });
      }}
    >
      <p className="text-center text-body-ui text-ink-secondary">
        Confirm to make this the address you sign in with. You&apos;ll be signed out everywhere and can sign in again with the new address.
      </p>
      {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
      <Button type="submit" variant="primary" size="lg" fullWidth disabled={pending}>
        {pending ? "Confirming…" : "Confirm new email"}
      </Button>
    </form>
  );
}
