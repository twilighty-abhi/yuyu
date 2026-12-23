-- Per-broadcast delivery counts (docs/FEATURES.md, "Emails"). The outbox
-- worker adds one to exactly one of these when it finishes a recipient's
-- message, in the same transaction that marks the message sent or failed or
-- drops it (lib/outbox.ts). New broadcasts start them at 0; broadcasts sent
-- before this release keep NULL, which the Emails tab shows as "not tracked".
--
-- Locks: ADD COLUMN without a default is a catalogue change (no rewrite) under
-- a brief ACCESS EXCLUSIVE lock on "EventBroadcast", a small table written only
-- when an organiser sends. The CHECKs are added NOT VALID (no scan under that
-- lock) and validated separately under SHARE UPDATE EXCLUSIVE, which does not
-- block reads or writes; every existing row is NULL in all three columns.
--
-- Rollback: the previous release ignores the columns (image-only rollback is
-- safe; counts for messages it sends are simply not added). To remove them:
--   ALTER TABLE "EventBroadcast" DROP CONSTRAINT "EventBroadcast_delivery_counts_shape",
--     DROP COLUMN "deliveredCount", DROP COLUMN "failedCount", DROP COLUMN "skippedCount";

-- AlterTable
ALTER TABLE "EventBroadcast" ADD COLUMN "deliveredCount" INTEGER,
ADD COLUMN "failedCount" INTEGER,
ADD COLUMN "skippedCount" INTEGER;

-- All three are tracked together or not at all, and never negative.
ALTER TABLE "EventBroadcast" ADD CONSTRAINT "EventBroadcast_delivery_counts_shape"
  CHECK (
    num_nulls("deliveredCount", "failedCount", "skippedCount") IN (0, 3)
    AND COALESCE("deliveredCount", 0) >= 0
    AND COALESCE("failedCount", 0) >= 0
    AND COALESCE("skippedCount", 0) >= 0
  ) NOT VALID;
ALTER TABLE "EventBroadcast" VALIDATE CONSTRAINT "EventBroadcast_delivery_counts_shape";
