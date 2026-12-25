-- Integrations framework (docs/INTEGRATIONS.md; roadmap item 7.2, first PR):
-- organisation connections to outside services, per-event syncs, the row map
-- and per-minute quota windows. Four new tables and three new enum types;
-- no rewrite of an existing table, no new values in an existing enum and no
-- existing row changes. The foreign keys take a brief SHARE ROW EXCLUSIVE lock
-- on "Organisation", "User", "Event" and "RSVP": reads continue, but inserts,
-- updates and deletes on those tables wait until it is released, and the lock
-- itself waits behind any long transaction. Migrate with a lock timeout
-- (docs/PRODUCTION_RELEASE.md).
-- "IntegrationSyncRow"."rsvpId" is ON DELETE SET NULL, so deleting a
-- registration (cancelled or removed) leaves its row for the worker to delete
-- outside; the index on "rsvpId" keeps that action an index lookup.
-- The CHECK constraints back the application's own validation
-- (lib/integrations/columns.ts, lib/core/integrations.ts).

-- CreateEnum
CREATE TYPE "IntegrationProvider" AS ENUM ('GOOGLE_SHEETS', 'NOTION');

-- CreateEnum
CREATE TYPE "IntegrationConnectionStatus" AS ENUM ('ACTIVE', 'NEEDS_RECONNECT');

-- CreateEnum
CREATE TYPE "IntegrationSyncStatus" AS ENUM ('ACTIVE', 'ERROR');

-- CreateTable
CREATE TABLE "IntegrationConnection" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "provider" "IntegrationProvider" NOT NULL,
    "accountLabel" TEXT NOT NULL DEFAULT '',
    "credentialsEncrypted" TEXT NOT NULL,
    "credentialsExpireAt" TIMESTAMP(3),
    "scopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" "IntegrationConnectionStatus" NOT NULL DEFAULT 'ACTIVE',
    "lastError" TEXT,
    "backoffUntil" TIMESTAMP(3),
    "refreshingUntil" TIMESTAMP(3),
    "connectedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IntegrationConnection_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "IntegrationConnection_account_label_length" CHECK (char_length("accountLabel") <= 200),
    CONSTRAINT "IntegrationConnection_last_error_length" CHECK ("lastError" IS NULL OR char_length("lastError") <= 300)
);

-- CreateTable
CREATE TABLE "IntegrationSync" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "targetId" TEXT,
    "targetLabel" TEXT NOT NULL DEFAULT '',
    "targetUrl" TEXT,
    "columns" TEXT[],
    "status" "IntegrationSyncStatus" NOT NULL DEFAULT 'ACTIVE',
    "resyncRequestedAt" TIMESTAMP(3),
    "lastSyncedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedAt" TIMESTAMP(3),
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IntegrationSync_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "IntegrationSync_columns_count" CHECK (cardinality("columns") BETWEEN 1 AND 60),
    CONSTRAINT "IntegrationSync_last_error_length" CHECK ("lastError" IS NULL OR char_length("lastError") <= 300),
    CONSTRAINT "IntegrationSync_failures_nonnegative" CHECK ("consecutiveFailures" >= 0)
);

-- CreateTable
CREATE TABLE "IntegrationSyncRow" (
    "id" TEXT NOT NULL,
    "syncId" TEXT NOT NULL,
    "rsvpId" TEXT,
    "externalId" TEXT,
    "dirty" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "syncedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IntegrationSyncRow_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "IntegrationSyncRow_version_positive" CHECK ("version" >= 1)
);

-- CreateTable
CREATE TABLE "IntegrationQuotaWindow" (
    "key" TEXT NOT NULL,
    "windowStart" TIMESTAMP(3) NOT NULL,
    "used" INTEGER NOT NULL,

    CONSTRAINT "IntegrationQuotaWindow_pkey" PRIMARY KEY ("key"),
    CONSTRAINT "IntegrationQuotaWindow_used_nonnegative" CHECK ("used" >= 0)
);

-- CreateIndex
CREATE INDEX "IntegrationConnection_organisationId_idx" ON "IntegrationConnection"("organisationId");

-- CreateIndex
CREATE INDEX "IntegrationSync_status_nextAttemptAt_idx" ON "IntegrationSync"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "IntegrationSync_organisationId_idx" ON "IntegrationSync"("organisationId");

-- CreateIndex
CREATE INDEX "IntegrationSync_connectionId_idx" ON "IntegrationSync"("connectionId");

-- CreateIndex
CREATE INDEX "IntegrationSync_eventId_idx" ON "IntegrationSync"("eventId");

-- CreateIndex
CREATE INDEX "IntegrationSyncRow_syncId_dirty_idx" ON "IntegrationSyncRow"("syncId", "dirty");

-- CreateIndex
CREATE INDEX "IntegrationSyncRow_rsvpId_idx" ON "IntegrationSyncRow"("rsvpId");

-- CreateIndex
CREATE UNIQUE INDEX "IntegrationSyncRow_syncId_rsvpId_key" ON "IntegrationSyncRow"("syncId", "rsvpId");

-- AddForeignKey
ALTER TABLE "IntegrationConnection" ADD CONSTRAINT "IntegrationConnection_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IntegrationConnection" ADD CONSTRAINT "IntegrationConnection_connectedByUserId_fkey" FOREIGN KEY ("connectedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IntegrationSync" ADD CONSTRAINT "IntegrationSync_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IntegrationSync" ADD CONSTRAINT "IntegrationSync_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "IntegrationConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IntegrationSync" ADD CONSTRAINT "IntegrationSync_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IntegrationSync" ADD CONSTRAINT "IntegrationSync_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IntegrationSyncRow" ADD CONSTRAINT "IntegrationSyncRow_syncId_fkey" FOREIGN KEY ("syncId") REFERENCES "IntegrationSync"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IntegrationSyncRow" ADD CONSTRAINT "IntegrationSyncRow_rsvpId_fkey" FOREIGN KEY ("rsvpId") REFERENCES "RSVP"("id") ON DELETE SET NULL ON UPDATE CASCADE;

