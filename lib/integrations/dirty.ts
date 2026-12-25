import "server-only";

import { Prisma, type PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/db";

/*
 * Change tracking for integration syncs (docs/INTEGRATIONS.md, "What
 * triggers a sync"). A registration or check-in change marks that
 * registration's row in every sync of its event dirty; the worker pushes
 * dirty rows within a minute. Marking is one indexed statement and creates
 * the row map entry for a registration seen for the first time.
 *
 * A deleted registration needs no marking: its row's `rsvpId` becomes NULL
 * through the foreign key, and the worker deletes the outside row.
 */

type Client = Prisma.TransactionClient | PrismaClient;

/**
 * Mark these registrations' rows dirty in every sync of their events. With
 * `withChildren`, children a parent registered are marked too (they share the
 * parent's email). Returns the rows marked.
 */
export async function markIntegrationRowsDirty(client: Client, rsvpIds: readonly string[], options: { withChildren?: boolean } = {}): Promise<number> {
  const ids = [...new Set(rsvpIds.filter((id) => typeof id === "string" && id.length > 0 && id.length <= 128))];
  if (ids.length === 0) return 0;
  // Ordered so two statements marking overlapping registrations lock rows in
  // the same order. `version` lets the worker tell a row changed while it
  // was being pushed (it clears `dirty` only when `version` is unchanged).
  return client.$executeRaw`
    INSERT INTO "IntegrationSyncRow" ("id", "syncId", "rsvpId", "dirty", "version")
    SELECT 'isr' || replace(gen_random_uuid()::text, '-', ''), s."id", r."id", true, 1
    FROM "RSVP" AS r
    JOIN "IntegrationSync" AS s ON s."eventId" = r."eventId"
    WHERE r."id" = ANY(${ids}::text[]) OR (${options.withChildren === true} AND r."guardianRsvpId" = ANY(${ids}::text[]))
    ORDER BY s."id", r."id"
    ON CONFLICT ("syncId", "rsvpId") DO UPDATE
      SET "dirty" = true, "version" = "IntegrationSyncRow"."version" + 1`;
}

/** Mark every member of a team (a team rename changes their Team column). */
export async function markTeamIntegrationRowsDirty(client: Client, teamId: string): Promise<number> {
  if (!teamId || teamId.length > 128) return 0;
  return client.$executeRaw`
    INSERT INTO "IntegrationSyncRow" ("id", "syncId", "rsvpId", "dirty", "version")
    SELECT 'isr' || replace(gen_random_uuid()::text, '-', ''), s."id", r."id", true, 1
    FROM "RSVP" AS r
    JOIN "IntegrationSync" AS s ON s."eventId" = r."eventId"
    WHERE r."teamId" = ${teamId}
    ORDER BY s."id", r."id"
    ON CONFLICT ("syncId", "rsvpId") DO UPDATE
      SET "dirty" = true, "version" = "IntegrationSyncRow"."version" + 1`;
}

/**
 * Mark every registration an account holds in a synced event (a profile name
 * change changes their Name column). Only events with a sync are touched.
 */
export async function markUserIntegrationRowsDirty(client: Client, userId: string): Promise<number> {
  if (!userId || userId.length > 128) return 0;
  return client.$executeRaw`
    INSERT INTO "IntegrationSyncRow" ("id", "syncId", "rsvpId", "dirty", "version")
    SELECT 'isr' || replace(gen_random_uuid()::text, '-', ''), s."id", r."id", true, 1
    FROM "RSVP" AS r
    JOIN "IntegrationSync" AS s ON s."eventId" = r."eventId"
    WHERE r."userId" = ${userId}
    ORDER BY s."id", r."id"
    ON CONFLICT ("syncId", "rsvpId") DO UPDATE
      SET "dirty" = true, "version" = "IntegrationSyncRow"."version" + 1`;
}

const PENDING_KEY = Symbol.for("yuyu.integrations.pendingMarks");

function pendingMarks() {
  const g = globalThis as typeof globalThis & { [PENDING_KEY]?: Set<Promise<void>> };
  g[PENDING_KEY] ??= new Set();
  return g[PENDING_KEY];
}

/**
 * Fire and forget, after the caller's transaction has committed. Never
 * throws and never slows the action that caused it; a lost mark is caught
 * up by the next change or by Resync.
 */
export function markIntegrationRowsDirtyLater(rsvpIds: readonly string[], options: { withChildren?: boolean } = {}) {
  if (rsvpIds.length === 0) return;
  track(markIntegrationRowsDirty(prisma, rsvpIds, options));
}

function track(task: Promise<number>) {
  const pending = pendingMarks();
  const tracked = task
    .then(() => undefined)
    .catch(() => {
      console.warn("[integrations] could not mark registrations for sync");
    })
    .finally(() => {
      pending.delete(tracked);
    });
  pending.add(tracked);
}

/** Fire and forget: every member of a team, after a rename has committed. */
export function markTeamIntegrationRowsDirtyLater(teamId: string) {
  track(markTeamIntegrationRowsDirty(prisma, teamId));
}

/** Fire and forget: an account's registrations, after a profile change has committed. */
export function markUserIntegrationRowsDirtyLater(userId: string) {
  track(markUserIntegrationRowsDirty(prisma, userId));
}

/** Waits for background marks started so far (tests and graceful shutdown). */
export async function flushIntegrationMarks() {
  while (pendingMarks().size > 0) await Promise.allSettled([...pendingMarks()]);
}
