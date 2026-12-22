-- Series running-order delays apply to one occurrence
-- (content/help/events/recurring-series.mdx). A live delay
-- set during one date of a recurring series used to shift that item on every
-- date of the series. The delay now records the occurrence it was set for,
-- and other occurrences show their planned times.
--
-- Additive only. Existing delays keep their value with no occurrence
-- (NULL), which no occurrence matches, so they stop showing: they were
-- set for a date that has in all likelihood passed. No row is rewritten.
--
-- Locks: ADD COLUMN of a nullable column without a default is a catalogue
-- change in PostgreSQL 11+: ACCESS EXCLUSIVE on "EventScheduleItem" for a
-- moment, no table scan or rewrite. No foreign key, so "EventInstance" is not
-- locked; a deleted occurrence simply matches no item.

-- AlterTable
ALTER TABLE "EventScheduleItem" ADD COLUMN "delayInstanceId" TEXT;
