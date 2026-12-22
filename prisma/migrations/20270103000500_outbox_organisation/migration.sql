-- Outbox fairness between organisations (docs/DECISIONS.md, 2027-01-03).
-- Additive only: a nullable "organisationId" on "OutboxMessage" (no default,
-- no rewrite, no foreign key: queue rows are transient and must never lock
-- "Organisation"), an index on it, and a (status, kind, createdAt) index for
-- the tiered claim queries. Rows queued before this migration keep NULL and
-- are delivered as one group, as before.
--
-- Locks: Prisma applies this file in one transaction. ADD COLUMN takes a
-- brief ACCESS EXCLUSIVE lock on "OutboxMessage"; each plain CREATE INDEX
-- blocks writes to "OutboxMessage" (new e-mails are queued by registrations,
-- approvals and broadcasts) until it is built. The table holds only pending
-- and recently sent mail, so this is normally instant. On an instance with a
-- large backlog, pre-build both indexes with CREATE INDEX CONCURRENTLY
-- IF NOT EXISTS (docs/production-operations.md, lock checklist).

-- AlterTable
ALTER TABLE "OutboxMessage" ADD COLUMN "organisationId" TEXT;

-- CreateIndex
CREATE INDEX IF NOT EXISTS "OutboxMessage_status_kind_createdAt_idx" ON "OutboxMessage"("status", "kind", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "OutboxMessage_organisationId_idx" ON "OutboxMessage"("organisationId");
