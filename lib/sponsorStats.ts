import "server-only";

import { prisma } from "@/lib/db";
import { shouldSkip } from "@/lib/pageAnalytics/record";
import { utcDay } from "@/lib/pageAnalytics/normalize";
import { checkRateLimitById, getClientIpFromHeaders, rateLimitSubject } from "@/lib/rateLimit";

/*
 * The sponsor report's website clicks and booth scans (docs/SPONSOR_PORTAL.md,
 * "Report"), added to EventSponsorDailyStat. Best effort, like page visits:
 * called after the response (`after()`), never throws, and never changes what
 * the visitor sees. Nothing about the visitor is stored: the repeat check
 * keys a rate-limit counter on a hash of the client address, user agent and
 * sponsor, which expires after 30 minutes. The same opt-outs (Global Privacy
 * Control, Do Not Track), crawler filter and instance switch ("Count page
 * visits") as page visits apply.
 */

export type SponsorCountKind = "click" | "scan";

/**
 * Whether this request should count: not skipped, under the per-address
 * ceiling, and not a repeat from the same browser for this sponsor within
 * 30 minutes.
 */
async function shouldCount(kind: SponsorCountKind, sponsorId: string, headers: Headers): Promise<boolean> {
  if (await shouldSkip(headers)) return false;
  const ip = getClientIpFromHeaders(headers);
  if (!(await checkRateLimitById("sponsorCountIp", `ip:${ip}`))) return false;
  const userAgent = headers.get("user-agent") ?? "";
  return checkRateLimitById("sponsorCountRepeat", rateLimitSubject(`${kind}\n${sponsorId}\n${ip}\n${userAgent}`));
}

/**
 * Add one click or scan for the sponsor on today's UTC row. A sponsor deleted
 * since simply loses the count (WHERE EXISTS).
 */
export async function addSponsorCount(kind: SponsorCountKind, sponsorId: string, now: Date = new Date()): Promise<void> {
  const day = utcDay(now);
  const clicks = kind === "click" ? 1 : 0;
  const scans = kind === "scan" ? 1 : 0;
  await prisma.$executeRaw`
    INSERT INTO "EventSponsorDailyStat" ("sponsorId", "day", "websiteClicks", "boothScans")
    SELECT ${sponsorId}, CAST(${day} AS date), CAST(${clicks} AS integer), CAST(${scans} AS integer)
    WHERE EXISTS (SELECT 1 FROM "EventSponsor" WHERE "id" = ${sponsorId})
    ON CONFLICT ("sponsorId", "day") DO UPDATE SET
      "websiteClicks" = "EventSponsorDailyStat"."websiteClicks" + EXCLUDED."websiteClicks",
      "boothScans" = "EventSponsorDailyStat"."boothScans" + EXCLUDED."boothScans"
  `;
}

/** One visitor followed the sponsor's website link on the event page (`/out/sponsor/{id}`). */
export async function recordSponsorClick(sponsorId: string, headers: Headers, now: Date = new Date()): Promise<boolean> {
  return record("click", sponsorId, headers, now);
}

/** One visitor opened the sponsor's booth page (`/sponsor/booth/{code}`), usually by scanning its QR. */
export async function recordSponsorBoothScan(sponsorId: string, headers: Headers, now: Date = new Date()): Promise<boolean> {
  return record("scan", sponsorId, headers, now);
}

async function record(kind: SponsorCountKind, sponsorId: string, headers: Headers, now: Date): Promise<boolean> {
  try {
    if (!(await shouldCount(kind, sponsorId, headers))) return false;
    await addSponsorCount(kind, sponsorId, now);
    return true;
  } catch {
    return false;
  }
}
