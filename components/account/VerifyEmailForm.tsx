"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { confirmEmailVerification } from "@/app/actions/auth";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";
import { Field, PasswordInput } from "@/components/ui/field";

export function VerifyEmailForm({ token }: { token: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[]>>({});

  return (
    <form
      className="flex w-full flex-col gap-5 text-left"
      onSubmit={(event) => {
        event.preventDefault();
        setError(null);
        setFieldErrors({});
        startTransition(async () => {
          let result;
          try { result = await confirmEmailVerification({ token, password }); }
          catch { setError("Email verification is temporarily unavailable. Please try again."); return; }
          if (!result.ok) {
            setError(result.error);
            setFieldErrors(result.fieldErrors ?? {});
            return;
          }
          setPassword("");
          router.replace("/login?verified=1");
          router.refresh();
        });
      }}
    >
      <p className="text-center text-body-ui text-ink-secondary">
        Enter the password you chose when you created the account. Confirming your email activates your account and lets you create events.
      </p>
      {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
      <Field label="Password" required error={fieldErrors.password?.[0]}>
        <PasswordInput value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" maxLength={128} />
      </Field>
      <Button type="submit" variant="primary" size="lg" fullWidth disabled={pending || password.length === 0}>
        {pending ? "Confirming…" : "Confirm email"}
      </Button>
      <p className="text-center text-caption text-ink-muted">
        Didn’t create this account, or don’t know its password?{" "}
        <Link href="/reset-password" className="font-semibold text-ink-secondary underline underline-offset-4 hover:text-ink">
          Reset the password
        </Link>{" "}
        to confirm your email and choose your own.
      </p>
    </form>
  );
}
