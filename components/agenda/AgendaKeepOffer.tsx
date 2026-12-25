"use client";

import { useEffect, useState } from "react";
import { Star } from "lucide-react";
import { keepLocalAgendaStars } from "@/app/actions/agenda";
import { Button } from "@/components/ui/button";
import { localAgendaKey, parseLocalAgenda } from "@/lib/agenda";

/**
 * The registration confirmation's offer to keep stars made in this browser
 * before registering (docs/FEATURES.md, "Personal agenda"). With the new
 * ticket in hand (an account's registration) the stars are added at once on
 * request; a guest's ticket goes only to their email, so they are told to open
 * it on this device, where the ticket page makes the same offer.
 */
export function AgendaKeepOffer({ orgSlug, eventSlug, ticketToken }: { orgSlug: string; eventSlug: string; ticketToken: string | null }) {
  const key = localAgendaKey(orgSlug, eventSlug);
  const [ids, setIds] = useState<string[]>([]);
  const [state, setState] = useState<"idle" | "saving" | "done" | "error">("idle");
  const [message, setMessage] = useState("");

  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        setIds(parseLocalAgenda(window.localStorage.getItem(key)));
      } catch {
        setIds([]);
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [key]);

  if (ids.length === 0) return null;
  const count = ids.length === 1 ? "1 session" : `${ids.length} sessions`;

  if (!ticketToken) {
    return (
      <p className="flex items-start gap-2 text-body-ui" data-testid="agenda-keep-offer">
        <Star aria-hidden className="mt-0.5 size-4 shrink-0" />
        You starred {count} in this browser. Open your ticket from the email on this device to add them to your agenda.
      </p>
    );
  }

  function keep() {
    setState("saving");
    void keepLocalAgendaStars({ ticketToken, sessionIds: ids })
      .then((result) => {
        if (!result.ok) {
          setState("error");
          setMessage(result.error);
          return;
        }
        try {
          window.localStorage.removeItem(key);
        } catch {
          // Storage turned off: nothing to clear.
        }
        setState("done");
        setMessage(result.data?.added === 1 ? "1 session added to your agenda." : `${result.data?.added ?? 0} sessions added to your agenda.`);
      })
      .catch(() => {
        setState("error");
        setMessage("Your agenda couldn't be saved. Please try again.");
      });
  }

  return (
    <div className="flex w-full flex-col items-start gap-2 rounded-lg bg-canvas p-3 text-ink" data-testid="agenda-keep-offer">
      {state === "done" ? (
        <p role="status" className="text-body-ui font-semibold">{message}</p>
      ) : (
        <>
          <p className="flex items-start gap-2 text-body-ui">
            <Star aria-hidden className="mt-0.5 size-4 shrink-0 text-accent-text" />
            You starred {count} before registering. Keep them in your agenda?
          </p>
          <Button size="sm" variant="secondary" onClick={keep} loading={state === "saving"} disabled={state === "saving"}>
            Add to my agenda
          </Button>
          {state === "error" ? <p role="alert" className="text-sm font-semibold text-danger-fg">{message}</p> : null}
        </>
      )}
    </div>
  );
}
