-- Session check-in (docs/SESSION_CHECK_IN.md; roadmap 4.2), built on custom
-- check-in lists. Additive: two "Event" columns and two "CheckInList"
-- columns with constant defaults, one nullable unique foreign key, one new
-- CHECK, two widened source CHECKs, and the active-name index narrowed to
-- organisers' own lists. No enum value, no new table, no row is changed.
--
-- Locks: Prisma applies this file in one transaction.
-- - ADD COLUMN on "Event" and "CheckInList" (nullable, or NOT NULL with a
--   constant default, stored without a rewrite on PostgreSQL 11+) takes
--   ACCESS EXCLUSIVE on each table until commit; catalogue work only.
-- - The source CHECKs are dropped and added again NOT VALID with one more
--   allowed value ('venue-station'), and the new station CHECK is added NOT
--   VALID, so nothing scans "CheckInListRecord", "CheckInListEvent" or
--   "CheckInList" under that lock. Every existing row already satisfies them
--   (no row uses the new value, and "stationEnabled" is false everywhere).
--   New and updated rows are checked at once.
-- - Replacing "CheckInList_eventId_active_name_key" and creating
--   "CheckInList_sessionId_key" build two indexes on "CheckInList", which
--   holds at most 30 open lists per event; the scan is short. Both happen in
--   this transaction, so no moment is left without the name rule.
-- - The new foreign key takes SHARE ROW EXCLUSIVE on "EventSession" and
--   "CheckInList" and checks "CheckInList" rows, whose "sessionId" is NULL.
--
-- The previous release never reads the new columns and never writes the new
-- source value, so it keeps working while both releases run. It would show
-- session lists as ordinary lists (with their session's title) if it served
-- the check-in desk after session check-in was turned on; see the rollback
-- notes in docs/PRODUCTION_RELEASE.md.

-- AlterTable
ALTER TABLE "Event" ADD COLUMN     "sessionCheckIn" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "stationSessionCheckIn" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "CheckInList" ADD COLUMN     "sessionId" TEXT,
ADD COLUMN     "stationEnabled" BOOLEAN NOT NULL DEFAULT false;

-- A session list is never a door-station list of its own: session lists
-- follow "Event"."stationSessionCheckIn".
ALTER TABLE "CheckInList" ADD CONSTRAINT "CheckInList_station_custom_only"
  CHECK (NOT "stationEnabled" OR "sessionId" IS NULL) NOT VALID;

-- The PIN door station records list check-ins as 'venue-station', like entry.
ALTER TABLE "CheckInListRecord" DROP CONSTRAINT "CheckInListRecord_known_source";
ALTER TABLE "CheckInListRecord" ADD CONSTRAINT "CheckInListRecord_known_source"
  CHECK ("source" IN ('online', 'mobile-scan', 'mobile-manual', 'venue-station')) NOT VALID;
ALTER TABLE "CheckInListEvent" DROP CONSTRAINT "CheckInListEvent_known_source";
ALTER TABLE "CheckInListEvent" ADD CONSTRAINT "CheckInListEvent_known_source"
  CHECK ("source" IN ('online', 'mobile-scan', 'mobile-manual', 'venue-station')) NOT VALID;

-- Session lists take their session's title, which may repeat ("Lunch" on
-- two days), so the active-name rule covers organisers' own lists only.
DROP INDEX "CheckInList_eventId_active_name_key";
CREATE UNIQUE INDEX "CheckInList_eventId_active_name_key" ON "CheckInList"("eventId", lower("name")) WHERE NOT "archived" AND "sessionId" IS NULL;

-- CreateIndex
CREATE UNIQUE INDEX "CheckInList_sessionId_key" ON "CheckInList"("sessionId");

-- AddForeignKey
ALTER TABLE "CheckInList" ADD CONSTRAINT "CheckInList_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "EventSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
