import "server-only";

import { prisma } from "@/lib/db";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";

/*
 * Fair turns between organisations across batches (DeliveryTurn in
 * prisma/schema.prisma). The webhook, integration and push queues rank due
 * work by "turn" (each organisation's first item, then each one's second…)
 * and, within a turn, by when the organisation was last served, least
 * recently first. Without this memory every batch would start again from the
 * oldest items, and with more organisations than one batch holds the newest
 * ones would wait for everyone else's whole backlog. The email outbox takes
 * its turns between owners (dueMessages in lib/outbox.ts): within a turn the
 * owner served least recently goes first, read as the latest time of any
 * organisation whose first owner the account is, and this rule between
 * organisations applies inside one owner's turn.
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
 * waiting they alternate, and the class that used a send less recently goes
 * first, so neither can hold the whole send rate however small a pass is
 * (docs/DECISIONS.md, 2026-12-28). The memory is two DeliveryTurn rows under
 * the queue "email-class"; their `organisationId` column holds the class name.
 * PostgreSQL stamps both rows, so replicas with different clocks compare one
 * clock, and each stamp is at least a millisecond after the other class's
 * row, so the two never tie.
 */
export type EmailClass = "account" | "tenant";
const EMAIL_CLASS_QUEUE = "email-class";

/**
 * Record that a message of this class used one of the pass's sends: handed
 * to the mail server, bounced, failed with an attempt, or dropped (not one
 * put back unsent). Never throws.
 */
export async function markEmailClassServed(emailClass: EmailClass) {
  try {
    await prisma.$executeRaw`
      INSERT INTO "DeliveryTurn" ("queue", "organisationId", "lastServedAt")
      SELECT ${EMAIL_CLASS_QUEUE}, ${emailClass}, GREATEST(
        (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3),
        COALESCE((SELECT MAX("lastServedAt") FROM "DeliveryTurn" WHERE "queue" = ${EMAIL_CLASS_QUEUE}), '-infinity'::timestamp) + interval '1 millisecond'
      )
      ON CONFLICT ("queue", "organisationId") DO UPDATE SET "lastServedAt" = EXCLUDED."lastServedAt"`;
  } catch {
    // The next batch starts with account mail, as it does without any memory.
  }
}

/**
 * Whether account mail starts the next batch in which both classes wait:
 * true unless account mail was the class that used a send last. With equal
 * times (not written by markEmailClassServed) other mail starts, so the
 * answer never depends on row order. Never throws.
 */
export async function accountMailGoesFirst(): Promise<boolean> {
  try {
    const rows = await prisma.deliveryTurn.findMany({ where: { queue: EMAIL_CLASS_QUEUE }, select: { organisationId: true, lastServedAt: true } });
    const servedAt = (emailClass: EmailClass) => rows.find((row) => row.organisationId === emailClass)?.lastServedAt.getTime();
    const account = servedAt("account");
    if (account === undefined) return true;
    const tenant = servedAt("tenant");
    return tenant !== undefined && tenant > account;
  } catch {
    return true;
  }
}
