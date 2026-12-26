"use client";

import { useState } from "react";
import { Card, CardHeader, Callout, OrgLogo } from "@/components/ui/display";
import type { SharedLead } from "@/lib/sponsorLeads";
import { SponsorShareControls } from "./SponsorShareControls";

type Sponsor = { id: string; name: string; logoUrl: string | null };
type Lead = SharedLead & { sponsorId: string; sponsorName: string };

/**
 * Ticket page → Share with sponsors (docs/SPONSOR_PORTAL.md, "Leads"). Lists
 * the event's sponsors that take details, and every sponsor this
 * registration shared with, each with withdraw. The guest acts with their
 * ticket link; a ticket that belongs to an account needs that account signed
 * in to share (`canShare` false shows why), but can always withdraw.
 */
export function TicketSponsorShares(props: {
  ticketToken: string;
  organiserName: string;
  holder: { name: string | null; email: string | null };
  open: boolean;
  /** Why this ticket can't share right now (an account's ticket while signed out, a child's ticket), or null. */
  blockedReason: string | null;
  sponsors: Sponsor[];
  leads: Lead[];
}) {
  const { ticketToken, organiserName, holder, open, blockedReason } = props;
  const canShare = blockedReason === null;
  const [leads, setLeads] = useState(() => new Map(props.leads.map((lead) => [lead.sponsorId, lead])));
  // Sponsors taking details, then any sponsor shared with earlier that no longer does (withdraw only).
  const rows: Array<{ sponsor: Sponsor; takesDetails: boolean }> = [
    ...props.sponsors.map((sponsor) => ({ sponsor, takesDetails: true })),
    ...props.leads.filter((lead) => !props.sponsors.some((sponsor) => sponsor.id === lead.sponsorId)).map((lead) => ({ sponsor: { id: lead.sponsorId, name: lead.sponsorName, logoUrl: null }, takesDetails: false })),
  ];

  return (
    <Card as="section" aria-labelledby="ticket-sponsors-title">
      <CardHeader
        titleAs="h2"
        title={<span id="ticket-sponsors-title">Share with sponsors</span>}
        description="Visiting a sponsor's stand? Choose a sponsor to share your name or email with. They only get what you choose, never your ticket."
      />
      {blockedReason && open ? (
        <Callout tone="info" className="mb-3">
          {blockedReason}
        </Callout>
      ) : null}
      <ul className="flex flex-col divide-y divide-line">
        {rows.map(({ sponsor, takesDetails }) => {
          const lead = leads.get(sponsor.id) ?? null;
          if (!lead && (!canShare || !takesDetails)) {
            return (
              <li key={sponsor.id} className="flex items-center gap-3 py-3">
                <OrgLogo name={sponsor.name} src={sponsor.logoUrl} size="sm" />
                <span className="wrap-anywhere text-body-ui font-semibold text-ink">{sponsor.name}</span>
              </li>
            );
          }
          return (
            <li key={sponsor.id} className="flex flex-col gap-2 py-3">
              <div className="flex items-center gap-3">
                <OrgLogo name={sponsor.name} src={sponsor.logoUrl} size="sm" />
                <span className="wrap-anywhere text-body-ui font-semibold text-ink">{sponsor.name}</span>
              </div>
              <SponsorShareControls
                sponsorName={sponsor.name}
                organiserName={organiserName}
                target={{ kind: "sponsor", sponsorId: sponsor.id }}
                ticketToken={ticketToken}
                holder={holder}
                lead={lead}
                open={open && canShare && takesDetails}
                onChange={(next) =>
                  setLeads((previous) => {
                    const copy = new Map(previous);
                    if (next) copy.set(sponsor.id, { ...next, sponsorId: sponsor.id, sponsorName: sponsor.name });
                    else copy.delete(sponsor.id);
                    return copy;
                  })
                }
              />
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
