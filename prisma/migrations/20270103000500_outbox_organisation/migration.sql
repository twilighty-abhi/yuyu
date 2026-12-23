-- Outbox fairness between organisations (docs/DECISIONS.md, 2027-01-03).
-- Additive only: a nullable "organisationId" on "OutboxMessage" (no default,
-- no rewrite, no foreign key: queue rows are transient and must never lock
-- "Organisation"), an index on it, and a (status, kind, createdAt) index for
-- the tiered claim queries. Rows queued before this migration keep NULL and
-- are delivered as one group, as before. Also the new "DeliveryTurn" table
-- (when each queue last served an organisation) and "RSVP"."guestSelfSignUp"
-- (see the sections at the end).
--
-- Locks: Prisma applies this file in one transaction. ADD COLUMN on
-- "OutboxMessage" and "RSVP" takes a brief ACCESS EXCLUSIVE lock on each,
-- held until commit; each plain CREATE INDEX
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

-- When each delivery queue last served an organisation (fair turns across
-- batches). New table; locks nothing existing.
-- CreateTable
CREATE TABLE "DeliveryTurn" (
    "queue" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "lastServedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DeliveryTurn_pkey" PRIMARY KEY ("queue","organisationId")
);

-- A guest's own sign-up (no account, not an organiser add, pass or crew
-- registration), counted to spread a flooded event's confirmation emails.
-- NOT NULL with a constant default: no rewrite, but ALTER TABLE "RSVP" takes
-- a brief ACCESS EXCLUSIVE lock (registration and check-in wait for it).
-- AlterTable
ALTER TABLE "RSVP" ADD COLUMN "guestSelfSignUp" BOOLEAN NOT NULL DEFAULT false;
