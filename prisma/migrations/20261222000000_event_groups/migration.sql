-- Event groups (docs/EVENT_GROUPS.md): a set of one-off events with one shared
-- registration. Additive only: every existing event keeps eventGroupId and
-- groupRole NULL and behaves exactly as before. New enum values: none in
-- existing types; two new types.
--
-- Locks: CREATE TYPE/TABLE take no lock on existing tables. ALTER TABLE
-- "Event" ADD COLUMN (nullable, no default) takes a brief ACCESS EXCLUSIVE
-- lock without a rewrite. The CHECK constraint and foreign key are added
-- NOT VALID and then validated, so the long scan runs under SHARE UPDATE
-- EXCLUSIVE and does not block reads or writes. CREATE INDEX on "Event" takes
-- SHARE (blocks writes for the build; the column is all NULL, so it is quick).

-- CreateEnum
CREATE TYPE "EventGroupRole" AS ENUM ('MAIN_ENTRY', 'ACTIVITY');

-- CreateEnum
CREATE TYPE "GroupQuestionScope" AS ENUM ('BOOKING', 'PERSON');

-- AlterTable
ALTER TABLE "Event" ADD COLUMN     "eventGroupId" TEXT,
ADD COLUMN     "groupRole" "EventGroupRole";

-- CreateTable
CREATE TABLE "EventGroup" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "coverImageUrl" TEXT,
    "startDateTime" TIMESTAMP(3) NOT NULL,
    "endDateTime" TIMESTAMP(3) NOT NULL,
    "timezone" TEXT NOT NULL,
    "location" TEXT NOT NULL DEFAULT '',
    "mapLinkUrl" TEXT,
    "isPublished" BOOLEAN NOT NULL DEFAULT false,
    "maxPeoplePerBooking" INTEGER NOT NULL DEFAULT 1,
    "collectMinorDetails" BOOLEAN NOT NULL DEFAULT false,
    "minorAgeLimit" INTEGER NOT NULL DEFAULT 18,
    "activitiesNeedMainEntry" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EventGroup_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EventGroup_max_people_range" CHECK ("maxPeoplePerBooking" BETWEEN 1 AND 20),
    CONSTRAINT "EventGroup_minor_age_range" CHECK ("minorAgeLimit" BETWEEN 1 AND 25),
    CONSTRAINT "EventGroup_valid_time_range" CHECK ("endDateTime" > "startDateTime")
);

-- CreateTable
CREATE TABLE "EventGroupField" (
    "id" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "type" "RegistrationFieldType" NOT NULL,
    "required" BOOLEAN NOT NULL DEFAULT false,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "options" JSONB,
    "helpText" TEXT NOT NULL DEFAULT '',
    "placeholder" TEXT NOT NULL DEFAULT '',
    "settings" JSONB,
    "askPer" "GroupQuestionScope" NOT NULL DEFAULT 'PERSON',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EventGroupField_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Event_eventGroupId_idx" ON "Event"("eventGroupId");

-- CreateIndex
CREATE INDEX "EventGroup_organisationId_startDateTime_idx" ON "EventGroup"("organisationId", "startDateTime");

-- CreateIndex
CREATE UNIQUE INDEX "EventGroup_organisationId_slug_key" ON "EventGroup"("organisationId", "slug");

-- CreateIndex
CREATE INDEX "EventGroupField_groupId_sortOrder_idx" ON "EventGroupField"("groupId", "sortOrder");

-- CreateIndex
CREATE UNIQUE INDEX "EventGroupField_groupId_key_key" ON "EventGroupField"("groupId", "key");

-- AddForeignKey
ALTER TABLE "EventGroup" ADD CONSTRAINT "EventGroup_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventGroupField" ADD CONSTRAINT "EventGroupField_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "EventGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey (NOT VALID, then validated without blocking writes)
ALTER TABLE "Event" ADD CONSTRAINT "Event_eventGroupId_fkey" FOREIGN KEY ("eventGroupId") REFERENCES "EventGroup"("id") ON DELETE NO ACTION ON UPDATE CASCADE NOT VALID;
ALTER TABLE "Event" VALIDATE CONSTRAINT "Event_eventGroupId_fkey";

-- A grouped event always has a role, and an ungrouped one never does.
ALTER TABLE "Event" ADD CONSTRAINT "Event_group_role_pair" CHECK (("eventGroupId" IS NULL) = ("groupRole" IS NULL)) NOT VALID;
ALTER TABLE "Event" VALIDATE CONSTRAINT "Event_group_role_pair";
