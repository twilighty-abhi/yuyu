-- Bounce and complaint handling, part 1 (docs/EMAIL_BOUNCES.md, roadmap 1.3):
-- suppressions, soft-bounce counting, daily delivery counts, the broadcast's
-- bounced count and the alert thresholds.
--
-- Locks: three new tables (empty, so the two foreign keys to "Organisation"
-- validate nothing; each takes a brief SHARE ROW EXCLUSIVE lock on
-- "Organisation" while the catalogue changes: reads go on, writes wait only
-- for that moment). "EventBroadcast"."bouncedCount" has a constant default
-- and "InstanceSetting" gets two nullable columns: catalogue-only changes in
-- PostgreSQL 11+ under a brief ACCESS EXCLUSIVE lock, no row is rewritten.
-- The CHECKs on existing tables are added NOT VALID (no scan under that lock)
-- and validated separately under SHARE UPDATE EXCLUSIVE, which blocks no
-- reads or writes.
--
-- Enums: two new types ("EmailSuppressionReason", "EmailSuppressionSource")
-- used only by the new table, so the previous release never reads them and an
-- image-only rollback stays possible (docs/PRODUCTION_RELEASE.md, rollback
-- notes). Its worker does not classify bounces, enforce suppressions or keep
-- the new counts while both releases run.
--
-- "emailKey" is an HMAC of the normalised address (lib/email/emailKey.ts),
-- never the address.

-- CreateEnum
CREATE TYPE "EmailSuppressionReason" AS ENUM ('HARD_BOUNCE', 'SOFT_BOUNCE', 'COMPLAINT', 'MANUAL');

-- CreateEnum
CREATE TYPE "EmailSuppressionSource" AS ENUM ('SMTP', 'BOUNCE_MAILBOX', 'PROVIDER_WEBHOOK', 'SUPER_ADMIN');

-- AlterTable
ALTER TABLE "EventBroadcast" ADD COLUMN "bouncedCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "EventBroadcast" ADD CONSTRAINT "EventBroadcast_bounced_count_shape" CHECK ("bouncedCount" >= 0) NOT VALID;
ALTER TABLE "EventBroadcast" VALIDATE CONSTRAINT "EventBroadcast_bounced_count_shape";

-- AlterTable
ALTER TABLE "InstanceSetting" ADD COLUMN "bounceAlertBasisPoints" INTEGER,
ADD COLUMN "complaintAlertBasisPoints" INTEGER;
ALTER TABLE "InstanceSetting" ADD CONSTRAINT "InstanceSetting_email_alert_thresholds" CHECK (
  ("bounceAlertBasisPoints" IS NULL OR "bounceAlertBasisPoints" BETWEEN 1 AND 10000)
  AND ("complaintAlertBasisPoints" IS NULL OR "complaintAlertBasisPoints" BETWEEN 1 AND 10000)
) NOT VALID;
ALTER TABLE "InstanceSetting" VALIDATE CONSTRAINT "InstanceSetting_email_alert_thresholds";

-- CreateTable
CREATE TABLE "EmailSuppression" (
    "id" TEXT NOT NULL,
    "emailKey" TEXT NOT NULL,
    "reason" "EmailSuppressionReason" NOT NULL,
    "source" "EmailSuppressionSource" NOT NULL,
    "organisationId" TEXT,
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailSuppression_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EmailSuppression_email_key_shape" CHECK ("emailKey" ~ '^[A-Za-z0-9_-]{43}$'),
    -- A complaint is about one organisation's email; everything else is instance-wide.
    CONSTRAINT "EmailSuppression_complaint_organisation" CHECK (("reason" = 'COMPLAINT') = ("organisationId" IS NOT NULL)),
    -- Only a soft-bounce suppression ends on its own.
    CONSTRAINT "EmailSuppression_soft_bounce_expiry" CHECK (("reason" = 'SOFT_BOUNCE') = ("expiresAt" IS NOT NULL))
);

-- One row per address and reason, and per organisation for complaints. NULL
-- organisation ids never conflict in a plain unique index, so each scope has
-- its own partial index (the application's upserts name them).
CREATE UNIQUE INDEX "EmailSuppression_instance_key" ON "EmailSuppression"("emailKey", "reason") WHERE "organisationId" IS NULL;
CREATE UNIQUE INDEX "EmailSuppression_organisation_key" ON "EmailSuppression"("emailKey", "reason", "organisationId") WHERE "organisationId" IS NOT NULL;

-- CreateTable
CREATE TABLE "EmailSoftBounce" (
    "id" TEXT NOT NULL,
    "emailKey" TEXT NOT NULL,
    "outboxMessageId" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailSoftBounce_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EmailSoftBounce_email_key_shape" CHECK ("emailKey" ~ '^[A-Za-z0-9_-]{43}$')
);

-- CreateTable
CREATE TABLE "EmailDeliveryDay" (
    "id" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "organisationId" TEXT,
    "sent" INTEGER NOT NULL DEFAULT 0,
    "hardBounces" INTEGER NOT NULL DEFAULT 0,
    "softBounces" INTEGER NOT NULL DEFAULT 0,
    "complaints" INTEGER NOT NULL DEFAULT 0,
    "bounceAlertedAt" TIMESTAMP(3),
    "complaintAlertedAt" TIMESTAMP(3),

    CONSTRAINT "EmailDeliveryDay_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EmailDeliveryDay_counts_shape" CHECK ("sent" >= 0 AND "hardBounces" >= 0 AND "softBounces" >= 0 AND "complaints" >= 0)
);

-- One row per day for the whole instance, and one per day and organisation.
CREATE UNIQUE INDEX "EmailDeliveryDay_instance_key" ON "EmailDeliveryDay"("day") WHERE "organisationId" IS NULL;
CREATE UNIQUE INDEX "EmailDeliveryDay_organisation_key" ON "EmailDeliveryDay"("day", "organisationId") WHERE "organisationId" IS NOT NULL;

-- CreateIndex
CREATE INDEX "EmailSuppression_emailKey_idx" ON "EmailSuppression"("emailKey");

-- CreateIndex
CREATE INDEX "EmailSuppression_organisationId_idx" ON "EmailSuppression"("organisationId");

-- CreateIndex
CREATE INDEX "EmailSuppression_expiresAt_idx" ON "EmailSuppression"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "EmailSoftBounce_outboxMessageId_key" ON "EmailSoftBounce"("outboxMessageId");

-- CreateIndex
CREATE INDEX "EmailSoftBounce_emailKey_occurredAt_idx" ON "EmailSoftBounce"("emailKey", "occurredAt");

-- CreateIndex
CREATE INDEX "EmailSoftBounce_occurredAt_idx" ON "EmailSoftBounce"("occurredAt");

-- CreateIndex
CREATE INDEX "EmailDeliveryDay_organisationId_day_idx" ON "EmailDeliveryDay"("organisationId", "day");

-- AddForeignKey
ALTER TABLE "EmailSuppression" ADD CONSTRAINT "EmailSuppression_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmailDeliveryDay" ADD CONSTRAINT "EmailDeliveryDay_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
