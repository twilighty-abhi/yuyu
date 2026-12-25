-- Sponsor portal, part 1 (docs/SPONSOR_PORTAL.md; roadmap 6.2): sponsor
-- contacts with a portal link, profile changes that wait for approval, and an
-- organiser-defined deliverables checklist. Purely additive: one new
-- EventPermission value, two new enum types and four new tables. No existing
-- row changes and no backfill, so organisations that never use the portal see
-- no change.
--
-- Locks: the new tables are empty. Adding their foreign keys takes a brief
-- SHARE ROW EXCLUSIVE lock on "EventSponsor", "Event" and "User" for the
-- catalogue change only, which does not block reads or writes of those rows.
-- ALTER TYPE ... ADD VALUE takes a brief lock on the enum type only. The new
-- MANAGE_SPONSORS value is not used by this migration, so adding it inside the
-- migration transaction is safe on PostgreSQL 12 and later (as for JUDGE).
--
-- Rollback: the previous release's Prisma client cannot read MANAGE_SPONSORS,
-- so remove the grant before an image-only rollback once one has been saved
-- (docs/PRODUCTION_RELEASE.md, "20270204120200_sponsor_portal"). The tables
-- are ignored by the previous release.

-- CreateEnum
CREATE TYPE "SponsorRevisionStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "SponsorDeliverableStatus" AS ENUM ('SUBMITTED', 'ACCEPTED', 'CHANGES_REQUESTED');

-- AlterEnum
ALTER TYPE "EventPermission" ADD VALUE 'MANAGE_SPONSORS';

-- CreateTable
CREATE TABLE "EventSponsorContact" (
    "id" TEXT NOT NULL,
    "sponsorId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "portalTokenHash" TEXT,
    "invitedAt" TIMESTAMP(3),
    "lastOpenedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EventSponsorContact_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EventSponsorRevision" (
    "id" TEXT NOT NULL,
    "sponsorId" TEXT NOT NULL,
    "status" "SponsorRevisionStatus" NOT NULL DEFAULT 'PENDING',
    "logoUrl" TEXT,
    "description" TEXT NOT NULL DEFAULT '',
    "websiteUrl" TEXT,
    "submittedByContactId" TEXT,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewedAt" TIMESTAMP(3),
    "reviewedByUserId" TEXT,
    "reviewNote" TEXT NOT NULL DEFAULT '',

    CONSTRAINT "EventSponsorRevision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EventSponsorDeliverable" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "dueOn" DATE,
    "requiresFile" BOOLEAN NOT NULL DEFAULT false,
    "tiers" "SponsorTier"[] DEFAULT ARRAY[]::"SponsorTier"[],
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EventSponsorDeliverable_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EventSponsorDeliverableSubmission" (
    "id" TEXT NOT NULL,
    "deliverableId" TEXT NOT NULL,
    "sponsorId" TEXT NOT NULL,
    "status" "SponsorDeliverableStatus" NOT NULL,
    "note" TEXT NOT NULL DEFAULT '',
    "fileKey" TEXT,
    "fileName" TEXT,
    "fileType" TEXT,
    "fileSize" INTEGER,
    "submittedByContactId" TEXT,
    "submittedAt" TIMESTAMP(3),
    "reviewedAt" TIMESTAMP(3),
    "reviewedByUserId" TEXT,
    "reviewNote" TEXT NOT NULL DEFAULT '',
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EventSponsorDeliverableSubmission_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "EventSponsorContact_portalTokenHash_key" ON "EventSponsorContact"("portalTokenHash");

-- CreateIndex
CREATE UNIQUE INDEX "EventSponsorContact_sponsorId_email_key" ON "EventSponsorContact"("sponsorId", "email");

-- CreateIndex
CREATE INDEX "EventSponsorRevision_sponsorId_submittedAt_idx" ON "EventSponsorRevision"("sponsorId", "submittedAt");

-- CreateIndex
CREATE INDEX "EventSponsorRevision_submittedByContactId_idx" ON "EventSponsorRevision"("submittedByContactId");

-- CreateIndex
CREATE INDEX "EventSponsorRevision_reviewedByUserId_idx" ON "EventSponsorRevision"("reviewedByUserId");

-- CreateIndex
CREATE INDEX "EventSponsorDeliverable_eventId_sortOrder_idx" ON "EventSponsorDeliverable"("eventId", "sortOrder");

-- CreateIndex
CREATE INDEX "EventSponsorDeliverableSubmission_sponsorId_idx" ON "EventSponsorDeliverableSubmission"("sponsorId");

-- CreateIndex
CREATE INDEX "EventSponsorDeliverableSubmission_submittedByContactId_idx" ON "EventSponsorDeliverableSubmission"("submittedByContactId");

-- CreateIndex
CREATE INDEX "EventSponsorDeliverableSubmission_reviewedByUserId_idx" ON "EventSponsorDeliverableSubmission"("reviewedByUserId");

-- CreateIndex
CREATE UNIQUE INDEX "EventSponsorDeliverableSubmission_deliverableId_sponsorId_key" ON "EventSponsorDeliverableSubmission"("deliverableId", "sponsorId");

-- AddForeignKey
ALTER TABLE "EventSponsorContact" ADD CONSTRAINT "EventSponsorContact_sponsorId_fkey" FOREIGN KEY ("sponsorId") REFERENCES "EventSponsor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventSponsorRevision" ADD CONSTRAINT "EventSponsorRevision_sponsorId_fkey" FOREIGN KEY ("sponsorId") REFERENCES "EventSponsor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventSponsorRevision" ADD CONSTRAINT "EventSponsorRevision_submittedByContactId_fkey" FOREIGN KEY ("submittedByContactId") REFERENCES "EventSponsorContact"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventSponsorRevision" ADD CONSTRAINT "EventSponsorRevision_reviewedByUserId_fkey" FOREIGN KEY ("reviewedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventSponsorDeliverable" ADD CONSTRAINT "EventSponsorDeliverable_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventSponsorDeliverableSubmission" ADD CONSTRAINT "EventSponsorDeliverableSubmission_deliverableId_fkey" FOREIGN KEY ("deliverableId") REFERENCES "EventSponsorDeliverable"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventSponsorDeliverableSubmission" ADD CONSTRAINT "EventSponsorDeliverableSubmission_sponsorId_fkey" FOREIGN KEY ("sponsorId") REFERENCES "EventSponsor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventSponsorDeliverableSubmission" ADD CONSTRAINT "EventSponsorDeliverableSubmission_submittedByContactId_fkey" FOREIGN KEY ("submittedByContactId") REFERENCES "EventSponsorContact"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventSponsorDeliverableSubmission" ADD CONSTRAINT "EventSponsorDeliverableSubmission_reviewedByUserId_fkey" FOREIGN KEY ("reviewedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- At most one profile change waits for approval per sponsor; a newer
-- submission replaces it (lib/core/sponsorPortalPublic.ts).
CREATE UNIQUE INDEX "EventSponsorRevision_one_pending" ON "EventSponsorRevision"("sponsorId") WHERE "status" = 'PENDING';

-- Token digests are hex SHA-256; a reviewed revision records when.
ALTER TABLE "EventSponsorContact" ADD CONSTRAINT "EventSponsorContact_token_digest_shape"
  CHECK ("portalTokenHash" IS NULL OR "portalTokenHash" ~ '^[0-9a-f]{64}$');
ALTER TABLE "EventSponsorContact" ADD CONSTRAINT "EventSponsorContact_email_lower"
  CHECK ("email" = lower("email"));
ALTER TABLE "EventSponsorRevision" ADD CONSTRAINT "EventSponsorRevision_review_shape"
  CHECK (("status" = 'PENDING') = ("reviewedAt" IS NULL));
-- A stored file always has its name, type and size, and a bounded size.
ALTER TABLE "EventSponsorDeliverableSubmission" ADD CONSTRAINT "EventSponsorDeliverableSubmission_file_shape"
  CHECK (("fileKey" IS NULL AND "fileName" IS NULL AND "fileType" IS NULL AND "fileSize" IS NULL)
      OR ("fileKey" IS NOT NULL AND "fileName" IS NOT NULL AND "fileType" IS NOT NULL AND "fileSize" BETWEEN 1 AND 5242880));
