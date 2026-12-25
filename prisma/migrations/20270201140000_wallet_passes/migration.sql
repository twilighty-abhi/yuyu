-- Apple and Google Wallet passes, v1 (docs/WALLET_PASSES.md). Additive only:
-- nullable columns and one boolean with a constant default, so no row is
-- rewritten and nothing changes until a super-admin saves wallet credentials
-- and an organisation turns passes on, or an organiser adds venue
-- coordinates. No enum values, so an image-only rollback is safe (the
-- previous release ignores the columns).
--
-- Locks: Prisma applies this file in one transaction. ADD COLUMN on
-- "InstanceSetting" (one row), "Organisation" and "Event" takes ACCESS EXCLUSIVE on each
-- until commit. The Event CHECK is added NOT VALID and validated in the same
-- transaction, so its scan of "Event" (every new value NULL) runs under that
-- lock: event reads and writes, including registration that reads the event,
-- wait for it. It is quick, but run it outside doors-open hours.

-- AlterTable
ALTER TABLE "InstanceSetting" ADD COLUMN     "appleWalletCertExpiresAt" TIMESTAMP(3),
ADD COLUMN     "appleWalletKeysEncrypted" TEXT,
ADD COLUMN     "appleWalletPassTypeId" TEXT,
ADD COLUMN     "appleWalletTeamId" TEXT,
ADD COLUMN     "googleWalletAccountEmail" TEXT,
ADD COLUMN     "googleWalletIssuerId" TEXT,
ADD COLUMN     "googleWalletKeyEncrypted" TEXT;

-- Each organisation opts in (owners and admins, organisation settings). A
-- constant default is a catalogue-only change in PostgreSQL 11+: no rewrite.
-- AlterTable
ALTER TABLE "Organisation" ADD COLUMN     "walletPassesEnabled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Event" ADD COLUMN     "latitude" DOUBLE PRECISION,
ADD COLUMN     "longitude" DOUBLE PRECISION;

-- Venue coordinates come as a pair of WGS 84 degrees, or not at all. The
-- explicit IS NOT NULL tests matter: a CHECK that evaluates to NULL passes.
ALTER TABLE "Event" ADD CONSTRAINT "Event_venue_coordinates"
  CHECK (
    ("latitude" IS NULL AND "longitude" IS NULL)
    OR (
      "latitude" IS NOT NULL AND "longitude" IS NOT NULL
      AND "latitude" BETWEEN -90 AND 90 AND "longitude" BETWEEN -180 AND 180
    )
  ) NOT VALID;
ALTER TABLE "Event" VALIDATE CONSTRAINT "Event_venue_coordinates";
