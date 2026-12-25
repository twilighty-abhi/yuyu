"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";

/**
 * The button on /follow/confirm/{token} (docs/FOLLOWERS.md). Opening the
 * link changes nothing (mail scanners open links); this POST confirms.
 */
export function FollowConfirmButton({ token, organisationName, organisationSlug }: { token: string; organisationName: string; organisationSlug: string }) {
  const [pending, startTransition] = useTransition();
  const [state, setState] = useState<"idle" | "done" | { error: string }>("idle");

  if (state === "done") {
    return (
      <div role="status" className="flex flex-col items-start gap-3 rounded-lg bg-success-bg p-5 text-success-fg">
        <CheckCircle2 aria-hidden className="size-8" />
        <p className="text-body font-semibold">You&rsquo;re following {organisationName}.</p>
        <p className="text-body-ui">We&rsquo;ll email you when they announce a new event. Every email has a link to stop.</p>
        <Button asChild variant="secondary" size="sm">
          <Link href={`/${organisationSlug}`}>See their events</Link>
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-start gap-3">
      {typeof state === "object" ? <Callout tone="danger" role="alert">{state.error}</Callout> : null}
      <Button
        variant="primary"
        loading={pending}
        loadingLabel="Confirming…"
        onClick={() =>
          startTransition(async () => {
            try {
              const response = await fetch("/api/follow/confirm", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ token }),
              });
              const body = (await response.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
              setState(response.ok && body?.ok ? "done" : { error: body?.error ?? "Could not confirm. Please try again." });
            } catch {
              setState({ error: "Could not reach the server. Check your connection and try again." });
            }
          })
        }
      >
        Yes, follow {organisationName}
      </Button>
    </div>
  );
}
