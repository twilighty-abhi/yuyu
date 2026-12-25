-- Retention policies (docs/RETENTION.md; roadmap item 2.3). Off by default:
-- every new column is nullable with no default, so nothing is rewritten and
-- every existing organisation, event and instance keeps its data exactly as
-- before until an owner or the super-admin chooses a period.
--
-- Locks: each ALTER TABLE takes a brief ACCESS EXCLUSIVE lock on "Event",
-- "Organisation" or the one-row "InstanceSetting" until commit. The CHECKs
-- are added NOT VALID and validated in the same transaction, so the
-- validation scan of "Event" (every row NULL) runs under that lock; it is
-- quick, but registration waits for it. The new table's foreign keys take a
-- brief SHARE ROW EXCLUSIVE lock on "Organisation", "Event", "EventGroup"
-- and "EventInstance" for the catalogue change only. The nullable
-- "OperationalHeartbeat"."resumeAfter" column is a catalogue change on a
-- table of a few rows. No enum values, no backfill, no existing row changes.

-- AlterTable
ALTER TABLE "Event" ADD COLUMN "retentionMonths" INTEGER;
ALTER TABLE "Event" ADD CONSTRAINT "Event_retention_months_offered"
  CHECK ("retentionMonths" IS NULL OR "retentionMonths" IN (1, 3, 6, 12, 24, 36)) NOT VALID;
ALTER TABLE "Event" VALIDATE CONSTRAINT "Event_retention_months_offered";

-- AlterTable
ALTER TABLE "InstanceSetting" ADD COLUMN "retentionMaxGuestMonths" INTEGER,
ADD COLUMN "auditLogRetentionMonths" INTEGER;
ALTER TABLE "InstanceSetting" ADD CONSTRAINT "InstanceSetting_retention_max_offered"
  CHECK ("retentionMaxGuestMonths" IS NULL OR "retentionMaxGuestMonths" IN (3, 6, 12, 24, 36));
ALTER TABLE "InstanceSetting" ADD CONSTRAINT "InstanceSetting_audit_retention_offered"
  CHECK ("auditLogRetentionMonths" IS NULL OR "auditLogRetentionMonths" IN (12, 24, 36, 60, 84));

-- AlterTable
ALTER TABLE "Organisation" ADD COLUMN "retentionGuestMonths" INTEGER,
ADD COLUMN "retentionAnswerMonths" INTEGER,
ADD COLUMN "retentionFeedbackTextMonths" INTEGER;
ALTER TABLE "Organisation" ADD CONSTRAINT "Organisation_retention_months_offered"
  CHECK (
    ("retentionGuestMonths" IS NULL OR "retentionGuestMonths" IN (3, 6, 12, 24, 36))
    AND ("retentionAnswerMonths" IS NULL OR "retentionAnswerMonths" IN (1, 3, 6, 12, 24, 36))
    AND ("retentionFeedbackTextMonths" IS NULL OR "retentionFeedbackTextMonths" IN (1, 3, 6, 12, 24, 36))
  ) NOT VALID;
ALTER TABLE "Organisation" VALIDATE CONSTRAINT "Organisation_retention_months_offered";

-- CreateTable
CREATE TABLE "RetentionState" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "eventId" TEXT,
    "eventGroupId" TEXT,
    "eventInstanceId" TEXT,
    "noticeAt" TIMESTAMP(3),
    "noticeBatch" TEXT,
    "noticeDeliveredAt" TIMESTAMP(3),
    "answersRemovedAt" TIMESTAMP(3),
    "feedbackTextRemovedAt" TIMESTAMP(3),
    "guestsRemovedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RetentionState_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "RetentionState_one_target" CHECK (num_nonnulls("eventId", "eventGroupId", "eventInstanceId") = 1)
);

-- CreateIndex
CREATE UNIQUE INDEX "RetentionState_eventId_key" ON "RetentionState"("eventId");

-- CreateIndex
CREATE UNIQUE INDEX "RetentionState_eventGroupId_key" ON "RetentionState"("eventGroupId");

-- CreateIndex
CREATE UNIQUE INDEX "RetentionState_eventInstanceId_key" ON "RetentionState"("eventInstanceId");

-- CreateIndex
CREATE INDEX "RetentionState_organisationId_idx" ON "RetentionState"("organisationId");

-- CreateIndex
CREATE INDEX "RetentionState_noticeBatch_idx" ON "RetentionState"("noticeBatch");

-- AlterTable: where the daily retention job resumes after a hand-over (null otherwise).
ALTER TABLE "OperationalHeartbeat" ADD COLUMN "resumeAfter" TEXT;

-- AddForeignKey
ALTER TABLE "RetentionState" ADD CONSTRAINT "RetentionState_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RetentionState" ADD CONSTRAINT "RetentionState_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RetentionState" ADD CONSTRAINT "RetentionState_eventGroupId_fkey" FOREIGN KEY ("eventGroupId") REFERENCES "EventGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RetentionState" ADD CONSTRAINT "RetentionState_eventInstanceId_fkey" FOREIGN KEY ("eventInstanceId") REFERENCES "EventInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;
