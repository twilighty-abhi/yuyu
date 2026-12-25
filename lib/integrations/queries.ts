import "server-only";

import { EventStatus, type IntegrationConnectionStatus, type IntegrationProvider, type IntegrationSyncStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { availableIntegrationProviders } from "@/lib/integrations/adapters";
import { syncColumnHeaders } from "@/lib/integrations/columns";

/*
 * Read models for Settings → Integrations. Callers have already checked
 * `integrations.manage` for the organisation. Nothing here selects the
 * credentials: they never leave the server, not even encrypted.
 */

export type IntegrationSyncView = {
  id: string;
  event: { id: string; title: string; slug: string };
  targetLabel: string;
  targetUrl: string | null;
  columns: string[];
  columnHeaders: string[];
  status: IntegrationSyncStatus;
  resyncPending: boolean;
  pendingRows: number;
  lastSyncedAt: Date | null;
  lastError: string | null;
};

export type IntegrationConnectionView = {
  id: string;
  provider: IntegrationProvider;
  accountLabel: string;
  scopes: string[];
  status: IntegrationConnectionStatus;
  lastError: string | null;
  connectedBy: string | null;
  createdAt: Date;
  syncs: IntegrationSyncView[];
};

/** Only http(s) links to the target are shown; anything else is dropped. */
function safeTargetUrl(value: string | null) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export async function loadIntegrationSettings(organisationId: string) {
  const [connections, available] = await Promise.all([
    prisma.integrationConnection.findMany({
      where: { organisationId },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        provider: true,
        accountLabel: true,
        scopes: true,
        status: true,
        lastError: true,
        createdAt: true,
        connectedBy: { select: { name: true } },
        syncs: {
          where: { organisationId },
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            targetLabel: true,
            targetUrl: true,
            columns: true,
            status: true,
            resyncRequestedAt: true,
            lastSyncedAt: true,
            lastError: true,
            event: {
              select: {
                id: true,
                title: true,
                slug: true,
                registrationMode: true,
                registrationForm: { select: { fields: { select: { id: true, label: true }, orderBy: { sortOrder: "asc" } } } },
              },
            },
          },
        },
      },
    }),
    availableIntegrationProviders(),
  ]);
  const syncIds = connections.flatMap((connection) => connection.syncs.map((sync) => sync.id));
  const pending = syncIds.length
    ? await prisma.integrationSyncRow.groupBy({ by: ["syncId"], where: { syncId: { in: syncIds }, OR: [{ dirty: true }, { rsvpId: null }] }, _count: { _all: true } })
    : [];
  const pendingBySync = new Map(pending.map((row) => [row.syncId, row._count._all]));
  const views: IntegrationConnectionView[] = connections.map((connection) => ({
    id: connection.id,
    provider: connection.provider,
    accountLabel: connection.accountLabel,
    scopes: connection.scopes,
    status: connection.status,
    lastError: connection.lastError,
    connectedBy: connection.connectedBy?.name ?? null,
    createdAt: connection.createdAt,
    syncs: connection.syncs.map((sync) => ({
      id: sync.id,
      event: { id: sync.event.id, title: sync.event.title, slug: sync.event.slug },
      targetLabel: sync.targetLabel,
      targetUrl: safeTargetUrl(sync.targetUrl),
      columns: sync.columns,
      columnHeaders: syncColumnHeaders(sync.columns, { registrationMode: sync.event.registrationMode, fields: sync.event.registrationForm?.fields ?? [] }),
      status: sync.status,
      resyncPending: sync.resyncRequestedAt !== null,
      pendingRows: pendingBySync.get(sync.id) ?? 0,
      lastSyncedAt: sync.lastSyncedAt,
      lastError: sync.lastError,
    })),
  }));
  return { connections: views, availableProviders: available };
}

/** Events a sync can be added for: the organisation's events that are not cancelled, newest first. */
export async function listSyncableEvents(organisationId: string) {
  return prisma.event.findMany({
    where: { organisationId, status: { not: EventStatus.CANCELLED } },
    orderBy: [{ startDateTime: "desc" }, { id: "asc" }],
    take: 200,
    select: { id: true, title: true, startDateTime: true, timezone: true },
  });
}

/** The Settings overview chip: connected accounts and syncs. */
export async function countIntegrations(organisationId: string) {
  const [connections, syncs] = await Promise.all([
    prisma.integrationConnection.count({ where: { organisationId } }),
    prisma.integrationSync.count({ where: { organisationId } }),
  ]);
  return { connections, syncs };
}
