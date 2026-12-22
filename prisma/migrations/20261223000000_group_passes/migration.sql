-- Event-group passes (docs/EVENT_GROUPS.md): bookings, one pass per person,
-- answers to group questions, and RSVP.passId. Additive only: every existing
-- RSVP keeps passId NULL and behaves exactly as before.
--
-- Locks: Prisma applies this file in one transaction. ADD COLUMN on "RSVP"
-- and "EventGroup" (nullable, no default, no rewrite) takes ACCESS EXCLUSIVE,
-- held until commit through the "RSVP" index builds and the CHECK
-- validations. The new column is all NULL, so they finish quickly, but reads
-- and writes on "RSVP" wait for the whole migration. New tables lock nothing
-- existing.

-- AlterTable
ALTER TABLE "EventGroup" ADD COLUMN     "accentColor" TEXT;

-- AlterTable
ALTER TABLE "RSVP" ADD COLUMN     "passId" TEXT;

-- CreateTable
CREATE TABLE "PassBooking" (
    "id" TEXT NOT NULL,
    "eventGroupId" TEXT NOT NULL,
    "contactName" TEXT NOT NULL,
    "contactEmail" TEXT NOT NULL,
    "userId" TEXT,
    "manageTokenHash" TEXT NOT NULL,
    "guardianConsentAt" TIMESTAMP(3),
    "consentTextVersion" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PassBooking_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Pass" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "eventGroupId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "isMinor" BOOLEAN NOT NULL DEFAULT false,
    "guardianName" TEXT,
    "guardianPhone" TEXT,
    "scanCode" TEXT NOT NULL,
    "viewToken" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Pass_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PassAnswer" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "passId" TEXT,
    "fieldId" TEXT NOT NULL,
    "valueText" TEXT,
    "valueBool" BOOLEAN,
    "valueNumber" DOUBLE PRECISION,
    "valueDate" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PassAnswer_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PassBooking_manageTokenHash_key" ON "PassBooking"("manageTokenHash");

-- CreateIndex
CREATE INDEX "PassBooking_userId_idx" ON "PassBooking"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "PassBooking_eventGroupId_contactEmail_key" ON "PassBooking"("eventGroupId", "contactEmail");

-- CreateIndex
CREATE UNIQUE INDEX "Pass_scanCode_key" ON "Pass"("scanCode");

-- CreateIndex
CREATE UNIQUE INDEX "Pass_viewToken_key" ON "Pass"("viewToken");

-- CreateIndex
CREATE INDEX "Pass_bookingId_sortOrder_idx" ON "Pass"("bookingId", "sortOrder");

-- CreateIndex
CREATE INDEX "Pass_eventGroupId_idx" ON "Pass"("eventGroupId");

-- CreateIndex
CREATE INDEX "PassAnswer_bookingId_idx" ON "PassAnswer"("bookingId");

-- CreateIndex
CREATE INDEX "PassAnswer_passId_idx" ON "PassAnswer"("passId");

-- CreateIndex
CREATE INDEX "PassAnswer_fieldId_idx" ON "PassAnswer"("fieldId");

-- CreateIndex
CREATE INDEX "RSVP_passId_idx" ON "RSVP"("passId");

-- CreateIndex
CREATE UNIQUE INDEX "RSVP_eventId_passId_key" ON "RSVP"("eventId", "passId");

-- AddForeignKey
ALTER TABLE "PassBooking" ADD CONSTRAINT "PassBooking_eventGroupId_fkey" FOREIGN KEY ("eventGroupId") REFERENCES "EventGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PassBooking" ADD CONSTRAINT "PassBooking_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Pass" ADD CONSTRAINT "Pass_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "PassBooking"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Pass" ADD CONSTRAINT "Pass_eventGroupId_fkey" FOREIGN KEY ("eventGroupId") REFERENCES "EventGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PassAnswer" ADD CONSTRAINT "PassAnswer_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "PassBooking"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PassAnswer" ADD CONSTRAINT "PassAnswer_passId_fkey" FOREIGN KEY ("passId") REFERENCES "Pass"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PassAnswer" ADD CONSTRAINT "PassAnswer_fieldId_fkey" FOREIGN KEY ("fieldId") REFERENCES "EventGroupField"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RSVP" ADD CONSTRAINT "RSVP_passId_fkey" FOREIGN KEY ("passId") REFERENCES "Pass"("id") ON DELETE NO ACTION ON UPDATE CASCADE;


-- A pass registration's dedupe key is always its own pass, so people in one
-- booking can share the contact's email without weakening `guest:<email>`.
ALTER TABLE "RSVP" ADD CONSTRAINT "RSVP_pass_attendee_key" CHECK ("passId" IS NULL OR "attendeeKey" = 'pass:' || "passId");

-- Crew tickets never belong to a pass.
ALTER TABLE "RSVP" ADD CONSTRAINT "RSVP_crew_without_pass" CHECK (NOT ("isCrew" AND "passId" IS NOT NULL));

ALTER TABLE "EventGroup" ADD CONSTRAINT "EventGroup_accent_color_hex" CHECK ("accentColor" IS NULL OR "accentColor" ~ '^#[0-9a-f]{6}$');
