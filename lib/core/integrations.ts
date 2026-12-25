import "server-only";

import { EventStatus, IntegrationConnectionStatus, IntegrationSyncStatus } from "@prisma/client";
import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/audit";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { CUSTOM_ROLE_GRANT_SELECT, hasOrgPermission } from "@/lib/permissionCatalogue";
import { integrationAdapterFor } from "@/lib/integrations/adapters";
import { auditColumnNames, isSyncColumnKey, MAX_SYNC_COLUMNS, syncColumnOptions, validateSyncColumns, type SyncColumnOption } from "@/lib/integrations/columns";
import { decryptIntegrationCredentials } from "@/lib/integrations/credentials";
import { MAX_INTEGRATION_SYNCS_PER_EVENT, MAX_INTEGRATION_SYNCS_PER_ORGANISATION } from "@/lib/integrations/providers";
import { connectionQuotaKey } from "@/lib/integrations/quota";
import type { ActionResult } from "@/app/actions/org";

/*
 * Settings → Integrations (docs/INTEGRATIONS.md). Owners and admins
 * (`integrations.manage`); members and co-organisers never qualify, whatever
 * event grants they hold. A sync copies guests' details to another service,
 * so the organiser chooses every column explicitly, acknowledges that the
 * copy is outside Yuyu's retention and deletion, and needs a recent sign-in
 * to start a sync or add columns. Every change is audited with the column
 * names, never a value. Server Actions in app/actions/integrations.ts are
 * thin wrappers around these functions.
 */

export const INTEGRATION_NOT_FOUND = "Integration not found.";
export const SYNC_NOT_FOUND = "Sync not found.";
export const INTEGRATION_PERMISSION_ERROR = "Only organisation owners and admins can manage integrations.";
export const INTEGRATION_REAUTH_ERROR = "For security, sign in again before choosing what is copied to another service.";
const REVOKE_TIMEOUT_MS = 10_000;

export type IntegrationActor = { userId: string | null; recentSignIn: boolean };

const organisationSlug = z.string().trim().min(1).max(128);
const id = z.string().trim().min(1).max(128);
const columnList = z.array(z.string().max(80).refine(isSyncColumnKey)).min(1).max(MAX_SYNC_COLUMNS);

const columnOptionsSchema = z.object({ organisationSlug, eventId: id }).strict();
const createSyncSchema = z
  .object({ organisationSlug, connectionId: id, eventId: id, columns: columnList, acknowledgeOutsideRetention: z.literal(true) })
  .strict();
const updateColumnsSchema = z.object({ organisationSlug, syncId: id, columns: columnList }).strict();
const syncSchema = z.object({ organisationSlug, syncId: id }).strict();
const connectionSchema = z.object({ organisationSlug, connectionId: id }).strict();

export type IntegrationAccess = { ok: false; error: string } | { ok: true; userId: string; organisation: { id: string; slug: string } };

/** `integrations.manage` in the organisation, and the shared rate limit. Provider connect flows use it too. */
export async function requireIntegrationAdmin(userId: string | null, slug: string): Promise<IntegrationAccess> {
  if (!userId) return { ok: false, error: "You must be signed in." };
  const organisation = await prisma.organisation.findUnique({ where: { slug }, select: { id: true, slug: true } });
  const membership = organisation
    ? await prisma.membership.findUnique({ where: { userId_organisationId: { userId, organisationId: organisation.id } }, select: { role: true, organisationId: true, customRole: CUSTOM_ROLE_GRANT_SELECT } })
    : null;
  if (!organisation) return { ok: false, error: "Organisation not found." };
  // Members, co-organisers and outsiders get the same answer (organisation slugs are public).
  if (!hasOrgPermission(membership, "integrations.manage")) return { ok: false, error: INTEGRATION_PERMISSION_ERROR };
  if (await isActionRateLimited("integrationManage", userId)) return { ok: false, error: "Too many integration changes. Try again shortly." };
  return { ok: true, userId, organisation };
}

const eventShapeSelect = {
  id: true,
  title: true,
  status: true,
  registrationMode: true,
  registrationForm: { select: { fields: { select: { id: true, label: true }, orderBy: { sortOrder: "asc" as const } } } },
} as const;

async function loadEvent(organisationId: string, eventId: string) {
  return prisma.event.findFirst({ where: { id: eventId, organisationId }, select: eventShapeSelect });
}

function eventShape(event: NonNullable<Awaited<ReturnType<typeof loadEvent>>>) {
  return { registrationMode: event.registrationMode, fields: event.registrationForm?.fields ?? [] };
}

/** The columns an event offers, for the "Add sync" and "Edit columns" dialogs. */
export async function loadIntegrationColumnOptions(userId: string | null, input: unknown): Promise<ActionResult<{ options: SyncColumnOption[] }>> {
  const parsed = columnOptionsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Event not found." };
  const access = await requireIntegrationAdmin(userId, parsed.data.organisationSlug);
  if (!access.ok) return access;
  const event = await loadEvent(access.organisation.id, parsed.data.eventId);
  if (!event) return { ok: false, error: "Event not found." };
  return { ok: true, data: { options: syncColumnOptions(eventShape(event)) } };
}

export async function createIntegrationSync(actor: IntegrationActor, input: unknown): Promise<ActionResult<{ syncId: string }>> {
  const parsed = createSyncSchema.safeParse(input);
  if (!parsed.success) {
    const acknowledged = input && typeof input === "object" && (input as { acknowledgeOutsideRetention?: unknown }).acknowledgeOutsideRetention === true;
    return { ok: false, error: acknowledged ? "Choose an event and at least one column." : "Confirm that you understand where the copied data goes." };
  }
  const access = await requireIntegrationAdmin(actor.userId, parsed.data.organisationSlug);
  if (!access.ok) return access;
  if (!actor.recentSignIn) return { ok: false, error: INTEGRATION_REAUTH_ERROR, reauthRequired: true };

  const connection = await prisma.integrationConnection.findFirst({
    where: { id: parsed.data.connectionId, organisationId: access.organisation.id },
    select: { id: true, provider: true, status: true },
  });
  if (!connection) return { ok: false, error: INTEGRATION_NOT_FOUND };
  if (connection.status !== IntegrationConnectionStatus.ACTIVE) return { ok: false, error: "Connect this account again before adding a sync." };
  const event = await loadEvent(access.organisation.id, parsed.data.eventId);
  if (!event) return { ok: false, error: "Event not found." };
  if (event.status === EventStatus.CANCELLED) return { ok: false, error: "A cancelled event can't be synced." };
  const columns = validateSyncColumns(parsed.data.columns, syncColumnOptions(eventShape(event)));
  if (!columns.ok) return columns;

  const created = await prisma.$transaction(async (tx): Promise<{ error: string } | { syncId: string }> => {
    // Serialise per organisation so the sync caps hold under races.
    await tx.$queryRaw`SELECT "id" FROM "Organisation" WHERE "id" = ${access.organisation.id} FOR UPDATE`;
    const [forOrganisation, forEvent] = await Promise.all([
      tx.integrationSync.count({ where: { organisationId: access.organisation.id } }),
      tx.integrationSync.count({ where: { organisationId: access.organisation.id, eventId: event.id } }),
    ]);
    if (forOrganisation >= MAX_INTEGRATION_SYNCS_PER_ORGANISATION) return { error: `An organisation can have up to ${MAX_INTEGRATION_SYNCS_PER_ORGANISATION} syncs.` };
    if (forEvent >= MAX_INTEGRATION_SYNCS_PER_EVENT) return { error: `An event can have up to ${MAX_INTEGRATION_SYNCS_PER_EVENT} syncs.` };
    const sync = await tx.integrationSync.create({
      data: {
        organisationId: access.organisation.id,
        connectionId: connection.id,
        eventId: event.id,
        columns: columns.columns,
        // The first pass creates the target and writes every registration.
        resyncRequestedAt: new Date(),
        createdByUserId: access.userId,
      },
      select: { id: true },
    });
    await recordAuditEvent({
      action: "INTEGRATION_SYNC_CREATED",
      actorUserId: access.userId,
      organisationId: access.organisation.id,
      targetType: "IntegrationSync",
      targetId: sync.id,
      metadata: { provider: connection.provider, eventId: event.id, columnCount: columns.columns.length, columns: auditColumnNames(columns.columns, eventShape(event)) },
      client: tx,
    });
    return { syncId: sync.id };
  });
  if ("error" in created) return { ok: false, error: created.error };
  return { ok: true, data: { syncId: created.syncId } };
}

async function findSync(organisationId: string, syncId: string) {
  return prisma.integrationSync.findFirst({
    where: { id: syncId, organisationId, connection: { organisationId } },
    select: { id: true, columns: true, eventId: true, connection: { select: { provider: true } } },
  });
}

/** Change what a sync copies. Adding a column needs a recent sign-in; any change rewrites the target. */
export async function updateIntegrationSyncColumns(actor: IntegrationActor, input: unknown): Promise<ActionResult> {
  const parsed = updateColumnsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Choose at least one column." };
  const access = await requireIntegrationAdmin(actor.userId, parsed.data.organisationSlug);
  if (!access.ok) return access;
  const sync = await findSync(access.organisation.id, parsed.data.syncId);
  if (!sync) return { ok: false, error: SYNC_NOT_FOUND };
  const event = await loadEvent(access.organisation.id, sync.eventId);
  if (!event) return { ok: false, error: SYNC_NOT_FOUND };
  const columns = validateSyncColumns(parsed.data.columns, syncColumnOptions(eventShape(event)));
  if (!columns.ok) return columns;
  const before = new Set(sync.columns);
  const added = columns.columns.filter((key) => !before.has(key));
  const removed = sync.columns.filter((key) => !columns.columns.includes(key));
  if (added.length === 0 && removed.length === 0 && sync.columns.join("\n") === columns.columns.join("\n")) return { ok: true };
  if (added.length > 0 && !actor.recentSignIn) return { ok: false, error: INTEGRATION_REAUTH_ERROR, reauthRequired: true };

  await prisma.$transaction(async (tx) => {
    await tx.integrationSync.update({
      where: { id: sync.id },
      data: { columns: columns.columns, resyncRequestedAt: new Date(), status: IntegrationSyncStatus.ACTIVE, consecutiveFailures: 0, lastError: null, nextAttemptAt: new Date() },
    });
    await recordAuditEvent({
      action: "INTEGRATION_SYNC_COLUMNS_CHANGED",
      actorUserId: access.userId,
      organisationId: access.organisation.id,
      targetType: "IntegrationSync",
      targetId: sync.id,
      metadata: {
        provider: sync.connection.provider,
        columnCount: columns.columns.length,
        columns: auditColumnNames(columns.columns, eventShape(event)),
        added: added.length,
        removed: removed.length,
      },
      client: tx,
    });
  });
  return { ok: true };
}

/** Resync: rewrite every row on the next pass, and start a stopped sync again. */
export async function requestIntegrationResync(userId: string | null, input: unknown): Promise<ActionResult> {
  const parsed = syncSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: SYNC_NOT_FOUND };
  const access = await requireIntegrationAdmin(userId, parsed.data.organisationSlug);
  if (!access.ok) return access;
  const sync = await findSync(access.organisation.id, parsed.data.syncId);
  if (!sync) return { ok: false, error: SYNC_NOT_FOUND };
  await prisma.$transaction(async (tx) => {
    await tx.integrationSync.update({
      where: { id: sync.id },
      data: { resyncRequestedAt: new Date(), status: IntegrationSyncStatus.ACTIVE, consecutiveFailures: 0, lastError: null, nextAttemptAt: new Date() },
    });
    await recordAuditEvent({
      action: "INTEGRATION_SYNC_RESYNC_REQUESTED",
      actorUserId: access.userId,
      organisationId: access.organisation.id,
      targetType: "IntegrationSync",
      targetId: sync.id,
      metadata: { provider: sync.connection.provider },
      client: tx,
    });
  });
  return { ok: true };
}

/** Stop syncing an event. What was already copied stays in the outside service. */
export async function removeIntegrationSync(userId: string | null, input: unknown): Promise<ActionResult> {
  const parsed = syncSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: SYNC_NOT_FOUND };
  const access = await requireIntegrationAdmin(userId, parsed.data.organisationSlug);
  if (!access.ok) return access;
  const sync = await findSync(access.organisation.id, parsed.data.syncId);
  if (!sync) return { ok: false, error: SYNC_NOT_FOUND };
  const removed = await prisma.$transaction(async (tx) => {
    const deleted = await tx.integrationSync.deleteMany({ where: { id: sync.id, organisationId: access.organisation.id } });
    if (deleted.count !== 1) return false;
    await recordAuditEvent({
      action: "INTEGRATION_SYNC_REMOVED",
      actorUserId: access.userId,
      organisationId: access.organisation.id,
      targetType: "IntegrationSync",
      targetId: sync.id,
      metadata: { provider: sync.connection.provider, eventId: sync.eventId },
      client: tx,
    });
    return true;
  });
  return removed ? { ok: true } : { ok: false, error: SYNC_NOT_FOUND };
}

/**
 * Disconnect: revoke the grant at the provider (best effort, within 10 s),
 * then delete the credentials with every sync of the connection. The
 * deletion happens even when revoking fails, and the answer says whether the
 * provider confirmed it, so the organiser can remove access there too.
 */
export async function disconnectIntegration(userId: string | null, input: unknown): Promise<ActionResult<{ revoked: boolean }>> {
  const parsed = connectionSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: INTEGRATION_NOT_FOUND };
  const access = await requireIntegrationAdmin(userId, parsed.data.organisationSlug);
  if (!access.ok) return access;
  const connection = await prisma.integrationConnection.findFirst({
    where: { id: parsed.data.connectionId, organisationId: access.organisation.id },
    select: { id: true, provider: true, credentialsEncrypted: true, _count: { select: { syncs: true } } },
  });
  if (!connection) return { ok: false, error: INTEGRATION_NOT_FOUND };

  let revoked = false;
  const adapter = integrationAdapterFor(connection.provider);
  if (adapter) {
    try {
      const credentials = decryptIntegrationCredentials(access.organisation.id, connection.credentialsEncrypted);
      await adapter.revoke({ credentials, signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS) });
      revoked = true;
    } catch {
      // Category only: the reason can hold provider text.
      console.warn("[integrations] could not revoke a grant at the provider while disconnecting");
    }
  }

  const deleted = await prisma.$transaction(async (tx) => {
    const result = await tx.integrationConnection.deleteMany({ where: { id: connection.id, organisationId: access.organisation.id } });
    if (result.count !== 1) return false;
    await tx.integrationQuotaWindow.deleteMany({ where: { key: connectionQuotaKey(connection.id) } });
    await recordAuditEvent({
      action: "INTEGRATION_DISCONNECTED",
      actorUserId: access.userId,
      organisationId: access.organisation.id,
      targetType: "IntegrationConnection",
      targetId: connection.id,
      metadata: { provider: connection.provider, revoked, syncCount: connection._count.syncs },
      client: tx,
    });
    return true;
  });
  if (!deleted) return { ok: false, error: INTEGRATION_NOT_FOUND };
  return { ok: true, data: { revoked } };
}
