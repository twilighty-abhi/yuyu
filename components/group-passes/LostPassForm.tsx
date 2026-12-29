"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";
import { Field, Input } from "@/components/ui/field";
import { lostPassAction } from "@/app/actions/group-passes";

/** "Lost your pass?" on the public group page. The reply never says whether the email has a booking. */
export function LostPassForm({ orgSlug, groupSlug, preview = false }: { orgSlug: string; groupSlug: string; preview?: boolean }) {
  const [email, setEmail] = useState("");
  const [reply, setReply] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  return (
    <form
      id="lost-pass"
      noValidate
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        setError(null);
        startTransition(async () => {
          const res = await lostPassAction({ orgSlug, groupSlug, email });
          if (res.ok) {
            setReply(res.data.message);
            setEmail("");
          } else setError(res.error);
        });
      }}
    >
      <p className="text-body-ui text-ink-muted">Enter the email you registered with and we&apos;ll send a new link to manage your booking, with links to your passes. Your earlier manage link keeps working until you change something with the new one; pass links always keep working.</p>
      {preview ? <p className="text-caption text-ink-muted">Preview: lost-pass emails are sent only once the group is published.</p> : null}
      {reply ? <Callout tone="success" role="status">{reply}</Callout> : null}
      {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
      <Field label="Email" required>
        <Input type="email" autoComplete="email" value={email} maxLength={254} onChange={(event) => setEmail(event.target.value)} />
      </Field>
      <Button type="submit" variant="secondary" loading={pending} loadingLabel="Sending…" className="self-start">
        Send me a new link
      </Button>
    </form>
  );
}
