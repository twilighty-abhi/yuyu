-- Parents registering their own children in one form (docs/FEATURES.md,
-- "Registering children"; docs/EVENT_GROUPS.md, "Registering children").
-- Additive only: every existing event and group keeps allowChildren false,
-- so nothing changes until an organiser turns it on; every existing pass
-- keeps a null age and isChild false, and every existing registration a
-- null guardianRsvpId and no guardian details.
-- EventGroup.maxPeoplePerBooking ("Me and others") stays as a legacy column.
--
-- Locks: Prisma applies this file in one transaction. ADD COLUMN on "Event",
-- "EventGroup", "Pass" and "RSVP" (NOT NULL with a constant default, or
-- nullable; PostgreSQL 11+ stores both without a rewrite) takes ACCESS
-- EXCLUSIVE on each, held until commit. The CHECK validations scan "Event",
-- "EventGroup", "Pass" and "RSVP" once each, and the new RSVP index is built
-- with one scan of "RSVP" (the foreign key's ON DELETE SET NULL needs it, so
-- deleting a registration never scans the table). Registration and check-in
-- wait for the migration; run it in a quiet window on large instances.

-- AlterTable
ALTER TABLE "Event" ADD COLUMN     "allowChildren" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "maxChildrenPerRegistration" INTEGER NOT NULL DEFAULT 3;

-- AlterTable
ALTER TABLE "EventGroup" ADD COLUMN     "allowChildren" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "maxChildrenPerRegistration" INTEGER NOT NULL DEFAULT 3;

-- AlterTable
ALTER TABLE "Pass" ADD COLUMN     "age" INTEGER,
ADD COLUMN     "isChild" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "RSVP" ADD COLUMN     "guardianConsentAt" TIMESTAMP(3),
ADD COLUMN     "guardianConsentVersion" TEXT,
ADD COLUMN     "guardianEmail" TEXT,
ADD COLUMN     "guardianName" TEXT,
ADD COLUMN     "guardianRsvpId" TEXT;

-- CreateIndex
CREATE INDEX "RSVP_guardianRsvpId_idx" ON "RSVP"("guardianRsvpId");

-- AddForeignKey
ALTER TABLE "RSVP" ADD CONSTRAINT "RSVP_guardianRsvpId_fkey" FOREIGN KEY ("guardianRsvpId") REFERENCES "RSVP"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Children per registration: 1..10 on events and groups.
ALTER TABLE "Event" ADD CONSTRAINT "Event_max_children_range"
  CHECK ("maxChildrenPerRegistration" BETWEEN 1 AND 10) NOT VALID;
ALTER TABLE "Event" VALIDATE CONSTRAINT "Event_max_children_range";
ALTER TABLE "EventGroup" ADD CONSTRAINT "EventGroup_max_children_range"
  CHECK ("maxChildrenPerRegistration" BETWEEN 1 AND 10) NOT VALID;
ALTER TABLE "EventGroup" VALIDATE CONSTRAINT "EventGroup_max_children_range";

-- A child's age is under the largest minor age limit (25).
ALTER TABLE "Pass" ADD CONSTRAINT "Pass_age_range"
  CHECK ("age" IS NULL OR "age" BETWEEN 0 AND 24) NOT VALID;
ALTER TABLE "Pass" VALIDATE CONSTRAINT "Pass_age_range";

-- Only a child registration (attendeeKey child:<parentRsvpId>:<n>) points
-- at a parent's registration, and never at itself.
ALTER TABLE "RSVP" ADD CONSTRAINT "RSVP_guardian_child_key"
  CHECK ("guardianRsvpId" IS NULL OR ("attendeeKey" LIKE 'child:%' AND "guardianRsvpId" <> "id")) NOT VALID;
ALTER TABLE "RSVP" VALIDATE CONSTRAINT "RSVP_guardian_child_key";

-- A child registration always keeps its parent's name and email (the link
-- survives even if the parent's row is removed) and the consent record.
ALTER TABLE "RSVP" ADD CONSTRAINT "RSVP_child_guardian_recorded"
  CHECK ("attendeeKey" NOT LIKE 'child:%' OR ("guardianEmail" IS NOT NULL AND "guardianConsentAt" IS NOT NULL AND "guardianConsentVersion" IS NOT NULL)) NOT VALID;
ALTER TABLE "RSVP" VALIDATE CONSTRAINT "RSVP_child_guardian_recorded";
