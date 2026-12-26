-- Sponsor portal, part 4: the sponsor report (roadmap 6.2;
-- docs/SPONSOR_PORTAL.md, "Report"). Additive only: existing sponsors get
-- reportShared = false (the report stays with the organisers), existing daily
-- page counts get sponsorSectionViews = 0, and the new EventSponsorDailyStat
-- table starts empty. Nothing changes for a sponsor until an organiser shares
-- the report; the counted /out/sponsor/{id} redirect sends visitors to the
-- same website as before.
--
-- Rolling update: the previous release never reads or writes the new
-- columns or table. Its scheduler inserts page counts without
-- "sponsorSectionViews" (the default 0 applies), and a section view counter
-- it takes from Redis during the overlap is dropped, which only loses a few
-- best-effort counts.
--
-- Locks: Prisma applies this file in one transaction. Each ADD COLUMN with a
-- constant default is stored without a table rewrite but takes ACCESS
-- EXCLUSIVE on "EventPageDailyStat" and "EventSponsor" until commit, so
-- page count flushes and sponsor edits wait for the commit. The section views
-- CHECK is added NOT VALID and then validated, one scan of
-- "EventPageDailyStat" (one row per event and day) under the lock already
-- held. The new table's foreign key takes SHARE ROW
-- EXCLUSIVE on "EventSponsor" until commit, with nothing to validate because
-- "EventSponsorDailyStat" is empty. No enum values are added.

-- AlterTable
ALTER TABLE "EventPageDailyStat" ADD COLUMN     "sponsorSectionViews" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "EventSponsor" ADD COLUMN     "reportShared" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "EventSponsorDailyStat" (
    "sponsorId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "websiteClicks" INTEGER NOT NULL DEFAULT 0,
    "boothScans" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "EventSponsorDailyStat_pkey" PRIMARY KEY ("sponsorId","day"),
    CONSTRAINT "EventSponsorDailyStat_counts_non_negative" CHECK ("websiteClicks" >= 0 AND "boothScans" >= 0)
);

-- Section views are a count like the others on the row.
ALTER TABLE "EventPageDailyStat" ADD CONSTRAINT "EventPageDailyStat_sponsor_section_views_non_negative"
  CHECK ("sponsorSectionViews" >= 0) NOT VALID;
ALTER TABLE "EventPageDailyStat" VALIDATE CONSTRAINT "EventPageDailyStat_sponsor_section_views_non_negative";

-- AddForeignKey
ALTER TABLE "EventSponsorDailyStat" ADD CONSTRAINT "EventSponsorDailyStat_sponsorId_fkey" FOREIGN KEY ("sponsorId") REFERENCES "EventSponsor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
