-- Calendar feeds and "Add to calendar" (docs/FEATURES.md, "Calendar feeds";
-- roadmap 3.2). Additive only: one column on "Event", one new table and one
-- trigger. No enum values, no backfill, nothing dropped.
--
-- Locks (Prisma applies this file as one transaction, so each lock is held
-- until it commits; everything here is catalogue work and the wait is
-- sub-second):
--   * ADD COLUMN with a constant default takes ACCESS EXCLUSIVE on "Event"
--     but does not rewrite the table (PostgreSQL 11+ keeps the default in the
--     catalogue). Event reads and writes wait for the commit.
--   * CREATE TABLE and its indexes touch no existing table. The foreign key
--     to "User" takes SHARE ROW EXCLUSIVE on "User" (validation scans the new,
--     empty table only), so sign-ups and profile edits wait briefly.
--   * CREATE TRIGGER takes SHARE ROW EXCLUSIVE on "Event", already held above.
-- Run it outside doors-open hours anyway, like every migration that touches
-- "Event".
--
-- The previous release never reads the column or the table, so it keeps
-- working while both releases run. The trigger is harmless to it: it only
-- changes "calendarSequence" on its own updates. Rolling back needs only the
-- release, not the schema.

-- AlterTable
ALTER TABLE "Event" ADD COLUMN "calendarSequence" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "PersonalCalendarFeed" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),

    CONSTRAINT "PersonalCalendarFeed_pkey" PRIMARY KEY ("id"),
    -- Only a SHA-256 digest is ever stored, never the link's token itself.
    CONSTRAINT "PersonalCalendarFeed_token_hash_shape" CHECK ("tokenHash" ~ '^[0-9a-f]{64}$')
);

-- CreateIndex
CREATE UNIQUE INDEX "PersonalCalendarFeed_userId_key" ON "PersonalCalendarFeed"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "PersonalCalendarFeed_tokenHash_key" ON "PersonalCalendarFeed"("tokenHash");

-- AddForeignKey
ALTER TABLE "PersonalCalendarFeed" ADD CONSTRAINT "PersonalCalendarFeed_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The iCalendar SEQUENCE of an event. Every path that changes an event (the
-- dashboard form, publishing, the mobile and machine APIs, event groups)
-- goes through this trigger, so none of them can forget it. It adds 1 when
-- the time, the place or the status really changes (IS DISTINCT FROM, so a
-- form saved without changes keeps the number) and leaves every other edit
-- alone. Simple arithmetic on the row being written: it reads no other row
-- and takes no other lock. An application write to the column itself is
-- overridden, so the number only ever goes up by one per change.
CREATE OR REPLACE FUNCTION "bump_event_calendar_sequence"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD."startDateTime" IS DISTINCT FROM NEW."startDateTime"
    OR OLD."endDateTime" IS DISTINCT FROM NEW."endDateTime"
    OR OLD."location" IS DISTINCT FROM NEW."location"
    OR OLD."isOnline" IS DISTINCT FROM NEW."isOnline"
    OR OLD."status" IS DISTINCT FROM NEW."status" THEN
    NEW."calendarSequence" := OLD."calendarSequence" + 1;
  ELSE
    NEW."calendarSequence" := OLD."calendarSequence";
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "Event_calendar_sequence"
BEFORE UPDATE ON "Event"
FOR EACH ROW
EXECUTE FUNCTION "bump_event_calendar_sequence"();
