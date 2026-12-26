import "server-only";

import { SponsorRevisionStatus, type ContentVisibility, type SponsorTier } from "@prisma/client";
import { prisma } from "@/lib/db";
import { loadSponsorReports } from "@/lib/core/sponsorReport";
import { emptySponsorReport, type SponsorReport } from "@/lib/sponsorReport";
import { sponsorBoothUrl } from "@/lib/sponsorLeads";
import { deliverableAppliesTo, deliverableState, dueOnKey, sponsorContactStatus, type DeliverableState, type SponsorContactStatus } from "@/lib/sponsorPortal";

/*
 * Event page · Sponsors (docs/SPONSOR_PORTAL.md): what the organiser's
 * sponsor portal panel shows. Only for viewers with MANAGE_SPONSORS (the
 * panel checks `canManageSponsors` before calling). Never selects a portal
 * token digest: a contact only says whether it has a working link.
 */

export type SponsorContactRow = {
  id: string;
  name: string;
  email: string;
  status: SponsorContactStatus;
  invitedAt: string | null;
  lastOpenedAt: string | null;
};

export type SponsorDeliverableRow = {
  id: string;
  title: string;
  description: string;
  dueOn: string | null;
  requiresFile: boolean;
  tiers: SponsorTier[];
};

export type SponsorProgressRow = {
  deliverableId: string;
  state: DeliverableState;
  submissionId: string | null;
  note: string;
  reviewNote: string;
  file: { name: string; size: number } | null;
  submittedAt: string | null;
};

/** A staff pass as organisers see it (docs/SPONSOR_PORTAL.md, "Staff passes"): never the ticket token. */
export type SponsorStaffRow = {
  id: string;
  name: string;
  email: string;
  checkedInAt: string | null;
  createdAt: string;
};

export type SponsorPortalRow = {
  id: string;
  name: string;
  tier: SponsorTier;
  visibility: ContentVisibility;
  logoUrl: string | null;
  description: string;
  websiteUrl: string | null;
  contacts: SponsorContactRow[];
  pending: { id: string; logoUrl: string | null; description: string; websiteUrl: string | null; submittedAt: string; submittedBy: string | null } | null;
  progress: SponsorProgressRow[];
  staffPassLimit: number;
  staff: SponsorStaffRow[];
  /** Lead capture (docs/SPONSOR_PORTAL.md, "Leads"): the booth link to print, or null while it is off. */
  boothUrl: string | null;
  /** How many guests shared with this sponsor. Organisers see the count only, never who. */
  leadCount: number;
  /** The sponsor report (docs/SPONSOR_PORTAL.md, "Report"): counts only. */
  report: SponsorReport;
  /** Whether the sponsor sees the report in its portal. */
  reportShared: boolean;
};

export type SponsorPortalData = { deliverables: SponsorDeliverableRow[]; sponsors: SponsorPortalRow[] };

/** `origin` builds each sponsor's absolute booth link (lib/publicUrl.ts `getRequestOrigin`). */
export async function loadSponsorPortalData(eventId: string, origin = ""): Promise<SponsorPortalData> {
  const [deliverables, sponsors] = await Promise.all([
    prisma.eventSponsorDeliverable.findMany({
      where: { eventId },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      select: { id: true, title: true, description: true, dueOn: true, requiresFile: true, tiers: true },
    }),
    prisma.eventSponsor.findMany({
      where: { eventId },
      orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
      select: {
        id: true,
        name: true,
        tier: true,
        visibility: true,
        logoUrl: true,
        description: true,
        websiteUrl: true,
        contacts: { orderBy: { createdAt: "asc" }, select: { id: true, name: true, email: true, invitedAt: true, lastOpenedAt: true, portalTokenHash: true } },
        revisions: {
          where: { status: SponsorRevisionStatus.PENDING },
          take: 1,
          select: { id: true, logoUrl: true, description: true, websiteUrl: true, submittedAt: true, submittedBy: { select: { name: true } } },
        },
        submissions: { select: { id: true, deliverableId: true, status: true, note: true, reviewNote: true, fileName: true, fileSize: true, submittedAt: true } },
        staffPassLimit: true,
        staffPasses: { orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, guestName: true, guestEmail: true, checkedInAt: true, createdAt: true } },
        boothCode: true,
        reportShared: true,
        _count: { select: { leads: true } },
      },
    }),
  ]);
  const reports = await loadSponsorReports(eventId, sponsors.map((sponsor) => sponsor.id));
  const deliverableRows: SponsorDeliverableRow[] = deliverables.map((deliverable) => ({
    id: deliverable.id,
    title: deliverable.title,
    description: deliverable.description,
    dueOn: dueOnKey(deliverable.dueOn),
    requiresFile: deliverable.requiresFile,
    tiers: deliverable.tiers,
  }));
  return {
    deliverables: deliverableRows,
    sponsors: sponsors.map((sponsor) => {
      const bySubmission = new Map(sponsor.submissions.map((submission) => [submission.deliverableId, submission]));
      const pending = sponsor.revisions[0];
      return {
        id: sponsor.id,
        name: sponsor.name,
        tier: sponsor.tier,
        visibility: sponsor.visibility,
        logoUrl: sponsor.logoUrl,
        description: sponsor.description,
        websiteUrl: sponsor.websiteUrl,
        contacts: sponsor.contacts.map((contact) => ({
          id: contact.id,
          name: contact.name,
          email: contact.email,
          status: sponsorContactStatus({ hasLink: contact.portalTokenHash !== null, invitedAt: contact.invitedAt, lastOpenedAt: contact.lastOpenedAt }),
          invitedAt: contact.invitedAt?.toISOString() ?? null,
          lastOpenedAt: contact.lastOpenedAt?.toISOString() ?? null,
        })),
        pending: pending
          ? { id: pending.id, logoUrl: pending.logoUrl, description: pending.description, websiteUrl: pending.websiteUrl, submittedAt: pending.submittedAt.toISOString(), submittedBy: pending.submittedBy?.name ?? null }
          : null,
        progress: deliverableRows
          .filter((deliverable) => deliverableAppliesTo(deliverable, sponsor.tier))
          .map((deliverable) => {
            const submission = bySubmission.get(deliverable.id);
            return {
              deliverableId: deliverable.id,
              state: deliverableState(submission),
              submissionId: submission?.id ?? null,
              note: submission?.note ?? "",
              reviewNote: submission?.reviewNote ?? "",
              file: submission?.fileName && submission.fileSize ? { name: submission.fileName, size: submission.fileSize } : null,
              submittedAt: submission?.submittedAt?.toISOString() ?? null,
            };
          }),
        staffPassLimit: sponsor.staffPassLimit,
        staff: sponsor.staffPasses.map((pass) => ({
          id: pass.id,
          name: pass.guestName ?? "",
          email: pass.guestEmail ?? "",
          checkedInAt: pass.checkedInAt?.toISOString() ?? null,
          createdAt: pass.createdAt.toISOString(),
        })),
        boothUrl: sponsor.boothCode ? sponsorBoothUrl(origin, sponsor.boothCode) : null,
        leadCount: sponsor._count.leads,
        report: reports.get(sponsor.id) ?? emptySponsorReport(),
        reportShared: sponsor.reportShared,
      };
    }),
  };
}
