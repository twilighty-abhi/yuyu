import "server-only";

import { EventPermission } from "@prisma/client";
import { revalidatePath } from "next/cache";
import type { ActionResult } from "@/app/actions/org";
import { recordAuditEvent } from "@/lib/audit";
import { prisma } from "@/lib/db";
import { eventWebsiteContextForUser } from "@/lib/core/eventProgramme";
import { SHARE_KIT_UTM_MEDIUM, shareKitCampaign } from "@/lib/shareKits";
import { emptySponsorReport, mergeSponsorReportDays, setSponsorReportSharedSchema, type SponsorReport } from "@/lib/sponsorReport";

/*
 * The sponsor report (docs/SPONSOR_PORTAL.md, "Report"; roadmap 6.2, part 4).
 * Counts only, read from the daily count tables and the leads table:
 * - section views: EventPageDailyStat.sponsorSectionViews of the sponsor's
 *   event (the Partners section is shared by every sponsor listed there);
 * - website clicks and booth scans: EventSponsorDailyStat;
 * - leads: SponsorLead counts by field, never who shared;
 * - share link: EventTrafficSource rows of the sponsor's share kit campaign.
 * Organisers with MANAGE_SPONSORS always see it (Event page → Sponsors);
 * the sponsor sees it in the portal only once an organiser shares it
 * (`EventSponsor.reportShared`, off by default). Callers pass sponsors they
 * have resolved inside an event the viewer may manage, or the portal
 * contact's own sponsor.
 */

const NO_PERMISSION = "You do not have permission to manage sponsors for this event.";
const GONE = "That sponsor is no longer on this event.";

/** Reports for some of one event's sponsors, keyed by sponsor id. Ids of another event's sponsors get nothing. */
export async function loadSponsorReports(eventId: string, sponsorIds: string[]): Promise<Map<string, SponsorReport>> {
  const reports = new Map<string, SponsorReport>();
  if (sponsorIds.length === 0) return reports;
  const sponsors = await prisma.eventSponsor.findMany({ where: { eventId, id: { in: sponsorIds } }, select: { id: true } });
  const ids = sponsors.map((sponsor) => sponsor.id);
  if (ids.length === 0) return reports;
  const campaigns = new Map(ids.map((id) => [shareKitCampaign("sponsor", id), id]));
  const [sectionDays, sponsorDays, leadTotals, nameTotals, emailTotals, traffic] = await Promise.all([
    prisma.eventPageDailyStat.findMany({ where: { eventId, sponsorSectionViews: { gt: 0 } }, select: { day: true, sponsorSectionViews: true } }),
    prisma.eventSponsorDailyStat.findMany({ where: { sponsorId: { in: ids } }, select: { sponsorId: true, day: true, websiteClicks: true, boothScans: true } }),
    prisma.sponsorLead.groupBy({ by: ["sponsorId"], where: { sponsorId: { in: ids } }, _count: { _all: true } }),
    prisma.sponsorLead.groupBy({ by: ["sponsorId"], where: { sponsorId: { in: ids }, sharesName: true }, _count: { _all: true } }),
    prisma.sponsorLead.groupBy({ by: ["sponsorId"], where: { sponsorId: { in: ids }, sharesEmail: true }, _count: { _all: true } }),
    prisma.eventTrafficSource.groupBy({
      by: ["campaign"],
      where: { eventId, source: "sponsor", medium: SHARE_KIT_UTM_MEDIUM, campaign: { in: [...campaigns.keys()] } },
      _sum: { views: true, registrations: true },
    }),
  ]);
  const dayKey = (day: Date) => day.toISOString().slice(0, 10);
  const sectionInputs = sectionDays.map((row) => ({ day: dayKey(row.day), sectionViews: row.sponsorSectionViews }));
  const sectionViews = sectionDays.reduce((sum, row) => sum + row.sponsorSectionViews, 0);
  const count = (rows: Array<{ sponsorId: string; _count: { _all: number } }>, id: string) => rows.find((row) => row.sponsorId === id)?._count._all ?? 0;
  for (const id of ids) {
    const own = sponsorDays.filter((row) => row.sponsorId === id);
    const { days, truncated } = mergeSponsorReportDays([...sectionInputs, ...own.map((row) => ({ day: dayKey(row.day), websiteClicks: row.websiteClicks, boothScans: row.boothScans }))]);
    const share = traffic.find((row) => campaigns.get(row.campaign) === id);
    reports.set(id, {
      ...emptySponsorReport(),
      sectionViews,
      websiteClicks: own.reduce((sum, row) => sum + row.websiteClicks, 0),
      boothScans: own.reduce((sum, row) => sum + row.boothScans, 0),
      leads: { total: count(leadTotals, id), withName: count(nameTotals, id), withEmail: count(emailTotals, id) },
      shareLink: { visits: share?._sum.views ?? 0, registrations: share?._sum.registrations ?? 0 },
      days,
      truncatedDays: truncated,
    });
  }
  return reports;
}

/** One sponsor's report, or null when the sponsor is not on that event. */
export async function loadSponsorReport(eventId: string, sponsorId: string): Promise<SponsorReport | null> {
  return (await loadSponsorReports(eventId, [sponsorId])).get(sponsorId) ?? null;
}

/**
 * Event page → Sponsors: show (or stop showing) the report in the sponsor's
 * portal. Needs MANAGE_SPONSORS on the event; audited with the new setting.
 */
export async function setSponsorReportSharedForUser(userId: string | null, input: unknown): Promise<ActionResult<{ shared: boolean }>> {
  const parsed = setSponsorReportSharedSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid report setting." };
  const c = await eventWebsiteContextForUser(userId, parsed.data, EventPermission.MANAGE_SPONSORS);
  if (!c) return { ok: false, error: NO_PERMISSION };
  const { shared, sponsorId } = parsed.data;
  const outcome = await prisma.$transaction(async (tx) => {
    const { count } = await tx.eventSponsor.updateMany({ where: { id: sponsorId, eventId: c.event.id, reportShared: !shared }, data: { reportShared: shared } });
    if (count === 0) {
      const exists = await tx.eventSponsor.findFirst({ where: { id: sponsorId, eventId: c.event.id }, select: { id: true } });
      return exists ? ("unchanged" as const) : ("missing" as const);
    }
    await recordAuditEvent({ action: "SPONSOR_REPORT_SHARING_SET", actorUserId: c.session.user.id, organisationId: c.org.id, targetType: "EventSponsor", targetId: sponsorId, metadata: { shared }, client: tx });
    return "changed" as const;
  });
  if (outcome === "missing") return { ok: false, error: GONE };
  revalidatePath(`/dashboard/${c.org.slug}/event/${c.event.id}`);
  return { ok: true, data: { shared } };
}
