"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";
import { Field, Input } from "@/components/ui/field";
import { verifySuperAdminMfa } from "@/app/actions/super-admin-mfa";

export function SuperAdminMfaPrompt({ enrolled = true }: { enrolled?: boolean }) {
  const router = useRouter();
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  // No code can pass yet, so say what is missing and why it matters.
  if (!enrolled) {
    return (
      <div className="mx-auto w-full max-w-[440px] py-10 sm:py-16">
        <div className="flex flex-col gap-5 rounded-2xl border border-line bg-canvas p-6 shadow-raised sm:p-8">
          <span aria-hidden className="flex size-12 items-center justify-center rounded-full bg-muted text-ink">
            <ShieldCheck className="size-6" />
          </span>
          <div className="flex flex-col gap-2">
            <h1 className="text-h1 text-ink">Set up an authenticator first</h1>
            <p className="text-body-ui text-ink-secondary">The super-admin area asks for a code from an authenticator app, and this account does not have one yet.</p>
          </div>
          <Callout tone="warning" role="alert" title="This account is not protected yet.">
            Until an authenticator is set up, anyone who can sign in to this account can add their own and open the super-admin area. Set one up now.
          </Callout>
          <Button asChild variant="primary" size="lg" fullWidth>
            <Link href="/account/security">Open Account security</Link>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-[440px] py-10 sm:py-16">
      <form
        className="flex flex-col gap-5 rounded-2xl border border-line bg-canvas p-6 shadow-raised sm:p-8"
        onSubmit={(event) => {
          event.preventDefault();
          startTransition(async () => {
            setError(null);
            let result: Awaited<ReturnType<typeof verifySuperAdminMfa>>;
            try {
              result = await verifySuperAdminMfa({ code });
            } catch {
              setError("Could not reach the server. Check your connection and try again.");
              return;
            }
            if (!result.ok) {
              setError(result.error);
              return;
            }
            router.replace("/super-admin");
            router.refresh();
          });
        }}
      >
        <span aria-hidden className="flex size-12 items-center justify-center rounded-full bg-muted text-ink">
          <ShieldCheck className="size-6" />
        </span>
        <div className="flex flex-col gap-2">
          <h1 className="text-h1 text-ink">Verify super-admin access</h1>
          <p className="text-body-ui text-ink-secondary">Enter a current code from your authenticator app. This separate verification expires after 10 minutes.</p>
        </div>
        {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
        <Field label="Six-digit authenticator code" required>
          <Input
            autoFocus
            autoComplete="one-time-code"
            inputMode="numeric"
            className="font-mono text-lg tracking-[0.3em]"
            onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
            value={code}
          />
        </Field>
        <Button type="submit" variant="primary" size="lg" fullWidth loading={pending} loadingLabel="Verifying…" disabled={code.length !== 6}>
          Verify and continue
        </Button>
        <p className="text-caption text-ink-muted">
          MFA is required for this panel. Set it up from{" "}
          <Link href="/account/security" className="font-semibold text-ink underline underline-offset-4">Account security</Link>{" "}
          if it is not enabled.
        </p>
      </form>
    </div>
  );
}
