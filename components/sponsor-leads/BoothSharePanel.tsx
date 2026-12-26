"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { loadBoothTicketState } from "@/app/actions/sponsor-leads";
import { Button } from "@/components/ui/button";
import { Callout, Skeleton } from "@/components/ui/display";
import { savedTicketKey } from "@/lib/agenda";
import type { HolderShareState } from "@/lib/sponsorLeads";
import { SponsorShareControls } from "./SponsorShareControls";

function savedTicket(orgSlug: string, eventSlug: string): string | null {
  try {
    const raw = window.localStorage.getItem(savedTicketKey(orgSlug, eventSlug));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { ticketToken?: unknown };
    return typeof parsed.ticketToken === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(parsed.ticketToken) ? parsed.ticketToken : null;
  } catch {
    return null;
  }
}

type Props = {
  boothCode: string;
  sponsorName: string;
  organiserName: string;
  orgSlug: string;
  eventSlug: string;
  open: boolean;
  signedIn: boolean;
  /** The signed-in person's own registration, resolved on the server; null when not signed in or not registered. */
  account: HolderShareState | null;
  signInHref: string;
};

/**
 * The booth page's share panel (docs/SPONSOR_PORTAL.md, "Leads"). A signed-in
 * guest shares as their own registration. Otherwise a ticket saved in this
 * browser when they registered here is used (its email is shown masked).
 * Without either, the guest is told how to share from their ticket page.
 */
export function BoothSharePanel(props: Props) {
  const { boothCode, sponsorName, organiserName, orgSlug, eventSlug, open, signedIn, account, signInHref } = props;
  const accountReady = account?.kind === "ready";
  const [ticket, setTicket] = useState<{ token: string; state: HolderShareState } | null>(null);
  const [checking, setChecking] = useState(!accountReady);

  useEffect(() => {
    if (accountReady) return;
    let current = true;
    // Read in a microtask: the saved ticket lives in this browser only.
    const lookUp = async () => {
      const token = savedTicket(orgSlug, eventSlug);
      if (!token) return;
      const result = await loadBoothTicketState({ boothCode, ticketToken: token });
      if (current && result.ok && result.data && result.data.kind !== "none") setTicket({ token, state: result.data });
    };
    void lookUp()
      .catch(() => undefined)
      .finally(() => {
        if (current) setChecking(false);
      });
    return () => {
      current = false;
    };
  }, [accountReady, boothCode, orgSlug, eventSlug]);

  if (account?.kind === "ready") {
    return (
      <SponsorShareControls
        sponsorName={sponsorName}
        organiserName={organiserName}
        target={{ kind: "booth", boothCode }}
        holder={{ name: account.name, email: account.email }}
        lead={account.lead}
        open={open}
        expanded
      />
    );
  }

  if (checking) return <Skeleton className="h-32 w-full" />;

  if (ticket?.state.kind === "ready") {
    return (
      <SponsorShareControls
        sponsorName={sponsorName}
        organiserName={organiserName}
        target={{ kind: "booth", boothCode }}
        ticketToken={ticket.token}
        holder={{ name: ticket.state.name, email: ticket.state.email }}
        lead={ticket.state.lead}
        open={open}
        expanded
      />
    );
  }

  const state = account?.kind === "not-eligible" || ticket?.state.kind === "not-eligible" ? "not-eligible" : ticket?.state.kind === "sign-in" ? "sign-in" : "none";
  if (state === "not-eligible") {
    return <Callout tone="info">Your registration for this event can&apos;t be used to share details with sponsors.</Callout>;
  }
  if (!open) return null;
  return (
    <div className="flex flex-col gap-3">
      <Callout tone="info" title="Share from your ticket">
        {state === "sign-in"
          ? "You registered with an account. Sign in to it to share your details."
          : signedIn
            ? `We couldn't find a confirmed registration for this event on your account. If you registered without an account, open your ticket from your confirmation email and choose ${sponsorName} under "Share with sponsors".`
            : `Sign in if you registered with an account. Otherwise, open your ticket from your confirmation email and choose ${sponsorName} under "Share with sponsors".`}
      </Callout>
      {!signedIn ? (
        <Button asChild variant="primary" size="md">
          <Link href={signInHref}>Sign in</Link>
        </Button>
      ) : null}
    </div>
  );
}
