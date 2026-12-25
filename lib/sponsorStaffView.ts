import "server-only";

import { prisma } from "@/lib/db";
import { maskStaffEmail, sponsorStaffOpen } from "@/lib/sponsorStaff";

/*
 * What the sponsor portal shows of a sponsor's staff passes
 * (docs/SPONSOR_PORTAL.md, "Staff passes"). The mutations are in
 * lib/core/sponsorStaff.ts.
 */

export type SponsorStaffPortalView = {
  limit: number;
  /** False once the event ended or was cancelled: the list stays, nothing changes. */
  open: boolean;
  passes: Array<{ id: string; name: string; email: string; checkedIn: boolean }>;
};

/**
 * The portal's staff section, or null when the sponsor has no passes and
 * none to give (the portal then shows nothing). Addresses are masked
 * (`maskStaffEmail`); never a ticket token or link.
 */
export async function loadSponsorStaffForPortal(sponsorId: string, now: Date = new Date()): Promise<SponsorStaffPortalView | null> {
  const sponsor = await prisma.eventSponsor.findUnique({
    where: { id: sponsorId },
    select: {
      staffPassLimit: true,
      event: { select: { status: true, endDateTime: true } },
      staffPasses: { orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, guestName: true, guestEmail: true, checkedInAt: true } },
    },
  });
  if (!sponsor || (sponsor.staffPassLimit === 0 && sponsor.staffPasses.length === 0)) return null;
  return {
    limit: sponsor.staffPassLimit,
    open: sponsorStaffOpen(sponsor.event, now),
    passes: sponsor.staffPasses.map((pass) => ({ id: pass.id, name: pass.guestName ?? "", email: maskStaffEmail(pass.guestEmail ?? ""), checkedIn: pass.checkedInAt !== null })),
  };
}
