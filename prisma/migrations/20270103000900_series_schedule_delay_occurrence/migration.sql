-- Series running-order delays apply to one occurrence
-- (content/help/events/recurring-series.mdx). A live delay set during one
-- date of a recurring series used to shift that item on every date of the
-- series. The delay now records the occurrence it was set for, and other
-- occurrences show their planned times.
--
-- Additive. An existing non-zero delay is attached to its series' current or
-- next occurrence (the one a delay set now would apply to), so a delay on a
-- series running during the upgrade keeps showing there; on a series with no
-- upcoming occurrence it stays unattached and stops showing.
--
-- Locks: ADD COLUMN of a nullable column without a default is a catalogue
-- change in PostgreSQL 11+. The backfill UPDATE touches only rows with a
-- non-zero delay (a running order is a handful of rows per series). Both hold
-- ROW EXCLUSIVE / ACCESS EXCLUSIVE on "EventScheduleItem" until commit, which
-- is not a registration or check-in table. No foreign key, so
-- "EventInstance" is only read; a deleted occurrence simply matches no item.

-- AlterTable
ALTER TABLE "EventScheduleItem" ADD COLUMN "delayInstanceId" TEXT;

-- Backfill: keep live delays on the occurrence in progress or next.
UPDATE "EventScheduleItem" AS item
SET "delayInstanceId" = (
  SELECT occurrence."id"
  FROM "EventInstance" AS occurrence
  WHERE occurrence."eventSeriesId" = item."eventSeriesId" AND occurrence."endDateTime" > now()
  ORDER BY occurrence."startDateTime" ASC, occurrence."id" ASC
  LIMIT 1
)
WHERE item."delayMinutes" <> 0;
