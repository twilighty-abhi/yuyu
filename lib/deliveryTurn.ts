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
