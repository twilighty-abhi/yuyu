-- Follow an organisation (roadmap 3.3, docs/FOLLOWERS.md).
-- One new table and two nullable columns on "Event" without defaults (a
-- catalogue-only change: no row is rewritten). No enum values: the follow
-- source is text kept to four values by a CHECK, so the previous release
-- ignores everything here and an image-only rollback stays possible. The
-- ALTER TABLE on "Event" takes ACCESS EXCLUSIVE for the catalogue change
-- only. The two foreign keys take a brief SHARE ROW EXCLUSIVE lock on
-- "Organisation" and "User" while the catalogue changes (the new table is
-- empty, so there is nothing to validate); reads go on and writes to those
-- tables wait only for that moment.

-- When an organisation's followers were emailed about the event, and how
-- many emails that queued. At most once per event (lib/core/followers.ts
-- sets it under the Event row lock in the transaction that queues them).
-- AlterTable
ALTER TABLE "Event" ADD COLUMN     "followersNotifiedAt" TIMESTAMP(3),
ADD COLUMN     "followersNotifiedCount" INTEGER;

-- One row per organisation and normalised address. "emailKey" is an HMAC of
-- the address (lib/email/emailKey.ts) so an unsubscribe, which carries only
-- the key, can end the follow. The confirmation token is stored only as a
-- SHA-256 digest (64 hex characters).
-- CreateTable
CREATE TABLE "OrganisationFollower" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "userId" TEXT,
    "email" TEXT NOT NULL,
    "emailKey" TEXT,
    "confirmedAt" TIMESTAMP(3),
    "source" TEXT NOT NULL,
    "confirmTokenHash" TEXT,
    "confirmExpiresAt" TIMESTAMP(3),
    "confirmSentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrganisationFollower_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "OrganisationFollower_known_source" CHECK ("source" IN ('organisation_page', 'event_page', 'registration', 'mobile_app')),
    CONSTRAINT "OrganisationFollower_email_key_shape" CHECK ("emailKey" IS NULL OR "emailKey" ~ '^[A-Za-z0-9_-]{43}$'),
    CONSTRAINT "OrganisationFollower_token_hash_shape" CHECK ("confirmTokenHash" IS NULL OR "confirmTokenHash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "OrganisationFollower_email_trimmed" CHECK ("email" = btrim("email") AND length("email") BETWEEN 3 AND 254)
);

-- CreateIndex
CREATE UNIQUE INDEX "OrganisationFollower_confirmTokenHash_key" ON "OrganisationFollower"("confirmTokenHash");

-- Follower counts and the announcement send read confirmed rows per organisation.
-- CreateIndex
CREATE INDEX "OrganisationFollower_organisationId_confirmedAt_idx" ON "OrganisationFollower"("organisationId", "confirmedAt");

-- An unsubscribe from an organisation's announcements ends the follow by key.
-- CreateIndex
CREATE INDEX "OrganisationFollower_organisationId_emailKey_idx" ON "OrganisationFollower"("organisationId", "emailKey");

-- CreateIndex
CREATE INDEX "OrganisationFollower_userId_idx" ON "OrganisationFollower"("userId");

-- Account → Organisations, the personal export and account deletion find a
-- person's follows by their address across organisations.
-- CreateIndex
CREATE INDEX "OrganisationFollower_email_idx" ON "OrganisationFollower"("email");

-- The hourly clean-up deletes unconfirmed rows whose link expired.
-- CreateIndex
CREATE INDEX "OrganisationFollower_confirmExpiresAt_idx" ON "OrganisationFollower"("confirmExpiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "OrganisationFollower_organisationId_email_key" ON "OrganisationFollower"("organisationId", "email");

-- AddForeignKey
ALTER TABLE "OrganisationFollower" ADD CONSTRAINT "OrganisationFollower_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganisationFollower" ADD CONSTRAINT "OrganisationFollower_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
