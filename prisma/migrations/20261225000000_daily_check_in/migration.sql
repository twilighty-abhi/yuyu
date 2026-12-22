-- Per-day entry check-in for multi-day events (docs/DAILY_CHECK_IN.md).
-- Additive only: every existing event keeps dailyCheckIn false and checks in
-- exactly as before; existing check-in history keeps day NULL (whole event).
-- No existing check-in is copied: day rows are created only when an organiser
-- turns the setting on (lib/core/checkInDays.ts).
--
-- Locks: Prisma applies this file in one transaction. ADD COLUMN on "Event",
-- "CheckInEvent" and "CheckInList" (nullable, or NOT NULL with a constant
-- default, which PostgreSQL 11+ stores without a rewrite) takes ACCESS
-- EXCLUSIVE on each, held until commit through the CHECK validation. Nothing
-- is rewritten, so the migration is quick, but reads and writes on those
-- tables wait for it. The new table locks nothing existing.

-- AlterTable
ALTER TABLE "CheckInEvent" ADD COLUMN     "day" DATE;

-- AlterTable
ALTER TABLE "CheckInList" ADD COLUMN     "eventDay" DATE;

-- AlterTable
ALTER TABLE "Event" ADD COLUMN     "checkInDayStartMinute" INTEGER NOT NULL DEFAULT 240,
ADD COLUMN     "dailyCheckIn" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "RsvpDayCheckIn" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "rsvpId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "checkedInAt" TIMESTAMP(3) NOT NULL,
    "actorUserId" TEXT,
    "source" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RsvpDayCheckIn_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RsvpDayCheckIn_eventId_day_checkedInAt_id_idx" ON "RsvpDayCheckIn"("eventId", "day", "checkedInAt", "id");

-- CreateIndex
CREATE INDEX "RsvpDayCheckIn_actorUserId_idx" ON "RsvpDayCheckIn"("actorUserId");

-- CreateIndex
CREATE UNIQUE INDEX "RsvpDayCheckIn_rsvpId_day_key" ON "RsvpDayCheckIn"("rsvpId", "day");

-- AddForeignKey
ALTER TABLE "RsvpDayCheckIn" ADD CONSTRAINT "RsvpDayCheckIn_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RsvpDayCheckIn" ADD CONSTRAINT "RsvpDayCheckIn_rsvpId_fkey" FOREIGN KEY ("rsvpId") REFERENCES "RSVP"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RsvpDayCheckIn" ADD CONSTRAINT "RsvpDayCheckIn_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- "New day starts at" runs from 00:00 to 12:00 local time. NOT VALID then
-- VALIDATE only mirrors earlier migrations: in this one transaction, after
-- ADD COLUMN already holds ACCESS EXCLUSIVE on "Event", it gives no lock
-- benefit (the column is new, so the scan is trivial either way).
ALTER TABLE "Event" ADD CONSTRAINT "Event_check_in_day_start_range" CHECK ("checkInDayStartMinute" BETWEEN 0 AND 720) NOT VALID;
ALTER TABLE "Event" VALIDATE CONSTRAINT "Event_check_in_day_start_range";

-- The same sources as CheckInEvent_known_source, plus the copy made when the
-- setting is turned on during an event.
ALTER TABLE "RsvpDayCheckIn" ADD CONSTRAINT "RsvpDayCheckIn_known_source"
  CHECK ("source" IN ('online', 'offline-sync', 'venue-station', 'mobile-scan', 'mobile-manual', 'enable-backfill'));
