-- Self-service account deletion and email change (roadmap 2.2, docs/ACCOUNT_DELETION.md).
--
-- Additive only. Three nullable columns without defaults: ADD COLUMN is a
-- catalogue change that takes a brief ACCESS EXCLUSIVE lock on "User" and
-- rewrites nothing. The previous release ignores the columns, so a rollback
-- needs no data change (a pending deletion then simply never runs, and a
-- pending email change is never confirmed).
ALTER TABLE "User" ADD COLUMN "deleteRequestedAt" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN "deleteScheduledAt" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN "pendingEmail" TEXT;

-- The scheduler reads due deletions every minute. Almost every row is NULL,
-- so the index stays tiny; building it takes a SHARE lock on "User" (writes
-- wait, reads continue) for as long as one pass over the table takes.
CREATE INDEX "User_deleteScheduledAt_idx" ON "User"("deleteScheduledAt");
