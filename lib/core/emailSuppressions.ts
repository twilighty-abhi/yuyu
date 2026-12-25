import "server-only";

import { randomUUID } from "node:crypto";
import { EmailSuppressionReason, EmailSuppressionSource, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { isEmailKeyShape } from "@/lib/email/emailKey";
import { addDeliveryCounts } from "@/lib/email/deliveryStats";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";

/*
 * Recording bounces and complaints, and the super-admin's changes
 * (docs/EMAIL_BOUNCES.md). Every row is keyed by an email key (an HMAC of
 * the address, lib/email/emailKey.ts), never the address. The rules:
 *
 * - Hard bounce: one instance-wide HARD_BOUNCE suppression. No more
 *   non-essential mail to the address; essential mail is still attempted.
 * - Soft bounce: one EmailSoftBounce row per message (retries of a message
 *   count once). The third soft bounce within seven days suppresses the
 *   address for seven days (SOFT_BOUNCE with `expiresAt`); a later one while
 *   suppressed pushes the end back.
 * - Complaint: a COMPLAINT suppression for the organisation whose email was
 *   reported (no more of its non-essential mail), counted against it.
 *
 * Each recorder adds to the day's counts in the same transaction. The send
 * time source (SMTP) is wired in lib/outbox.ts, the bounce mailbox in
 * lib/core/bounceMailboxReports.ts; provider webhooks (roadmap 1.3 part 3)
 * call the same functions.
 * Nothing here logs or audits a key.
 */

type Client = Prisma.TransactionClient | typeof prisma;

export const SOFT_BOUNCE_WINDOW_MS = 7 * 86_400_000;
export const SOFT_BOUNCE_LIMIT = 3;
export const SOFT_BOUNCE_SUPPRESSION_MS = 7 * 86_400_000;

function assertKey(emailKey: string) {
  if (!isEmailKeyShape(emailKey)) throw new Error("Invalid email key.");
}

/**
 * Upserts an instance-wide suppression (organisationId null): one row per
 * key and reason. A repeat keeps the first row's source and creation time
 * and moves `updatedAt`; for soft bounces the expiry only ever moves later.
 */
async function upsertInstanceSuppression(client: Client, input: { emailKey: string; reason: EmailSuppressionReason; source: EmailSuppressionSource; expiresAt?: Date | null; at: Date }): Promise<{ id: string; created: boolean }> {
  const rows = await client.$queryRaw<{ id: string; created: boolean }[]>`
    INSERT INTO "EmailSuppression" ("id", "emailKey", "reason", "source", "organisationId", "expiresAt", "createdAt", "updatedAt")
    VALUES (${randomUUID()}, ${input.emailKey}, ${input.reason}::"EmailSuppressionReason", ${input.source}::"EmailSuppressionSource", NULL, ${sqlUtcTimestamp(input.expiresAt ?? null)}, ${sqlUtcTimestamp(input.at)}, ${sqlUtcTimestamp(input.at)})
    ON CONFLICT ("emailKey", "reason") WHERE "organisationId" IS NULL
    DO UPDATE SET
      "updatedAt" = EXCLUDED."updatedAt",
      "expiresAt" = CASE WHEN "EmailSuppression"."expiresAt" IS NULL THEN EXCLUDED."expiresAt" ELSE GREATEST("EmailSuppression"."expiresAt", EXCLUDED."expiresAt") END
    RETURNING "id", (xmax = 0) AS "created"`;
  return rows[0]!;
}

/** Records a hard bounce for this key: the address gets no more non-essential mail on the instance. */
export async function recordHardBounce(client: Client, input: { emailKey: string; source: EmailSuppressionSource; at?: Date }): Promise<void> {
  assertKey(input.emailKey);
  await upsertInstanceSuppression(client, { emailKey: input.emailKey, reason: EmailSuppressionReason.HARD_BOUNCE, source: input.source, at: input.at ?? new Date() });
}

export type SoftBounceResult = {
  /** False when this message's soft bounce was already counted (a retry). */
  counted: boolean;
  /** The address is now suppressed for soft bounces. */
  suppressed: boolean;
};

/**
 * Records one soft bounce. Serialised per key with a transaction-scoped
 * advisory lock, so concurrent bounces for one address always see each
 * other and the third one suppresses it exactly once.
 */
export async function recordSoftBounce(input: { emailKey: string; source: EmailSuppressionSource; organisationId: string | null; outboxMessageId?: string | null; at?: Date }, client: typeof prisma = prisma): Promise<SoftBounceResult> {
  assertKey(input.emailKey);
  const at = input.at ?? new Date();
  return client.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 AS "locked" FROM (SELECT pg_advisory_xact_lock(hashtextextended(${`yuyu:email-soft-bounce:${input.emailKey}`}, 0))) AS "lock"`;
    const inserted = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO "EmailSoftBounce" ("id", "emailKey", "outboxMessageId", "occurredAt")
      VALUES (${randomUUID()}, ${input.emailKey}, ${input.outboxMessageId ?? null}, ${sqlUtcTimestamp(at)})
      ON CONFLICT ("outboxMessageId") DO NOTHING
      RETURNING "id"`;
    if (inserted.length === 0) return { counted: false, suppressed: false };
    await addDeliveryCounts(tx, { organisationId: input.organisationId, counts: { softBounces: 1 }, at });
    const recent = await tx.emailSoftBounce.count({ where: { emailKey: input.emailKey, occurredAt: { gt: new Date(at.getTime() - SOFT_BOUNCE_WINDOW_MS), lte: at } } });
    if (recent < SOFT_BOUNCE_LIMIT) return { counted: true, suppressed: false };
    await upsertInstanceSuppression(tx, {
      emailKey: input.emailKey,
      reason: EmailSuppressionReason.SOFT_BOUNCE,
      source: input.source,
      expiresAt: new Date(at.getTime() + SOFT_BOUNCE_SUPPRESSION_MS),
      at,
    });
    return { counted: true, suppressed: true };
  });
}

/** True for the foreign key error of an organisation deleted between a check and an insert. */
export function isDeletedOrganisationError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003";
}

/**
 * Records a complaint (the recipient reported the email as spam): no more
 * non-essential mail from that organisation to the address, and one
 * complaint on the organisation's daily count. An organisation deleted
 * meanwhile records nothing.
 */
export async function recordComplaint(input: { emailKey: string; organisationId: string; source: EmailSuppressionSource; at?: Date }, client: typeof prisma = prisma): Promise<{ recorded: boolean }> {
  try {
    return await client.$transaction((tx) => recordComplaintIn(tx, input));
  } catch (error) {
    // The organisation was deleted between the check and the insert.
    if (isDeletedOrganisationError(error)) return { recorded: false };
    throw error;
  }
}

/**
 * The complaint recorder inside a caller's transaction (for example one
 * that first claims the report's receipt, lib/core/emailProviderEvents.ts).
 * The caller handles an organisation deleted between the check and the
 * insert (P2003), which aborts the transaction.
 */
export async function recordComplaintIn(tx: Prisma.TransactionClient, input: { emailKey: string; organisationId: string; source: EmailSuppressionSource; at?: Date }): Promise<{ recorded: boolean }> {
  assertKey(input.emailKey);
  const at = input.at ?? new Date();
  const organisation = await tx.organisation.findUnique({ where: { id: input.organisationId }, select: { id: true } });
  if (!organisation) return { recorded: false };
  await tx.$executeRaw`
    INSERT INTO "EmailSuppression" ("id", "emailKey", "reason", "source", "organisationId", "expiresAt", "createdAt", "updatedAt")
    VALUES (${randomUUID()}, ${input.emailKey}, 'COMPLAINT'::"EmailSuppressionReason", ${input.source}::"EmailSuppressionSource", ${input.organisationId}, NULL, ${sqlUtcTimestamp(at)}, ${sqlUtcTimestamp(at)})
    ON CONFLICT ("emailKey", "reason", "organisationId") WHERE "organisationId" IS NOT NULL
    DO UPDATE SET "updatedAt" = EXCLUDED."updatedAt"`;
  await addDeliveryCounts(tx, { organisationId: input.organisationId, counts: { complaints: 1 }, at });
  return { recorded: true };
}

/**
 * A super-admin suppresses an address by hand (for example at the person's
 * request). Instance-wide, never expires; a repeat changes nothing.
 */
export async function addManualSuppression(emailKey: string, client: Client = prisma): Promise<{ id: string; created: boolean }> {
  assertKey(emailKey);
  return upsertInstanceSuppression(client, { emailKey, reason: EmailSuppressionReason.MANUAL, source: EmailSuppressionSource.SUPER_ADMIN, at: new Date() });
}

/**
 * A super-admin removes one suppression. Removing a bounce suppression also
 * forgets the address's counted soft bounces, so the next soft bounce starts
 * a fresh count. Returns the removed row's reason, or null when it was gone.
 */
export async function removeSuppression(id: string, client: typeof prisma = prisma): Promise<{ reason: EmailSuppressionReason } | null> {
  return client.$transaction(async (tx) => {
    const row = await tx.emailSuppression.findUnique({ where: { id }, select: { id: true, emailKey: true, reason: true } });
    if (!row) return null;
    const removed = await tx.emailSuppression.deleteMany({ where: { id: row.id } });
    if (removed.count !== 1) return null;
    if (row.reason === EmailSuppressionReason.HARD_BOUNCE || row.reason === EmailSuppressionReason.SOFT_BOUNCE) {
      await tx.emailSoftBounce.deleteMany({ where: { emailKey: row.emailKey } });
    }
    return { reason: row.reason };
  });
}
