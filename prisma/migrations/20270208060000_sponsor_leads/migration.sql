-- Sponsor portal, part 3: attendee-initiated lead capture (roadmap 6.2;
-- docs/SPONSOR_PORTAL.md, "Leads"). Additive only: every existing sponsor
-- gets a null boothCode (lead capture off), and the new SponsorLead table
-- starts empty, so nothing changes until an organiser turns lead capture on
-- for a sponsor and a guest chooses to share.
--
-- Locks: Prisma applies this file in one transaction. ADD COLUMN on
-- "EventSponsor" (nullable, no default) is stored without a table rewrite but
-- takes ACCESS EXCLUSIVE on "EventSponsor" until commit; the unique index and
-- the CHECK validation each scan "EventSponsor" once under that lock (one row
-- per sponsor, a small table). The new table's foreign keys take SHARE ROW
-- EXCLUSIVE on "EventSponsor" and "RSVP" until commit: reads of "RSVP"
-- continue, registration and check-in writes wait for the commit, and there
-- is nothing to validate because "SponsorLead" is empty. No enum values are
-- added.

-- AlterTable
ALTER TABLE "EventSponsor" ADD COLUMN     "boothCode" TEXT;

-- CreateTable
CREATE TABLE "SponsorLead" (
    "id" TEXT NOT NULL,
    "sponsorId" TEXT NOT NULL,
    "rsvpId" TEXT NOT NULL,
    "sharesName" BOOLEAN NOT NULL,
    "sharesEmail" BOOLEAN NOT NULL,
    "consentAt" TIMESTAMP(3) NOT NULL,
    "consentVersion" TEXT NOT NULL,

    CONSTRAINT "SponsorLead_pkey" PRIMARY KEY ("id"),
    -- A lead shares at least one field.
    CONSTRAINT "SponsorLead_shares_something" CHECK ("sharesName" OR "sharesEmail"),
    -- The consent wording version the guest saw (SPONSOR_LEAD_CONSENT_VERSION).
    CONSTRAINT "SponsorLead_consent_version_shape" CHECK (char_length("consentVersion") BETWEEN 1 AND 32)
);

-- CreateIndex
CREATE INDEX "SponsorLead_rsvpId_idx" ON "SponsorLead"("rsvpId");

-- CreateIndex
CREATE INDEX "SponsorLead_sponsorId_consentAt_idx" ON "SponsorLead"("sponsorId", "consentAt");

-- CreateIndex
CREATE UNIQUE INDEX "SponsorLead_sponsorId_rsvpId_key" ON "SponsorLead"("sponsorId", "rsvpId");

-- CreateIndex
CREATE UNIQUE INDEX "EventSponsor_boothCode_key" ON "EventSponsor"("boothCode");

-- A booth code is 128 random bits in base64url (lib/sponsorBoothCode.ts).
ALTER TABLE "EventSponsor" ADD CONSTRAINT "EventSponsor_booth_code_shape"
  CHECK ("boothCode" IS NULL OR "boothCode" ~ '^[A-Za-z0-9_-]{22}$') NOT VALID;
ALTER TABLE "EventSponsor" VALIDATE CONSTRAINT "EventSponsor_booth_code_shape";

-- AddForeignKey
ALTER TABLE "SponsorLead" ADD CONSTRAINT "SponsorLead_sponsorId_fkey" FOREIGN KEY ("sponsorId") REFERENCES "EventSponsor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SponsorLead" ADD CONSTRAINT "SponsorLead_rsvpId_fkey" FOREIGN KEY ("rsvpId") REFERENCES "RSVP"("id") ON DELETE CASCADE ON UPDATE CASCADE;
