-- Sponsor portal, part 2: staff passes (roadmap 6.2; docs/SPONSOR_PORTAL.md,
-- "Staff passes"). Additive only: every existing sponsor keeps
-- staffPassLimit 0 (no staff passes, no portal section) and every existing
-- registration a null sponsorId, so nothing changes until an organiser sets
-- a limit for a sponsor.
--
-- Locks: Prisma applies this file in one transaction. ADD COLUMN on
-- "EventSponsor" (NOT NULL with a constant default) and on "RSVP" (nullable)
-- is stored without a table rewrite but takes ACCESS EXCLUSIVE on each table,
-- held until commit. Every later step therefore runs while reads and writes
-- of both tables are blocked: NOT VALID followed by VALIDATE gives no lighter
-- lock inside this transaction. With every sponsorId null the foreign key
-- validation is one quick scan; the CHECK validations scan "EventSponsor" and
-- "RSVP" once each, and the new RSVP index is built with one scan of "RSVP"
-- (the foreign key's ON DELETE CASCADE needs it, so deleting a sponsor never
-- scans the table). Registration and check-in wait for the migration; run it
-- in a quiet window on large instances. No enum values are added.

-- AlterTable
ALTER TABLE "EventSponsor" ADD COLUMN     "staffPassLimit" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "RSVP" ADD COLUMN     "sponsorId" TEXT;

-- CreateIndex
CREATE INDEX "RSVP_sponsorId_idx" ON "RSVP"("sponsorId");

-- AddForeignKey
ALTER TABLE "RSVP" ADD CONSTRAINT "RSVP_sponsorId_fkey" FOREIGN KEY ("sponsorId") REFERENCES "EventSponsor"("id") ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
ALTER TABLE "RSVP" VALIDATE CONSTRAINT "RSVP_sponsorId_fkey";

-- An organiser sets 0..100 staff passes per sponsor.
ALTER TABLE "EventSponsor" ADD CONSTRAINT "EventSponsor_staff_pass_limit_range"
  CHECK ("staffPassLimit" BETWEEN 0 AND 100) NOT VALID;
ALTER TABLE "EventSponsor" VALIDATE CONSTRAINT "EventSponsor_staff_pass_limit_range";

-- A staff pass is a confirmed one-off event registration of its own: never
-- crew, in a team, a pass, a walk-in or a child. Its key is
-- sponsor:<sponsorId>:<email>, or removed:<id> once anonymised
-- (lib/personalData/anonymise.ts).
ALTER TABLE "RSVP" ADD CONSTRAINT "RSVP_sponsor_staff_shape"
  CHECK (
    "sponsorId" IS NULL OR (
      "eventId" IS NOT NULL
      AND "eventInstanceId" IS NULL
      AND "status" = 'CONFIRMED'
      AND "teamId" IS NULL
      AND NOT "isCrew"
      AND "passId" IS NULL
      AND NOT "isWalkIn"
      AND "guardianRsvpId" IS NULL
      AND ("attendeeKey" LIKE 'sponsor:%' OR "attendeeKey" LIKE 'removed:%')
    )
  ) NOT VALID;
ALTER TABLE "RSVP" VALIDATE CONSTRAINT "RSVP_sponsor_staff_shape";

-- Only a staff pass uses a sponsor: key.
ALTER TABLE "RSVP" ADD CONSTRAINT "RSVP_sponsor_key"
  CHECK ("attendeeKey" NOT LIKE 'sponsor:%' OR "sponsorId" IS NOT NULL) NOT VALID;
ALTER TABLE "RSVP" VALIDATE CONSTRAINT "RSVP_sponsor_key";
