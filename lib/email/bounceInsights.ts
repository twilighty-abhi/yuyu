import "server-only";

import { EmailSuppressionReason } from "@prisma/client";
import { prisma } from "@/lib/db";
import { getEmailAlertThresholds, type EmailAlertThresholds } from "@/lib/email/deliveryStats";
import { utcDay } from "@/lib/email/deliveryRates";

/*
 * The super-admin Email page's bounce and complaint panel
 * (docs/EMAIL_BOUNCES.md). Counts only: no address, email key or bounce
 * message is loaded. Capped like every super-admin insight.
 */

export type DeliveryWindow = { sent: number; hardBounces: number; softBounces: number; complaints: number };

export type OrganisationRates = DeliveryWindow & { id: string; name: string; slug: string };

export type BounceInsights = {
  today: DeliveryWindow;
  lastWeek: DeliveryWindow;
  /** The busiest organisations over the last seven days, by messages sent. */
  organisations: OrganisationRates[];
  /** Suppressions in force, by reason (soft bounces only until they end). */
  suppressions: Record<EmailSuppressionReason, number>;
  thresholds: EmailAlertThresholds;
};

/** Most organisations the panel lists. */
const ORGANISATION_LIMIT = 25;
const WEEK_DAYS = 7;

const EMPTY: DeliveryWindow = { sent: 0, hardBounces: 0, softBounces: 0, complaints: 0 };

function sums(row: { _sum: { sent: number | null; hardBounces: number | null; softBounces: number | null; complaints: number | null } } | undefined): DeliveryWindow {
  if (!row) return EMPTY;
  return { sent: row._sum.sent ?? 0, hardBounces: row._sum.hardBounces ?? 0, softBounces: row._sum.softBounces ?? 0, complaints: row._sum.complaints ?? 0 };
}

export async function loadBounceInsights(now = new Date()): Promise<BounceInsights> {
  const today = new Date(`${utcDay(now)}T00:00:00.000Z`);
  const weekStart = new Date(today.getTime() - (WEEK_DAYS - 1) * 86_400_000);
  const sumFields = { sent: true, hardBounces: true, softBounces: true, complaints: true } as const;
  const [todayRow, weekRow, byOrganisation, suppressionGroups, thresholds] = await Promise.all([
    prisma.emailDeliveryDay.aggregate({ where: { organisationId: null, day: today }, _sum: sumFields }),
    prisma.emailDeliveryDay.aggregate({ where: { organisationId: null, day: { gte: weekStart } }, _sum: sumFields }),
    prisma.emailDeliveryDay.groupBy({
      by: ["organisationId"],
      where: { organisationId: { not: null }, day: { gte: weekStart } },
      _sum: sumFields,
      orderBy: { _sum: { sent: "desc" } },
      take: ORGANISATION_LIMIT,
    }),
    prisma.emailSuppression.groupBy({
      by: ["reason"],
      where: { OR: [{ reason: { not: EmailSuppressionReason.SOFT_BOUNCE } }, { expiresAt: { gt: now } }] },
      _count: { _all: true },
    }),
    getEmailAlertThresholds(),
  ]);
  const ids = byOrganisation.flatMap((row) => (row.organisationId ? [row.organisationId] : []));
  const organisations = ids.length === 0 ? [] : await prisma.organisation.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, slug: true } });
  const named = new Map(organisations.map((row) => [row.id, row]));
  const suppressions = { HARD_BOUNCE: 0, SOFT_BOUNCE: 0, COMPLAINT: 0, MANUAL: 0 } satisfies Record<EmailSuppressionReason, number>;
  for (const group of suppressionGroups) suppressions[group.reason] = group._count._all;
  return {
    today: sums(todayRow),
    lastWeek: sums(weekRow),
    organisations: byOrganisation.flatMap((row) => {
      const organisation = row.organisationId ? named.get(row.organisationId) : undefined;
      return organisation ? [{ ...sums(row), id: organisation.id, name: organisation.name, slug: organisation.slug }] : [];
    }),
    suppressions,
    thresholds,
  };
}
