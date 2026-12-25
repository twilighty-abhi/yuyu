import "server-only";

import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { reportOpsAlert } from "@/lib/opsAlerts";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";
import { bounceRateBasisPoints, DEFAULT_BOUNCE_ALERT_BASIS_POINTS, DEFAULT_COMPLAINT_ALERT_BASIS_POINTS, EMAIL_RATE_ALERT_MIN_SENT, formatBasisPoints, overThreshold, utcDay } from "@/lib/email/deliveryRates";

/*
 * Daily delivery counts and the bounce and complaint alert
 * (docs/EMAIL_BOUNCES.md, "Rates and alerts"). `EmailDeliveryDay` holds one
 * row per UTC day for the whole instance (organisationId null) and one per
 * day and organisation; every count goes to both. Counts only: no address,
 * key or message is stored here.
 *
 * - `sent`: messages handed to the mail server and accepted, or refused as a
 *   hard bounce (both reached a verdict about the address). The outbox
 *   worker adds them once per batch (`createDeliveryTally`).
 * - `hardBounces`, `softBounces`, `complaints`: added when each is recorded
 *   (lib/core/emailSuppressions.ts and the outbox worker), in the same
 *   transaction.
 *
 * The bounce rate is hard bounces / sent and the complaint rate complaints /
 * sent, for one day. Once a scope has sent at least EMAIL_RATE_ALERT_MIN_SENT
 * messages that day and a rate passes its threshold (instance settings,
 * default 5% and 0.3%), one operational alert goes out; the `*AlertedAt`
 * columns make it once a day per scope across replicas.
 */

type Client = Prisma.TransactionClient | typeof prisma;

export type DeliveryCounts = Partial<Record<"sent" | "hardBounces" | "softBounces" | "complaints", number>>;

function count(value: number | undefined): number {
  return Number.isInteger(value) && value! > 0 ? value! : 0;
}

async function upsertDay(client: Client, day: string, organisationId: string | null, counts: DeliveryCounts) {
  const sent = count(counts.sent);
  const hard = count(counts.hardBounces);
  const soft = count(counts.softBounces);
  const complaints = count(counts.complaints);
  if (sent + hard + soft + complaints === 0) return;
  const conflict = organisationId === null
    ? Prisma.sql`ON CONFLICT ("day") WHERE "organisationId" IS NULL`
    : Prisma.sql`ON CONFLICT ("day", "organisationId") WHERE "organisationId" IS NOT NULL`;
  await client.$executeRaw`
    INSERT INTO "EmailDeliveryDay" ("id", "day", "organisationId", "sent", "hardBounces", "softBounces", "complaints")
    VALUES (${randomUUID()}, ${day}::date, ${organisationId}, ${sent}, ${hard}, ${soft}, ${complaints})
    ${conflict}
    DO UPDATE SET
      "sent" = "EmailDeliveryDay"."sent" + EXCLUDED."sent",
      "hardBounces" = "EmailDeliveryDay"."hardBounces" + EXCLUDED."hardBounces",
      "softBounces" = "EmailDeliveryDay"."softBounces" + EXCLUDED."softBounces",
      "complaints" = "EmailDeliveryDay"."complaints" + EXCLUDED."complaints"`;
}

/**
 * Adds to the day's counts for the whole instance and, when given, one
 * organisation. An organisation deleted meanwhile counts for the instance
 * only (its row would be deleted with it anyway).
 */
export async function addDeliveryCounts(client: Client, input: { organisationId: string | null; counts: DeliveryCounts; at?: Date }): Promise<void> {
  const day = utcDay(input.at ?? new Date());
  await upsertDay(client, day, null, input.counts);
  if (!input.organisationId) return;
  const exists = await client.organisation.findUnique({ where: { id: input.organisationId }, select: { id: true } });
  if (exists) await upsertDay(client, day, input.organisationId, input.counts);
}

/**
 * Sent messages counted in memory during one outbox batch and written once
 * at its end, so the hot path adds no write per message. Counts lost to a
 * crash mid-batch only make the day's rates slightly high; they never affect
 * delivery.
 */
export function createDeliveryTally() {
  const byOrganisation = new Map<string, number>();
  let total = 0;
  return {
    sent(organisationId: string | null) {
      total += 1;
      if (organisationId) byOrganisation.set(organisationId, (byOrganisation.get(organisationId) ?? 0) + 1);
    },
    get total() {
      return total;
    },
    /** Writes the counts and clears them. */
    async flush(at = new Date()) {
      if (total === 0) return;
      const day = utcDay(at);
      const organisations = [...byOrganisation.entries()];
      const instanceTotal = total;
      total = 0;
      byOrganisation.clear();
      await upsertDay(prisma, day, null, { sent: instanceTotal });
      if (organisations.length === 0) return;
      const existing = new Set((await prisma.organisation.findMany({ where: { id: { in: organisations.map(([id]) => id) } }, select: { id: true } })).map((row) => row.id));
      for (const [organisationId, sent] of organisations) {
        if (existing.has(organisationId)) await upsertDay(prisma, day, organisationId, { sent });
      }
    },
  };
}

export type DeliveryTally = ReturnType<typeof createDeliveryTally>;

export type EmailAlertThresholds = { bounceBasisPoints: number; complaintBasisPoints: number; source: { bounce: "database" | "default"; complaint: "database" | "default" } };

function validBasisPoints(value: number | null | undefined): number | null {
  return Number.isInteger(value) && value! >= 1 && value! <= 10_000 ? value! : null;
}

export function resolveEmailAlertThresholds(row: { bounceAlertBasisPoints: number | null; complaintAlertBasisPoints: number | null } | null): EmailAlertThresholds {
  const bounce = validBasisPoints(row?.bounceAlertBasisPoints);
  const complaint = validBasisPoints(row?.complaintAlertBasisPoints);
  return {
    bounceBasisPoints: bounce ?? DEFAULT_BOUNCE_ALERT_BASIS_POINTS,
    complaintBasisPoints: complaint ?? DEFAULT_COMPLAINT_ALERT_BASIS_POINTS,
    source: { bounce: bounce === null ? "default" : "database", complaint: complaint === null ? "default" : "database" },
  };
}

export async function getEmailAlertThresholds(client: Client = prisma): Promise<EmailAlertThresholds> {
  const row = await client.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: { bounceAlertBasisPoints: true, complaintAlertBasisPoints: true } });
  return resolveEmailAlertThresholds(row);
}

type AlertKind = "bounce" | "complaint";

/** Claims the day's alert for one scope; true for exactly one caller across replicas. */
async function claimAlert(id: string, kind: AlertKind, now: Date): Promise<boolean> {
  const column = kind === "bounce" ? Prisma.raw(`"bounceAlertedAt"`) : Prisma.raw(`"complaintAlertedAt"`);
  const claimed = await prisma.$executeRaw`UPDATE "EmailDeliveryDay" SET ${column} = ${sqlUtcTimestamp(now)} WHERE "id" = ${id} AND ${column} IS NULL`;
  return claimed === 1;
}

/** Most scopes one check looks at (the instance plus the busiest organisations). */
const ALERT_SCAN_LIMIT = 500;

/**
 * Raises the day's bounce and complaint alerts that are due: each scope that
 * sent at least EMAIL_RATE_ALERT_MIN_SENT messages today and passed a
 * threshold, once per day. Returns how many alerts went out. The alert names
 * the organisation by slug and gives counts only.
 */
export async function checkEmailRateAlerts(now = new Date()): Promise<number> {
  const day = new Date(`${utcDay(now)}T00:00:00.000Z`);
  const rows = await prisma.emailDeliveryDay.findMany({
    where: { day, sent: { gte: EMAIL_RATE_ALERT_MIN_SENT }, OR: [{ bounceAlertedAt: null, hardBounces: { gt: 0 } }, { complaintAlertedAt: null, complaints: { gt: 0 } }] },
    orderBy: { sent: "desc" },
    take: ALERT_SCAN_LIMIT,
    select: { id: true, sent: true, hardBounces: true, complaints: true, bounceAlertedAt: true, complaintAlertedAt: true, organisation: { select: { slug: true } }, organisationId: true },
  });
  if (rows.length === 0) return 0;
  const thresholds = await getEmailAlertThresholds();
  let raised = 0;
  for (const row of rows) {
    const scope = row.organisationId ? `organisation /${row.organisation?.slug ?? row.organisationId}` : "the whole instance";
    const checks: Array<{ kind: AlertKind; due: boolean; counted: number; threshold: number; label: string }> = [
      { kind: "bounce", due: row.bounceAlertedAt === null && overThreshold(row.hardBounces, row.sent, thresholds.bounceBasisPoints), counted: row.hardBounces, threshold: thresholds.bounceBasisPoints, label: "bounce" },
      { kind: "complaint", due: row.complaintAlertedAt === null && overThreshold(row.complaints, row.sent, thresholds.complaintBasisPoints), counted: row.complaints, threshold: thresholds.complaintBasisPoints, label: "complaint" },
    ];
    for (const check of checks) {
      if (!check.due || !(await claimAlert(row.id, check.kind, now))) continue;
      raised += 1;
      reportOpsAlert({
        level: "error",
        source: "email",
        title: `Email ${check.label} rate above ${formatBasisPoints(check.threshold)} today for ${scope}`,
        context: {
          sent: row.sent,
          [check.kind === "bounce" ? "hardBounces" : "complaints"]: check.counted,
          rate: formatBasisPoints(bounceRateBasisPoints(check.counted, row.sent)),
          threshold: formatBasisPoints(check.threshold),
        },
      });
    }
  }
  return raised;
}
