import "server-only";

import { prisma } from "@/lib/db";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";

/*
 * Fair turns between organisations across batches (DeliveryTurn in
 * prisma/schema.prisma). The email outbox and the webhook queue rank due
 * work by "turn" (each organisation's first item, then each one's second…)
 * and, within a turn, by when the organisation was last served, least
 * recently first. Without this memory every batch would start again from the
 * oldest items, and with more organisations than one batch holds the newest
 * ones would wait for everyone else's whole backlog.
 */

/** `integration`: integration syncs (lib/integrations/worker.ts), one turn per sync rather than per message. `push`: push notifications (lib/push/worker.ts). */
export type DeliveryQueue = "email" | "webhook" | "integration" | "push";

/** Record that `queue` just served these organisations (null: mail without one). Never throws: bookkeeping must not stop delivery. */
export async function markOrganisationsServed(queue: DeliveryQueue, organisationIds: ReadonlyArray<string | null>, at = new Date()) {
  const keys = [...new Set(organisationIds.map((id) => id ?? ""))];
  if (keys.length === 0) return;
  try {
    await prisma.$executeRaw`
      INSERT INTO "DeliveryTurn" ("queue", "organisationId", "lastServedAt")
      SELECT ${queue}, key, ${sqlUtcTimestamp(at)} FROM unnest(${keys}::text[]) AS key
      ON CONFLICT ("queue", "organisationId") DO UPDATE SET "lastServedAt" = EXCLUDED."lastServedAt"`;
  } catch {
    // The next batch simply has less memory of who went last.
  }
}

/*
 * The email outbox has two classes of mail: account access mail
 * (ACCOUNT_OUTBOX_KINDS in lib/outbox.ts) and everything else. While both are
 * waiting they alternate, and the class sent less recently goes first, so
 * neither can hold the whole send rate however small a pass is
 * (docs/DECISIONS.md, 2026-12-28). The memory is two DeliveryTurn rows under
 * the queue "email-class"; their `organisationId` column holds the class name.
 */
export type EmailClass = "account" | "tenant";
const EMAIL_CLASS_QUEUE = "email-class";

/** Record that the outbox just sent a message of this class. Never throws. */
export async function markEmailClassServed(emailClass: EmailClass, at = new Date()) {
  try {
    await prisma.$executeRaw`
      INSERT INTO "DeliveryTurn" ("queue", "organisationId", "lastServedAt")
      VALUES (${EMAIL_CLASS_QUEUE}, ${emailClass}, ${sqlUtcTimestamp(at)})
      ON CONFLICT ("queue", "organisationId") DO UPDATE SET "lastServedAt" = EXCLUDED."lastServedAt"`;
  } catch {
    // The next batch starts with account mail, as it does without any memory.
  }
}

/**
 * Whether account mail starts the next batch in which both classes wait:
 * true unless an account message was the last one sent. Never throws.
 */
export async function accountMailGoesFirst(): Promise<boolean> {
  try {
    const rows = await prisma.deliveryTurn.findMany({ where: { queue: EMAIL_CLASS_QUEUE }, select: { organisationId: true, lastServedAt: true } });
    const servedAt = (emailClass: EmailClass) => rows.find((row) => row.organisationId === emailClass)?.lastServedAt.getTime();
    const account = servedAt("account");
    if (account === undefined) return true;
    const tenant = servedAt("tenant");
    return tenant !== undefined && tenant >= account;
  } catch {
    return true;
  }
}
