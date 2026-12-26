"use client";

import { useState, useTransition } from "react";
import { MailCheck } from "lucide-react";
import { requestGuestDataLinkAction } from "@/app/actions/guest-data";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";

/**
 * The /my-data form (docs/ACCOUNT_DELETION.md#guests-without-an-account).
 * Every valid address gets the same answer, so the page never says whether
 * an address has registrations.
 */
export function GuestDataRequestForm() {
  const [pending, startTransition] = useTransition();
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (sent) {
    return (
      <div role="status" className="flex flex-col items-start gap-3 rounded-lg bg-success-bg p-5 text-success-fg">
        <MailCheck aria-hidden className="size-8" />
        <p className="text-body font-semibold">Check your inbox</p>
        <p className="text-body-ui">{sent}</p>
        <Button variant="secondary" size="sm" onClick={() => { setSent(null); setEmail(""); }}>
          Use another address
        </Button>
      </div>
    );
  }

  return (
    <form
      className="flex flex-col gap-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        setError(null);
        startTransition(async () => {
          let result;
          try {
            result = await requestGuestDataLinkAction({ email });
          } catch {
            setError("This is temporarily unavailable. Please try again.");
            return;
          }
          if (!result.ok) {
            setError(result.error);
            return;
          }
          setSent(result.data?.message ?? "Check your inbox for a link.");
        });
      }}
    >
      <Field label="Email address" helperText="The address you registered with." error={error ?? undefined}>
        <Input type="email" name="email" autoComplete="email" inputMode="email" maxLength={254} value={email} onChange={(event) => setEmail(event.target.value)} required />
      </Field>
      <Button type="submit" variant="primary" className="self-start" loading={pending} loadingLabel="Sending…">
        Email me a link
      </Button>
    </form>
  );
}
