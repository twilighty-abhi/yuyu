-- Volunteer shifts (docs/VOLUNTEER_SHIFTS.md, roadmap item 6.1). Additive
-- only: one new enum type, one new value on "EventPermission", one boolean
-- with a constant default on "Event", two new tables and one unique index on
-- "EventCrewMember". Nothing changes for an event until an organiser adds a
-- shift.
--
-- Rollback: the previous release cannot read an "EventCollaborator" row whose
-- permissions include MANAGE_VOLUNTEERS (docs/PRODUCTION_RELEASE.md, rollback
-- notes). The new tables and column are ignored by the previous release.
--
-- The new MANAGE_VOLUNTEERS enum value is not used by this migration, so
-- adding it inside Prisma's migration transaction is allowed (PostgreSQL 12+).
--
-- Locks: Prisma applies this file in one transaction.
-- - ALTER TYPE ... ADD VALUE takes a brief lock on the type only.
-- - ADD COLUMN on "Event" with a constant default is a catalogue-only change
--   (no rewrite) but takes ACCESS EXCLUSIVE on "Event" until commit: event
--   reads wait for the rest of this short transaction.
-- - CREATE UNIQUE INDEX on "EventCrewMember" takes SHARE (writes to the crew
--   list wait while it builds; the table holds at most 500 rows per event).
-- - The new tables are empty; their foreign keys take SHARE ROW EXCLUSIVE on
--   "Event" and "EventCrewMember" briefly.
-- Run it outside doors-open hours like any migration that touches "Event".

-- CreateEnum
CREATE TYPE "CrewShiftAssignmentStatus" AS ENUM ('ASSIGNED', 'SIGNED_UP', 'CANCELLED');

-- AlterEnum
ALTER TYPE "EventPermission" ADD VALUE 'MANAGE_VOLUNTEERS';

-- AlterTable
ALTER TABLE "Event" ADD COLUMN     "crewShiftSignupEnabled" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "CrewShift" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT '',
    "place" TEXT NOT NULL DEFAULT '',
    "description" TEXT NOT NULL DEFAULT '',
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "peopleNeeded" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CrewShift_pkey" PRIMARY KEY ("id"),
    -- A shift ends after it starts and lasts at most 24 hours.
    CONSTRAINT "CrewShift_times" CHECK ("endsAt" > "startsAt" AND "endsAt" <= "startsAt" + INTERVAL '24 hours'),
    CONSTRAINT "CrewShift_people_needed" CHECK ("peopleNeeded" BETWEEN 1 AND 500)
);

-- CreateTable
CREATE TABLE "CrewShiftAssignment" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "crewMemberId" TEXT NOT NULL,
    "status" "CrewShiftAssignmentStatus" NOT NULL DEFAULT 'ASSIGNED',
    "checkedInAt" TIMESTAMP(3),
    "checkedOutAt" TIMESTAMP(3),
    "hoursOverrideMinutes" INTEGER,
    "removedByOrganiserAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CrewShiftAssignment_pkey" PRIMARY KEY ("id"),
    -- A check-out needs a check-in and is never before it. The explicit IS
    -- NULL tests matter: a CHECK that evaluates to NULL passes.
    CONSTRAINT "CrewShiftAssignment_check_out" CHECK (
      "checkedOutAt" IS NULL OR ("checkedInAt" IS NOT NULL AND "checkedOutAt" >= "checkedInAt")
    ),
    CONSTRAINT "CrewShiftAssignment_hours_override" CHECK (
      "hoursOverrideMinutes" IS NULL OR "hoursOverrideMinutes" BETWEEN 0 AND 1440
    ),
    -- Only a cancelled assignment can record that an organiser removed it.
    CONSTRAINT "CrewShiftAssignment_removed" CHECK (
      "removedByOrganiserAt" IS NULL OR "status" = 'CANCELLED'
    )
);

-- CreateIndex
CREATE INDEX "CrewShift_eventId_startsAt_idx" ON "CrewShift"("eventId", "startsAt");

-- CreateIndex
CREATE UNIQUE INDEX "CrewShift_id_eventId_key" ON "CrewShift"("id", "eventId");

-- CreateIndex
CREATE INDEX "CrewShiftAssignment_crewMemberId_idx" ON "CrewShiftAssignment"("crewMemberId");

-- CreateIndex
CREATE INDEX "CrewShiftAssignment_eventId_idx" ON "CrewShiftAssignment"("eventId");

-- CreateIndex
CREATE UNIQUE INDEX "CrewShiftAssignment_shiftId_crewMemberId_key" ON "CrewShiftAssignment"("shiftId", "crewMemberId");

-- The composite foreign keys below need a unique target on (id, eventId).
-- CreateIndex
CREATE UNIQUE INDEX "EventCrewMember_id_eventId_key" ON "EventCrewMember"("id", "eventId");

-- AddForeignKey
ALTER TABLE "CrewShift" ADD CONSTRAINT "CrewShift_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Both keys carry "eventId": a shift and a crew member of different events
-- can never be paired, whatever the application does.
-- AddForeignKey
ALTER TABLE "CrewShiftAssignment" ADD CONSTRAINT "CrewShiftAssignment_shiftId_eventId_fkey" FOREIGN KEY ("shiftId", "eventId") REFERENCES "CrewShift"("id", "eventId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrewShiftAssignment" ADD CONSTRAINT "CrewShiftAssignment_crewMemberId_eventId_fkey" FOREIGN KEY ("crewMemberId", "eventId") REFERENCES "EventCrewMember"("id", "eventId") ON DELETE CASCADE ON UPDATE CASCADE;
