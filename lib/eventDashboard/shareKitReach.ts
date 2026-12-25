import "server-only";

import { cache } from "react";
import { prisma } from "@/lib/db";
import { ATTENDEE_UTM_SOURCE, SHARE_KIT_UTM_MEDIUM, shareKitCampaignOwner, type ShareCardKind } from "@/lib/shareKits";

/*
 * "Sign-ups by speaker and sponsor links" on the Analytics tab
 * (docs/FEATURES.md, "Share kits"): the page visits and registrations whose
 * source is a share kit link (`utm_medium=social` with `utm_source` speaker,
 * sponsor or attendee), read from the daily counts page visits already keep
 * (`EventTrafficSource`). Counts only: nothing here identifies a visitor or a
 * guest. Callers pass an event they have resolved and authorised
 * (`canViewAnalytics`).
 */

export type ShareKitReachRow = {
  kind: ShareCardKind;
  /** The speaker or sponsor id; null for guests, whose links carry no id. */
  id: string | null;
  name: string;
  /** A speaker or sponsor removed since the visits were counted. */
  removed: boolean;
  visits: number;
  registrations: number;
};

export type ShareKitReach = { rows: ShareKitReachRow[]; visits: number; registrations: number };

const SOURCES = ["speaker", "sponsor", ATTENDEE_UTM_SOURCE];

/** Share kit reach for one event, or null when no kit link has been visited yet. */
export const loadShareKitReach = cache(async (eventId: string): Promise<ShareKitReach | null> => {
  const grouped = await prisma.eventTrafficSource.groupBy({
    by: ["source", "campaign"],
    where: { eventId, medium: SHARE_KIT_UTM_MEDIUM, source: { in: SOURCES } },
    _sum: { views: true, registrations: true },
  });
  if (grouped.length === 0) return null;
  return buildShareKitReach(eventId, grouped.map((row) => ({ source: row.source, campaign: row.campaign, views: row._sum.views ?? 0, registrations: row._sum.registrations ?? 0 })));
});

type SourceRow = { source: string; campaign: string; views: number; registrations: number };

async function buildShareKitReach(eventId: string, grouped: SourceRow[]): Promise<ShareKitReach | null> {
  const owners = grouped.map((row) => ({ row, owner: row.source === ATTENDEE_UTM_SOURCE ? null : shareKitCampaignOwner(row.source, SHARE_KIT_UTM_MEDIUM, row.campaign) }));
  const speakerIds = owners.flatMap(({ owner }) => (owner?.kind === "speaker" ? [owner.id] : []));
  const sponsorIds = owners.flatMap(({ owner }) => (owner?.kind === "sponsor" ? [owner.id] : []));
  // Names only for this event's own speakers and sponsors: an id from another event's link is shown as removed.
  const [speakers, sponsors] = await Promise.all([
    speakerIds.length ? prisma.eventSpeaker.findMany({ where: { eventId, id: { in: speakerIds } }, select: { id: true, name: true } }) : [],
    sponsorIds.length ? prisma.eventSponsor.findMany({ where: { eventId, id: { in: sponsorIds } }, select: { id: true, name: true } }) : [],
  ]);
  const names = new Map<string, string>([...speakers, ...sponsors].map((row) => [row.id, row.name]));
  const byKey = new Map<string, ShareKitReachRow>();
  for (const { row, owner } of owners) {
    let entry: Omit<ShareKitReachRow, "visits" | "registrations">;
    if (row.source === ATTENDEE_UTM_SOURCE) entry = { kind: "attendee", id: null, name: "Guests sharing that they’re going", removed: false };
    else if (owner) {
      const name = names.get(owner.id);
      entry = { kind: owner.kind, id: owner.id, name: name ?? (owner.kind === "speaker" ? "Removed speaker" : "Removed sponsor"), removed: !name };
    } else continue; // A speaker or sponsor source with a campaign no kit makes.
    const key = `${entry.kind}:${entry.id ?? ""}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.visits += row.views;
      existing.registrations += row.registrations;
    } else byKey.set(key, { ...entry, visits: row.views, registrations: row.registrations });
  }
  const rows = [...byKey.values()].sort((a, b) => b.registrations - a.registrations || b.visits - a.visits || a.name.localeCompare(b.name));
  if (rows.length === 0) return null;
  return { rows, visits: rows.reduce((sum, row) => sum + row.visits, 0), registrations: rows.reduce((sum, row) => sum + row.registrations, 0) };
}
