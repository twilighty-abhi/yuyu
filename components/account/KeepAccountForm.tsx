"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { keepAccountAction } from "@/app/actions/account-deletion";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";

export function KeepAccountForm({ token }: { token: string }) {
  const router = useRouter();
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
          try { result = await keepAccountAction({ token }); }
          catch { setError("This is temporarily unavailable. Please try again."); return; }
          if (!result.ok) { setError(result.error); return; }
          router.replace("/login?notice=account-kept");
        });
      }}
    >
      <p className="text-center text-body-ui text-ink-secondary">
        Your account is scheduled for deletion. Choose <strong>Keep my account</strong> to cancel the deletion, then sign in as usual.
      </p>
      {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
      <Button type="submit" variant="primary" size="lg" fullWidth disabled={pending}>
        {pending ? "Keeping your account…" : "Keep my account"}
      </Button>
    </form>
  );
}
