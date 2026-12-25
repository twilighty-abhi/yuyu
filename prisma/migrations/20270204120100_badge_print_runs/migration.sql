-- Bulk badge printing (docs/FEATURES.md, "Bulk badge printing"; roadmap item
-- 5.2, steps 2 to 4): a print run records who printed which registrations'
-- badges and when, for reprints and the "Not printed yet" filter.
-- Two new tables only: no rewrite of an existing table, no enum values and no
-- existing row changes. The foreign keys take a brief SHARE ROW EXCLUSIVE lock
-- on "Event", "User" and "RSVP" for the catalogue change, which does not block
-- reads or writes of those rows. No ticket token is ever stored here.
-- The CHECK constraints are the last line behind the application's own
-- validation (lib/badgePrint.ts): known layouts and sorts, at most 5,000
-- badges a run, and places from 0.

-- CreateTable
CREATE TABLE "BadgePrint" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "printedByUserId" TEXT,
    "badgeCount" INTEGER NOT NULL,
    "layout" TEXT NOT NULL,
    "sort" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BadgePrint_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "BadgePrint_badge_count_range" CHECK ("badgeCount" BETWEEN 1 AND 5000),
    CONSTRAINT "BadgePrint_known_layout" CHECK ("layout" IN ('single', 'a4', 'letter')),
    CONSTRAINT "BadgePrint_known_sort" CHECK ("sort" IN ('firstName', 'lastName', 'team', 'registration'))
);

-- CreateTable
CREATE TABLE "BadgePrintItem" (
    "badgePrintId" TEXT NOT NULL,
    "rsvpId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "BadgePrintItem_pkey" PRIMARY KEY ("badgePrintId","position"),
    CONSTRAINT "BadgePrintItem_position_range" CHECK ("position" BETWEEN 0 AND 4999)
);

-- CreateIndex
CREATE INDEX "BadgePrint_eventId_createdAt_idx" ON "BadgePrint"("eventId", "createdAt");

-- CreateIndex
CREATE INDEX "BadgePrintItem_rsvpId_idx" ON "BadgePrintItem"("rsvpId");

-- CreateIndex
CREATE UNIQUE INDEX "BadgePrintItem_badgePrintId_rsvpId_key" ON "BadgePrintItem"("badgePrintId", "rsvpId");

-- AddForeignKey
ALTER TABLE "BadgePrint" ADD CONSTRAINT "BadgePrint_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BadgePrint" ADD CONSTRAINT "BadgePrint_printedByUserId_fkey" FOREIGN KEY ("printedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BadgePrintItem" ADD CONSTRAINT "BadgePrintItem_badgePrintId_fkey" FOREIGN KEY ("badgePrintId") REFERENCES "BadgePrint"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BadgePrintItem" ADD CONSTRAINT "BadgePrintItem_rsvpId_fkey" FOREIGN KEY ("rsvpId") REFERENCES "RSVP"("id") ON DELETE CASCADE ON UPDATE CASCADE;
