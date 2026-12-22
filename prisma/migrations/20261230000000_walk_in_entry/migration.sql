-- Walk-in entry for events in an event group (docs/EVENT_GROUPS.md,
-- "Walk-in entry"). Additive only: every existing event keeps entryMode
-- REGISTRATION_ONLY, so nobody is ever added by a scan, and every existing
-- registration keeps isWalkIn false. No existing row changes.
--
-- Locks: Prisma applies this file in one transaction. ADD COLUMN on "Event"
-- and "RSVP" (NOT NULL with a constant default, or nullable; PostgreSQL 11+
-- stores both without a rewrite) takes ACCESS EXCLUSIVE on each, held until
-- commit through the CHECK validations: one scan of "Event" and one of
-- "RSVP". Reads and writes of those tables, including registration and
-- check-in, wait for it. The new enum type locks nothing existing.

-- CreateEnum
CREATE TYPE "EventEntryMode" AS ENUM ('REGISTRATION_ONLY', 'WALK_IN', 'BOTH');

-- AlterTable
ALTER TABLE "Event" ADD COLUMN     "entryMode" "EventEntryMode" NOT NULL DEFAULT 'REGISTRATION_ONLY',
ADD COLUMN     "stationCanAdmitWalkIns" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "stationCanOverrideCapacity" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "walkInPlaces" INTEGER;

-- AlterTable
ALTER TABLE "RSVP" ADD COLUMN     "isWalkIn" BOOLEAN NOT NULL DEFAULT false;

-- Places held back for the door: a positive count, and only in BOTH mode.
-- NOT VALID then VALIDATE mirrors earlier migrations; inside this one
-- transaction it gives no lock benefit (the columns are new).
ALTER TABLE "Event" ADD CONSTRAINT "Event_walk_in_places_range"
  CHECK ("walkInPlaces" IS NULL OR "walkInPlaces" BETWEEN 1 AND 1000000) NOT VALID;
ALTER TABLE "Event" VALIDATE CONSTRAINT "Event_walk_in_places_range";
ALTER TABLE "Event" ADD CONSTRAINT "Event_walk_in_places_mode"
  CHECK ("walkInPlaces" IS NULL OR "entryMode" = 'BOTH') NOT VALID;
ALTER TABLE "Event" VALIDATE CONSTRAINT "Event_walk_in_places_mode";

-- A walk-in is always a pass registration, so it also keeps the existing
-- RSVP_pass_attendee_key and RSVP_crew_without_pass rules (never crew).
ALTER TABLE "RSVP" ADD CONSTRAINT "RSVP_walk_in_needs_pass"
  CHECK (NOT "isWalkIn" OR "passId" IS NOT NULL) NOT VALID;
ALTER TABLE "RSVP" VALIDATE CONSTRAINT "RSVP_walk_in_needs_pass";
