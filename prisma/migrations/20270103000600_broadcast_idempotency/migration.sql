-- One broadcast per press of Send (docs/FEATURES.md, organiser emails).
-- Additive only: a nullable "EventBroadcast"."idempotencyKey" and a unique
-- index on ("eventId", "createdByUserId", "idempotencyKey"). PostgreSQL treats
-- NULLs as distinct, so existing broadcasts (no key) never conflict.
--
-- Locks: Prisma applies this file in one transaction. ADD COLUMN takes a
-- brief ACCESS EXCLUSIVE lock on "EventBroadcast"; the unique index build
-- blocks writes to "EventBroadcast" (queuing a new broadcast) until it is
-- built, one scan of a table with one row per sent broadcast.

-- AlterTable
ALTER TABLE "EventBroadcast" ADD COLUMN "idempotencyKey" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "EventBroadcast_eventId_createdByUserId_idempotencyKey_key" ON "EventBroadcast"("eventId", "createdByUserId", "idempotencyKey");
