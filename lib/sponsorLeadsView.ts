import "server-only";

import { prisma } from "@/lib/db";
import { SPONSOR_LEADS_PAGE_MAX, holderIdentity, sponsorLeadsOpen } from "@/lib/sponsorLeads";

/*
 * What the sponsor portal shows of a sponsor's leads (docs/SPONSOR_PORTAL.md,
 * "Leads"). The mutations are in lib/core/sponsorLeads.ts. A lead holds which
 * fields a guest shared; the values are read from the registration now, so a
 * withdrawn, cancelled or anonymised registration shows nothing.
 */

type LeadRow = { id: string; sharesName: boolean; sharesEmail: boolean; consentAt: Date; rsvp: { guestName: string | null; guestEmail: string | null; user: { name: string | null; email: string | null } | null } };

export const leadRowSelect = {
  id: true,
  sharesName: true,
  sharesEmail: true,
  consentAt: true,
  rsvp: { select: { guestName: true, guestEmail: true, user: { select: { name: true, email: true } } } },
} as const;

/** One lead as its sponsor sees it: only the fields the guest chose. */
export function leadForSponsor(lead: LeadRow) {
  const identity = holderIdentity(lead.rsvp);
  return {
    id: lead.id,
    name: lead.sharesName ? identity.name : null,
    email: lead.sharesEmail ? identity.email : null,
    sharedAt: lead.consentAt.toISOString(),
  };
}

export type SponsorLeadsPortalView = {
  /** Null while the organisers have lead capture off. */
  boothCode: string | null;
  open: boolean;
  total: number;
  leads: Array<{ id: string; name: string | null; email: string | null; sharedAt: string }>;
};

/**
 * The portal's Leads card for a contact's own sponsor, or null when lead
 * capture is off and nobody ever shared (the portal then shows nothing).
 * Newest first, at most `SPONSOR_LEADS_PAGE_MAX`; the download has them all.
 */
export async function loadSponsorLeadsForPortal(sponsorId: string, now: Date = new Date()): Promise<SponsorLeadsPortalView | null> {
  const sponsor = await prisma.eventSponsor.findUnique({
    where: { id: sponsorId },
    select: { boothCode: true, event: { select: { status: true, endDateTime: true, page: { select: { isPublished: true } } } }, _count: { select: { leads: true } } },
  });
  if (!sponsor || (!sponsor.boothCode && sponsor._count.leads === 0)) return null;
  const leads = await prisma.sponsorLead.findMany({ where: { sponsorId }, orderBy: [{ consentAt: "desc" }, { id: "desc" }], take: SPONSOR_LEADS_PAGE_MAX, select: leadRowSelect });
  return {
    boothCode: sponsor.boothCode,
    open: sponsorLeadsOpen({ status: sponsor.event.status, endDateTime: sponsor.event.endDateTime, pageReleased: sponsor.event.page?.isPublished === true }, now),
    total: sponsor._count.leads,
    leads: leads.map(leadForSponsor),
  };
}
