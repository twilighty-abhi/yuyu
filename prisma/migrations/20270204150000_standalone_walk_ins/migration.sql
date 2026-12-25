-- On-the-spot registration for individual events outside an event group
-- (docs/FEATURES.md, "On-the-spot registration"; roadmap 5.1). Additive:
-- one new table, one new RSVP column with a constant default, one relaxed
-- CHECK, and no enum value.
--
-- Locks: Prisma applies this file in one transaction.
-- - The UPDATE of "Event" touches only events outside a group that still
--   carry walk-in settings from a group they left. Until now those settings
--   were ignored outside a group; from now on they would apply, so they go
--   back to the defaults and such an event keeps behaving exactly as before.
--   Row locks on those rows only.
-- - ADD COLUMN on "RSVP" (NOT NULL with a constant default, stored without a
--   rewrite on PostgreSQL 11+) and the CHECK changes take ACCESS EXCLUSIVE on
--   "RSVP", held until commit. The new CHECKs are added NOT VALID and are not
--   validated here, so nothing scans "RSVP" under that lock: every existing
--   row already satisfies them (RSVP_walk_in_shape is implied by the
--   RSVP_walk_in_needs_pass rule it replaces, and registeredAtDoor is false
--   on every existing row). New and updated rows are checked at once.
-- - The new table's foreign key takes a brief SHARE ROW EXCLUSIVE lock on
--   "Event" for the catalogue change.

-- Walk-in settings left behind by a group are reset (see above).
UPDATE "Event"
SET "entryMode" = 'REGISTRATION_ONLY',
    "walkInPlaces" = NULL,
    "stationCanAdmitWalkIns" = false,
    "stationCanOverrideCapacity" = false
WHERE "eventGroupId" IS NULL
  AND ("entryMode" <> 'REGISTRATION_ONLY' OR "walkInPlaces" IS NOT NULL OR "stationCanAdmitWalkIns" OR "stationCanOverrideCapacity");

-- AlterTable
ALTER TABLE "RSVP" ADD COLUMN     "registeredAtDoor" BOOLEAN NOT NULL DEFAULT false;

-- A walk-in is a pass registration (event groups) or, outside a group, a
-- registration on an event (never a series date), never crew and never a
-- child a parent registered.
ALTER TABLE "RSVP" DROP CONSTRAINT "RSVP_walk_in_needs_pass";
ALTER TABLE "RSVP" ADD CONSTRAINT "RSVP_walk_in_shape"
  CHECK (NOT "isWalkIn" OR "passId" IS NOT NULL OR ("eventId" IS NOT NULL AND NOT "isCrew" AND "guardianRsvpId" IS NULL)) NOT VALID;

-- Registered through the door registration link: always a walk-in, never a pass.
ALTER TABLE "RSVP" ADD CONSTRAINT "RSVP_door_registration_shape"
  CHECK (NOT "registeredAtDoor" OR ("isWalkIn" AND "passId" IS NULL)) NOT VALID;

-- CreateTable
CREATE TABLE "EventDoorRegistration" (
    "eventId" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "opensMinutesBefore" INTEGER NOT NULL DEFAULT 60,
    "keyCreatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EventDoorRegistration_pkey" PRIMARY KEY ("eventId"),
    CONSTRAINT "EventDoorRegistration_key_hash_shape" CHECK ("keyHash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "EventDoorRegistration_opens_range" CHECK ("opensMinutesBefore" BETWEEN 0 AND 1440)
);

-- CreateIndex
CREATE UNIQUE INDEX "EventDoorRegistration_keyHash_key" ON "EventDoorRegistration"("keyHash");

-- AddForeignKey
ALTER TABLE "EventDoorRegistration" ADD CONSTRAINT "EventDoorRegistration_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;
